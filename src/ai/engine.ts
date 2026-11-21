// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The AI layer of one database: automatic embedding of ORM fields marked `embed` and of graph
 * properties given to indexProperty(), semantic and hybrid search, pending rows and their
 * background retry, model tracking, and db.ask().
 *
 * How a write gets its vector, without ever calling the network while the write lock is held:
 * 1. before the write transaction starts, the texts that will be written are embedded
 *    (prepareTexts for the simple API, the graph hook's prepare()); the vectors wait in memory;
 * 2. inside the transaction, right after the row is written, a row listener (graph: the hook's
 *    changed()) looks up the vector for the row's text and stores it, so row and vector commit
 *    together;
 * 3. when there is no vector (the embedder failed, the write came through SQL or inside a
 *    transaction the app opened), the row is saved anyway and marked pending in a table, so the
 *    mark survives a restart. A background job (timers unref'ed, backoff on failure) and
 *    db.ai.reindex() embed pending rows later, outside the lock, and store their vectors.
 *
 * Every vector index records the model and the vector length it was built with. If the database
 * is opened with another embedder, semantic search on that index is refused with a clear error
 * and new rows are only marked pending, until db.ai.reindex() rebuilds the index with the new
 * model. Plain writes keep working all the time.
 */
import { createHash } from 'node:crypto';
import type { Catalog } from '../engine/catalog.js';
import type { QueryExecutor } from '../engine/executor.js';
import type { SearchEngine } from '../search/engine.js';
import { reciprocalRankFusion } from '../search/engine.js';
import type { Graph, GraphRecord } from '../graph/graph.js';
import type { GraphChange, PendingGraphRecord } from '../graph/store.js';
import { AiError } from './errors.js';
import { toEmbedder, type Embedder, type EmbedderInput } from './embedders.js';
import type { ChatModel, ChatReply, ChatRequest } from './chat.js';
import { VectorStore, type Hit, type VectorDef, type VectorState } from './vectors.js';
import { DEFAULT_HNSW } from '../search/hnsw.js';

export interface AiOptions {
  /** How texts become vectors (default: embedders.basic(), built in and offline) */
  embed?: EmbedderInput;
  /** The chat model for db.ask() (chatModels.deepseek(...), chatModels.ollama(...), or your own function) */
  chat?: ChatModel | ((req: ChatRequest) => Promise<ChatReply>);
  /** Keep embeddings of texts already seen in the table _antopus_embed_cache (key: SHA-256 of model + text) */
  cache?: boolean;
  /**
   * Approximate nearest-neighbour search (HNSW). Used automatically once an index holds
   * `threshold` vectors (default 10 000); below that every vector is compared (exact). false: never.
   */
  hnsw?: false | { threshold?: number; m?: number; efConstruction?: number; efSearch?: number };
  /** Background retry of pending rows: first delay and longest delay in ms (defaults 1 000 and 300 000) */
  retry?: { minMs?: number; maxMs?: number };
}

/** @internal What the AI layer needs from the database */
export interface AiHost {
  catalog: Catalog;
  executor: QueryExecutor;
  search: SearchEngine;
  graph: Graph;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Waits for the database and other processes' commits, then runs a consistent read */
  read<T>(fn: () => Promise<T>): Promise<T>;
  inTransaction(): boolean;
  isClosed(): boolean;
  /** Called after a rollback and when another process changed the file */
  onReset(fn: () => void): void;
  /** Run fn once just before the current transaction commits (false: no transaction) */
  beforeCommit?(key: unknown, fn: () => Promise<void>): boolean;
}

/** One embed-marked field of an ORM model */
export interface OrmVectorSpec {
  table: string;
  field: string;
  pk: string;
  pkNumeric: boolean;
}

export interface IndexStatus {
  name: string;
  source: VectorDef['source'];
  model: string;
  dims: number | null;
  vectors: number;
  pending: number;
  /** Built with another model than the configured embedder: reindex() needed */
  blocked: boolean;
  /** Searches use HNSW (the index is above the threshold) */
  approximate: boolean;
}

export interface AiStatus {
  embedder: { model: string; dims: number | null };
  chat: string | null;
  indexes: IndexStatus[];
  pending: number;
  /** The last embedding failure, if the last attempt failed */
  lastError: string | null;
}

export interface GraphSearchQuery {
  /** The text to look for */
  query: string;
  labels?: string | string[];
  where?: Record<string, unknown>;
  limit?: number;
  /** 'hybrid' (default): words + meaning; 'semantic': meaning only; 'text': words only */
  mode?: 'hybrid' | 'semantic' | 'text';
  /** Only this indexed property */
  property?: string;
}

const MAX_QUERY_LENGTH = 10_000;
const MAX_TEXT_LENGTH = 1_000_000;

function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value.slice(0, MAX_TEXT_LENGTH) : null;
  if (Array.isArray(value) && value.length && value.every(v => typeof v === 'string')) {
    const joined = value.join(', ');
    return joined.trim() ? joined.slice(0, MAX_TEXT_LENGTH) : null;
  }
  return null;
}

function rrf(lists: Map<string, number>[]): Map<string, number> {
  return reciprocalRankFusion(lists, { rank_constant: 60, rank_window_size: 1000 });
}

export class AiEngine {
  readonly embedder: Embedder;
  readonly store: VectorStore;
  readonly chat: ChatModel | null;
  private readonly cache: boolean;
  /** Vectors embedded before a write, by model + text, until the write is done */
  private prepared = new Map<string, { v: number[]; refs: number }>();
  private listening = new Map<string, () => void>();
  private graphVectors = new WeakMap<PendingGraphRecord, Map<string, number[]>>();
  private removeGraphHook: (() => void) | null = null;
  private queryCache = new Map<string, number[]>();
  private timer: NodeJS.Timeout | null = null;
  private timerAt = 0;
  private failures = 0;
  private filling: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private lastError: string | null = null;
  private readonly retryMin: number;
  private readonly retryMax: number;

  constructor(private host: AiHost, options: AiOptions = {}) {
    if (options && typeof options !== 'object') throw new AiError('VALIDATION', 'The ai option must be an object: { embed?, chat?, cache?, hnsw? }');
    for (const k of Object.keys(options ?? {})) {
      if (!['embed', 'chat', 'cache', 'hnsw', 'retry'].includes(k)) throw new AiError('VALIDATION', `Unknown ai option "${k}" (use embed, chat, cache, hnsw, retry)`);
    }
    this.embedder = toEmbedder(options.embed);
    if (options.chat !== undefined && typeof options.chat !== 'function') throw new AiError('VALIDATION', 'ai.chat must be a chat model (chatModels.deepseek(...), ...) or a function ({ messages, tools }) => Promise<{ content?, toolCalls? }>');
    this.chat = (options.chat as ChatModel) ?? null;
    this.cache = options.cache === true;
    const h = options.hnsw;
    const threshold = h === false ? Infinity : h?.threshold ?? 10_000;
    if (h !== false && h !== undefined && (typeof h !== 'object' || !(threshold >= 0))) throw new AiError('VALIDATION', 'ai.hnsw must be false or { threshold?, m?, efConstruction?, efSearch? }');
    this.store = new VectorStore(host.catalog, {
      beforeCommit: host.beforeCommit ? (key, fn) => host.beforeCommit!(key, fn) : undefined,
      threshold,
      enabled: h !== false,
      params: h ? { m: h.m ?? DEFAULT_HNSW.m, efConstruction: h.efConstruction ?? DEFAULT_HNSW.efConstruction, efSearch: h.efSearch ?? DEFAULT_HNSW.efSearch } : {},
    });
    this.retryMin = Math.max(10, options.retry?.minMs ?? 1000);
    this.retryMax = Math.max(this.retryMin, options.retry?.maxMs ?? 300_000);
    host.onReset(() => {
      this.store.reset();
    });
  }

  /**
   * At open (before the database is handed to the app): follow the indexes recorded in the
   * file, so writes made through SQL or the graph are noticed even before the app's schema
   * is loaded, and pick up rows left pending by an earlier run.
   */
  async start(): Promise<void> {
    await this.store.refresh();
    for (const { def } of await this.store.list()) this.listen(def);
    if ((await this.store.countPending()) > 0) this.schedule(this.retryMin);
  }

  /** Stop background work (database closing) */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.removeGraphHook?.();
    this.removeGraphHook = null;
    for (const off of this.listening.values()) off();
    this.listening.clear();
    await this.filling.catch(() => {});
  }

  // ---------- Model tracking ----------

  private blocked(def: VectorDef, state: VectorState): boolean {
    if (state.count === 0) return false;
    if (def.model !== this.embedder.model) return true;
    return this.embedder.dims !== undefined && def.dims !== null && def.dims !== this.embedder.dims;
  }

  private mismatch(def: VectorDef): AiError {
    const dims = (n: number | null | undefined) => (n ? ` (${n} dims)` : '');
    return new AiError(
      'MODEL_MISMATCH',
      `Vector index "${def.name}" was built with model "${def.model}"${dims(def.dims)}, but the embedder is now "${this.embedder.model}"${dims(this.embedder.dims)}. ` +
        `Run db.ai.reindex() to embed everything again with the new model; until then semantic search on it is off (writes still work and are queued)`
    );
  }

  // ---------- Embedding ----------

  private key(text: string): string {
    return this.embedder.model + '\u0000' + createHash('sha256').update(text).digest('hex');
  }

  private noteError(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  /** Vectors for texts (embedding cache first, when on). Never call inside a transaction with a remote embedder. */
  private async embed(texts: string[], kind: 'document' | 'query'): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (!this.embedder.local && this.host.inTransaction()) {
      throw new AiError('IN_TRANSACTION', `Embedding with "${this.embedder.model}" calls the network, which is not done while a transaction holds the write lock; run this outside the transaction`);
    }
    const out: (number[] | null)[] = texts.map(() => null);
    if (this.cache && kind === 'document') {
      await this.host.read(async () => {
        for (let i = 0; i < texts.length; i++) {
          const hit = await this.store.cacheGet(this.embedder.model, texts[i]);
          if (hit) out[i] = Array.from(hit);
        }
      });
    }
    const missing = texts.map((t, i) => (out[i] ? -1 : i)).filter(i => i >= 0);
    if (missing.length) {
      const vectors = await this.embedder(missing.map(i => texts[i]), { kind });
      missing.forEach((i, j) => (out[i] = vectors[j]));
    }
    return out as number[][];
  }

  /**
   * Embed texts that are about to be written (before the transaction). Returns a function that
   * forgets them again once the write is done. A failure is not thrown: the rows are then
   * saved pending and embedded later.
   */
  async prepareTexts(texts: Iterable<string>): Promise<() => void> {
    const unique = [...new Set([...texts].map(textOf).filter((t): t is string => t !== null))];
    if (unique.length === 0 || this.embedder.local || this.listening.size === 0) return () => {};
    // An index built with another model takes no new vectors until reindex(): no need to embed
    if (!(await this.store.list()).some(e => e.def.source.kind === 'orm' && !this.blocked(e.def, e.state))) return () => {};
    const taken: string[] = [];
    const need: string[] = [];
    for (const t of unique) {
      const k = this.key(t);
      const hit = this.prepared.get(k);
      if (hit) {
        hit.refs++;
        taken.push(k);
      } else need.push(t);
    }
    try {
      const vectors = await this.embed(need, 'document');
      need.forEach((t, i) => {
        const k = this.key(t);
        const hit = this.prepared.get(k);
        if (hit) hit.refs++;
        else this.prepared.set(k, { v: vectors[i], refs: 1 });
        taken.push(k);
      });
    } catch (err) {
      this.noteError(err);
    }
    return () => {
      for (const k of taken) {
        const hit = this.prepared.get(k);
        if (hit && --hit.refs <= 0) this.prepared.delete(k);
      }
    };
  }

  /** The vector waiting for a text: prepared before the write, or made right here by a local embedder */
  private async vectorFor(text: string, given?: number[]): Promise<number[] | null> {
    if (given) return given;
    const hit = this.prepared.get(this.key(text));
    if (hit) return hit.v;
    if (this.embedder.local) return (await this.embedder([text], { kind: 'document' }))[0];
    return null;
  }

  /** Inside the write transaction: store the row's vector, or mark the row pending */
  private async place(name: string, id: string, text: string, given?: number[]): Promise<void> {
    const entry = await this.store.get(name);
    if (!entry) return;
    if (entry.state.count === 0 && entry.def.model !== this.embedder.model) await this.store.adopt(name, this.embedder.model, this.embedder.dims ?? null);
    const vector = this.blocked(entry.def, entry.state) ? null : await this.vectorFor(text, given).catch(err => (this.noteError(err), null));
    if (vector) {
      try {
        await this.store.put(name, id, vector);
        await this.store.clearPending(name, id);
        if (this.cache && !this.embedder.local) await this.store.cachePut(this.embedder.model, text, vector);
        return;
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        this.noteError(err);
      }
    }
    await this.store.remove(name, id);
    await this.store.markPending(name, id);
    this.schedule(50);
  }

  private async drop(name: string, id: string): Promise<void> {
    await this.store.remove(name, id);
    await this.store.clearPending(name, id);
  }

  // ---------- ORM fields ----------

  /** @internal Called by the ORM while it brings the database in line with the schema (inside its transaction) */
  async defineOrmIndex(spec: OrmVectorSpec): Promise<void> {
    const name = `orm:${spec.table}.${spec.field}`;
    const { def, state, created } = await this.store.define({
      name,
      source: { kind: 'orm', table: spec.table, field: spec.field, pk: spec.pk, pkNumeric: spec.pkNumeric },
      model: this.embedder.model,
      dims: this.embedder.dims ?? null,
      hnsw: this.store.options.enabled,
    });
    if (!created && state.count === 0 && def.model !== this.embedder.model) await this.store.adopt(name, this.embedder.model, this.embedder.dims ?? null);
    this.listen(def);
    // Rows written before the field was marked embed get their vectors in the background
    if (created && (await this.markAll(def)) > 0) this.schedule(this.retryMin);
  }

  private listen(def: VectorDef): void {
    if (this.listening.has(def.name) || this.stopped) return;
    const src = def.source;
    if (src.kind === 'orm') {
      const off = this.host.executor.addRowListener(src.table, async (oldRow, newRow) => {
        const row = newRow ?? oldRow;
        if (!row) return;
        const id = String(row[src.pk]);
        if (oldRow && newRow && String(oldRow[src.pk]) !== id) await this.drop(def.name, String(oldRow[src.pk]));
        if (!newRow) return this.drop(def.name, id);
        const text = textOf(newRow[src.field]);
        if (oldRow && text === textOf(oldRow[src.field])) return;
        if (text === null) return this.drop(def.name, id);
        await this.place(def.name, id, text);
      });
      this.listening.set(def.name, off);
    } else {
      this.listening.set(def.name, () => {});
      this.hookGraph();
    }
  }

  /** Mark every row (or graph record) of an index that has text as pending; returns how many */
  private async markAll(def: VectorDef): Promise<number> {
    let n = 0;
    const src = def.source;
    if (src.kind === 'orm') {
      const table = this.host.catalog.getTable(src.table);
      if (!table) return 0;
      for await (const entry of table.btree.scan()) {
        const row = this.host.executor.deserializeRow(table, entry.value);
        if (textOf(row[src.field]) === null) continue;
        await this.store.markPending(def.name, String(row[src.pk]));
        n++;
      }
    } else {
      const index = this.host.search.index(src.textIndex);
      for (const r of await this.graphRecords(src.label, src.prop)) {
        const text = textOf(r.data[src.prop]);
        if (text === null) continue;
        await index.put(r.id, { t: text });
        await this.store.markPending(def.name, String(r.id));
        n++;
      }
    }
    return n;
  }

  // ---------- Graph properties ----------

  private async graphRecords(label: string | null, prop: string): Promise<{ id: number; label: string; data: Record<string, unknown> }[]> {
    const store = this.host.graph.$store;
    if (!store.table('_antopus_graph_records')) return [];
    await store.syncProps();
    const ids = new Set<number>();
    for (const p of store.propsNamed(prop, label === null ? null : [label])) await store.valueIds(p.id, '', () => true, ids);
    return [...(await store.getRecords(ids)).values()];
  }

  /** db.graph.indexProperty(name, { label }) */
  async indexProperty(prop: string, opts: { label?: string } = {}): Promise<{ name: string; created: boolean }> {
    const label = opts.label ?? null;
    const name = `graph:${label ?? '*'}.${prop}`;
    const textIndex = 'antopus-g-' + createHash('sha256').update(name).digest('hex').slice(0, 16);
    const created = await this.host.transaction(async () => {
      await this.host.search.defineIndex(textIndex, { mappings: { t: { type: 'text' } }, dynamic: false });
      const r = await this.store.define({ name, source: { kind: 'graph', label, prop, textIndex }, model: this.embedder.model, dims: this.embedder.dims ?? null, hnsw: this.store.options.enabled });
      if (!r.created && r.state.count === 0 && r.def.model !== this.embedder.model) await this.store.adopt(name, this.embedder.model, this.embedder.dims ?? null);
      this.listen(r.def);
      if (r.created) await this.markAll(r.def);
      return r.created;
    });
    if (created) await this.fill({ names: new Set([name]) }).catch(err => {
      this.noteError(err);
      this.schedule(this.retryMin);
    });
    return { name, created };
  }

  private async graphIndexes(): Promise<{ def: VectorDef; state: VectorState }[]> {
    return (await this.store.list()).filter(e => e.def.source.kind === 'graph');
  }

  private hookGraph(): void {
    if (this.removeGraphHook || this.stopped) return;
    this.removeGraphHook = this.host.graph.addHook({
      prepare: async records => {
        if (this.embedder.local) return;
        const indexes = (await this.graphIndexes()).filter(e => !this.blocked(e.def, e.state));
        const work: { rec: PendingGraphRecord; name: string; text: string }[] = [];
        for (const rec of records) {
          for (const { def } of indexes) {
            const src = def.source as Extract<VectorDef['source'], { kind: 'graph' }>;
            if (src.label !== null && src.label !== rec.label) continue;
            const text = textOf(rec.data[src.prop]);
            if (text !== null) work.push({ rec, name: def.name, text });
          }
        }
        if (work.length === 0) return;
        try {
          const unique = [...new Set(work.map(w => w.text))];
          const vectors = await this.embed(unique, 'document');
          const byText = new Map(unique.map((t, i) => [t, vectors[i]]));
          for (const w of work) {
            let map = this.graphVectors.get(w.rec);
            if (!map) this.graphVectors.set(w.rec, (map = new Map()));
            map.set(w.name, byText.get(w.text)!);
          }
        } catch (err) {
          // The records are written anyway and marked pending
          this.noteError(err);
        }
      },
      changed: async (change: GraphChange) => {
        for (const { def } of await this.graphIndexes()) {
          const src = def.source as Extract<VectorDef['source'], { kind: 'graph' }>;
          if (src.label !== null && src.label !== change.label) continue;
          const id = String(change.id);
          const index = this.host.search.index(src.textIndex);
          const text = change.data ? textOf(change.data[src.prop]) : null;
          if (change.kind === 'remove' || text === null) {
            if (change.kind === 'remove' || (change.old && textOf(change.old[src.prop]) !== null)) {
              await index.delete(id);
              await this.drop(def.name, id);
            }
            continue;
          }
          if (change.kind === 'set' && change.old && textOf(change.old[src.prop]) === text) continue;
          await index.put(id, { t: text });
          const given = change.pending ? this.graphVectors.get(change.pending)?.get(def.name) : undefined;
          await this.place(def.name, id, text, given);
        }
      },
    });
  }

  // ---------- Pending rows ----------

  /** The current text of a row of an index (null when the row is gone or has no text) */
  private async sourceText(def: VectorDef, id: string): Promise<string | null> {
    const src = def.source;
    if (src.kind === 'orm') {
      const table = this.host.catalog.getTable(src.table);
      if (!table) return null;
      const raw = await table.btree.get(src.pkNumeric ? Number(id) : id);
      return raw ? textOf(this.host.executor.deserializeRow(table, raw)[src.field]) : null;
    }
    const r = await this.host.graph.$store.getRecord(Number(id));
    if (!r || (src.label !== null && r.label !== src.label)) return null;
    return textOf(r.data[src.prop]);
  }

  /**
   * Embed pending rows (outside the lock) and store their vectors (in short transactions).
   * Runs one at a time. Throws the embedder's error when `throwOnError`.
   */
  fill(opts: { names?: Set<string>; throwOnError?: boolean } = {}): Promise<{ embedded: number }> {
    const run = this.filling.catch(() => {}).then(() => this.fillNow(opts));
    this.filling = run.catch(() => {});
    return run;
  }

  private async fillNow(opts: { names?: Set<string>; throwOnError?: boolean }): Promise<{ embedded: number }> {
    let embedded = 0;
    for (let round = 0; round < 100_000 && !this.stopped && !this.host.isClosed(); round++) {
      const allowed = new Set(
        (await this.host.read(() => this.store.list())).filter(e => !this.blocked(e.def, e.state) && (!opts.names || opts.names.has(e.def.name))).map(e => e.def.name)
      );
      if (allowed.size === 0) break;
      const batch = await this.host.read(async () => {
        const items = await this.store.pending(this.embedder.batchSize ?? 64, allowed);
        const out: { name: string; id: string; text: string | null }[] = [];
        for (const it of items) {
          const e = await this.store.get(it.name);
          out.push({ ...it, text: e ? await this.sourceText(e.def, it.id) : null });
        }
        return out;
      });
      if (batch.length === 0) break;
      const texts = [...new Set(batch.map(b => b.text).filter((t): t is string => t !== null))];
      let vectors: number[][];
      try {
        vectors = await this.embed(texts, 'document');
      } catch (err) {
        this.noteError(err);
        if (opts.throwOnError) throw err;
        throw err;
      }
      const byText = new Map(texts.map((t, i) => [t, vectors[i]]));
      let progress = 0;
      await this.host.transaction(async () => {
        for (const b of batch) {
          const e = await this.store.get(b.name);
          if (!e) {
            await this.store.clearPending(b.name, b.id);
            progress++;
            continue;
          }
          const now = await this.sourceText(e.def, b.id);
          if (now === null) {
            await this.drop(b.name, b.id);
            progress++;
          } else if (now === b.text && byText.has(now)) {
            await this.store.put(b.name, b.id, byText.get(now)!);
            await this.store.clearPending(b.name, b.id);
            if (this.cache && !this.embedder.local) await this.store.cachePut(this.embedder.model, now, byText.get(now)!);
            embedded++;
            progress++;
          }
          // Text changed meanwhile: stays pending for the next round
        }
      });
      if (progress === 0) break;
    }
    this.lastError = null;
    return { embedded };
  }

  /** Run fill() later (timer unref'ed: it never keeps the process alive) */
  schedule(delay: number): void {
    if (this.stopped) return;
    const at = Date.now() + delay;
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.host.isClosed()) return;
      this.fill().then(
        () => {
          this.failures = 0;
        },
        err => {
          this.noteError(err);
          this.failures++;
          const backoff = Math.min(this.retryMax, this.retryMin * 2 ** Math.min(this.failures - 1, 20));
          this.schedule(backoff * (0.8 + Math.random() * 0.4));
        }
      );
    }, delay);
    this.timer.unref?.();
  }

  /**
   * Embed every pending row now; indexes built with another model are emptied and rebuilt with
   * the current one. Throws when the embedder fails (rows stay pending; the background retry
   * keeps trying).
   */
  async reindex(opts: { index?: string; all?: boolean } = {}): Promise<{ indexes: number; embedded: number; pending: number }> {
    const list = await this.host.read(() => this.store.list());
    const chosen = list.filter(e => opts.index === undefined || e.def.name === opts.index);
    if (opts.index !== undefined && chosen.length === 0) throw new AiError('VALIDATION', `There is no vector index "${opts.index}" (see db.ai.status())`);
    for (const { def, state } of chosen) {
      if (!this.blocked(def, state) && !opts.all) continue;
      await this.host.transaction(async () => {
        await this.store.clear(def.name, this.embedder.model, this.embedder.dims ?? null);
        await this.markAll(def);
      });
    }
    const { embedded } = await this.fill({ names: new Set(chosen.map(c => c.def.name)), throwOnError: true });
    let pending = 0;
    await this.host.read(async () => {
      for (const c of chosen) pending += await this.store.countPending(c.def.name);
    });
    return { indexes: chosen.length, embedded, pending };
  }

  async status(): Promise<AiStatus> {
    return this.host.read(async () => {
      const indexes: IndexStatus[] = [];
      for (const { def, state } of await this.store.list()) {
        indexes.push({
          name: def.name,
          source: def.source,
          model: def.model,
          dims: def.dims,
          vectors: state.count,
          pending: await this.store.countPending(def.name),
          blocked: this.blocked(def, state),
          approximate: def.hnsw && this.store.options.enabled && state.count >= this.store.options.threshold,
        });
      }
      return {
        embedder: { model: this.embedder.model, dims: this.embedder.dims ?? null },
        chat: this.chat ? this.chat.model ?? 'custom' : null,
        indexes,
        pending: indexes.reduce((s, i) => s + i.pending, 0),
        lastError: this.lastError,
      };
    });
  }

  // ---------- Searching ----------

  /** The vector of a search text (never stored) */
  async queryVector(text: string): Promise<number[]> {
    if (typeof text !== 'string' || !text.trim()) throw new AiError('VALIDATION', 'The search text must be a non-empty string');
    if (text.length > MAX_QUERY_LENGTH) throw new AiError('VALIDATION', `The search text is longer than ${MAX_QUERY_LENGTH} characters`);
    const hit = this.queryCache.get(text);
    if (hit) return hit;
    const [v] = await this.embed([text], 'query');
    if (this.queryCache.size >= 256) this.queryCache.delete(this.queryCache.keys().next().value as string);
    this.queryCache.set(text, v);
    return v;
  }

  private async vectorList(name: string, query: number[], k: number, allowed?: Set<string>, exact?: boolean): Promise<Hit[]> {
    const entry = await this.store.get(name);
    if (!entry) return [];
    if (this.blocked(entry.def, entry.state)) throw this.mismatch(entry.def);
    return this.store.knn(name, query, k, { allowed, exact });
  }

  /**
   * Ranked ids for a model's search: the words (BM25 over the model's search index) and the
   * meaning (nearest vectors of each embed field), fused with reciprocal rank fusion. Semantic
   * mode scores are cosine similarities; hybrid scores are RRF scores.
   */
  async rankOrm(spec: { table: string; fields: string[]; textIndex: string | null; text: string; mode: 'semantic' | 'hybrid'; window: number; allowed?: Set<string>; exact?: boolean }): Promise<Hit[]> {
    await this.host.read(async () => {
      for (const field of spec.fields) {
        const e = await this.store.get(`orm:${spec.table}.${field}`);
        if (e && this.blocked(e.def, e.state)) throw this.mismatch(e.def);
      }
    });
    const query = await this.queryVector(spec.text);
    return this.host.read(async () => {
      const lists: Map<string, number>[] = [];
      if (spec.mode === 'hybrid' && spec.textIndex) {
        const index = this.host.search.index(spec.textIndex);
        const size = spec.allowed ? Math.max(await index.count(), 1) : spec.window;
        const res = await index.search({ query: { simple_query_string: { query: spec.text } }, size, _source: false });
        const list = new Map<string, number>();
        for (const h of res.hits.hits) if (!spec.allowed || spec.allowed.has(h._id)) list.set(h._id, h._score ?? 0);
        lists.push(list);
      }
      const vectorLists: Hit[][] = [];
      for (const field of spec.fields) vectorLists.push(await this.vectorList(`orm:${spec.table}.${field}`, query, spec.window, spec.allowed, spec.exact));
      return this.fuse(spec.mode, lists, vectorLists);
    });
  }

  private fuse(mode: 'semantic' | 'hybrid', textLists: Map<string, number>[], vectorLists: Hit[][]): Hit[] {
    if (mode === 'semantic') {
      // The best similarity of each id over the fields
      const best = new Map<string, number>();
      for (const list of vectorLists) for (const h of list) best.set(h.id, Math.max(best.get(h.id) ?? -Infinity, h.score));
      return [...best].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    }
    const lists = [...textLists, ...vectorLists.map(l => new Map(l.map(h => [h.id, h.score])))].filter(l => l.size > 0);
    if (lists.length === 0) return [];
    return [...rrf(lists)].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  }

  /** db.graph.search(): records whose indexed properties match the text (words and meaning) */
  async graphSearch(graph: Graph, q: GraphSearchQuery): Promise<(GraphRecord & { _score: number })[]> {
    if (!q || typeof q !== 'object' || Array.isArray(q)) throw new AiError('VALIDATION', 'graph.search takes { query, labels?, where?, limit?, mode? }');
    for (const k of Object.keys(q)) if (!['query', 'labels', 'where', 'limit', 'mode', 'property'].includes(k)) throw new AiError('VALIDATION', `graph.search: unknown option "${k}"`);
    const mode = q.mode ?? 'hybrid';
    if (!['hybrid', 'semantic', 'text'].includes(mode)) throw new AiError('VALIDATION', `graph.search: mode must be 'hybrid', 'semantic' or 'text', got ${JSON.stringify(mode)}`);
    const limit = q.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new AiError('VALIDATION', `graph.search: limit must be a whole number from 1 to 10000, got ${limit}`);
    const labels = q.labels === undefined ? null : Array.isArray(q.labels) ? q.labels : [q.labels];
    if (labels && labels.some(l => typeof l !== 'string')) throw new AiError('VALIDATION', 'graph.search: labels must be strings');
    const indexes = (await this.host.read(() => this.graphIndexes())).filter(({ def }) => {
      const src = def.source as Extract<VectorDef['source'], { kind: 'graph' }>;
      if (q.property !== undefined && src.prop !== q.property) return false;
      return src.label === null || !labels || labels.includes(src.label);
    });
    if (indexes.length === 0) throw new AiError('VALIDATION', `graph.search: no indexed property${q.property ? ` "${q.property}"` : ''}${labels ? ` for ${labels.join(', ')}` : ''}; call db.graph.indexProperty(name, { label }) first`);
    let allowed: Set<string> | undefined;
    if (q.where !== undefined || labels) {
      const found = await graph.find({ ...(labels ? { labels } : {}), ...(q.where !== undefined ? { where: q.where as any } : {}), limit: 100_000 });
      allowed = new Set(found.map(r => String((r as GraphRecord).$id)));
    }
    const window = Math.max(50, limit * 5);
    const query = mode === 'text' ? null : await this.queryVector(q.query);
    if (mode === 'text' && (typeof q.query !== 'string' || !q.query.trim())) throw new AiError('VALIDATION', 'graph.search: query must be a non-empty string');
    const ranked = await this.host.read(async () => {
      const textLists: Map<string, number>[] = [];
      const vectorLists: Hit[][] = [];
      for (const { def } of indexes) {
        const src = def.source as Extract<VectorDef['source'], { kind: 'graph' }>;
        if (mode !== 'semantic') {
          const res = await this.host.search.index(src.textIndex).search({ query: { simple_query_string: { query: q.query } }, size: allowed ? 10_000 : window, _source: false });
          const list = new Map<string, number>();
          for (const h of res.hits.hits) if (!allowed || allowed.has(h._id)) list.set(h._id, h._score ?? 0);
          textLists.push(list);
        }
        if (query) vectorLists.push(await this.vectorList(def.name, query, window, allowed));
      }
      if (mode === 'text') {
        const lists = textLists.filter(l => l.size);
        return lists.length ? [...rrf(lists)].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score) : [];
      }
      return this.fuse(mode === 'semantic' ? 'semantic' : 'hybrid', textLists, vectorLists);
    });
    const out: (GraphRecord & { _score: number })[] = [];
    for (const hit of ranked) {
      if (out.length >= limit) break;
      const rec = await graph.get(Number(hit.id));
      if (!rec || (labels && !labels.includes(rec.$label))) continue;
      out.push(Object.assign(rec, { _score: Math.round(hit.score * 1e6) / 1e6 }));
    }
    return out;
  }

  /** Nearest rows of one vector index (tools, advanced use): ids and cosine similarities */
  async nearest(name: string, text: string, k: number, allowed?: Set<string>): Promise<Hit[]> {
    const query = await this.queryVector(text);
    return this.host.read(() => this.vectorList(name, query, k, allowed));
  }
}
