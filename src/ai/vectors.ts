// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Vector indexes of the AI layer, kept in tables of the database (so they are written in the
 * same transaction as the rows they belong to, encrypted with the database, rolled back and
 * recovered with it):
 *
 *   _antopus_vectors          name TEXT PK, def JSON, state JSON
 *                             def: source (ORM field or graph property), model, dims, hnsw
 *                             state: count, HNSW entry node and top layer
 *   _antopus_vq_<t>           id TEXT PK, q BLOB (8-bit vector), scale REAL   (scanned, and walked by HNSW)
 *   _antopus_vf_<t>           id TEXT PK, f BLOB (float32 unit vector)        (exact re-scoring)
 *   _antopus_hnsw_<t>         id TEXT PK, level INTEGER, links JSON           (the HNSW graph)
 *   _antopus_embed_pending    k TEXT PK (index \0 id), name TEXT, id TEXT, at INTEGER
 *   _antopus_embed_cache      k TEXT PK (sha256 of model \0 text), f BLOB    (only with ai.cache)
 *
 * <t> is a short hash of the index name. Vectors are stored unit length; similarity is cosine.
 */
import { createHash } from 'node:crypto';
import type { Catalog, TableSchema } from '../engine/catalog.js';
import type { ColumnDef } from '../parser/sql.js';
import { RecordCodec } from '../storage/record.js';
import { Hnsw, dotQ, quantizeUnit, type HnswNode, type HnswParams, type HnswStorage, type StoredVector } from '../search/hnsw.js';
import { TopK } from '../search/vector.js';
import { AiError } from './errors.js';

export const VECTORS_TABLE = '_antopus_vectors';
export const PENDING_TABLE = '_antopus_embed_pending';
export const CACHE_TABLE = '_antopus_embed_cache';
const SEP = '\u0000';

export type VectorSource =
  | { kind: 'orm'; table: string; field: string; pk: string; pkNumeric: boolean }
  | { kind: 'graph'; label: string | null; prop: string; textIndex: string };

export interface VectorDef {
  name: string;
  /** Suffix of the data tables */
  tables: string;
  source: VectorSource;
  /** Embedding model the vectors were made with */
  model: string;
  /** Vector length (null until the first vector) */
  dims: number | null;
  /** Whether the HNSW graph is kept */
  hnsw: boolean;
}

export interface VectorState {
  count: number;
  entry: string | null;
  level: number;
}

export interface VectorOptions {
  /** Use HNSW once an index holds this many vectors (default 10 000); exact search below */
  threshold: number;
  /** Keep HNSW graphs at all (default true) */
  enabled: boolean;
  params: Partial<HnswParams>;
  /**
   * Register work to run once just before the caller's transaction commits (under the same
   * key only once). Returns false when there is no transaction: the work is then done at once.
   */
  beforeCommit?: (key: unknown, fn: () => Promise<void>) => boolean;
}

export interface Hit {
  id: string;
  /** Cosine similarity, -1 to 1 */
  score: number;
}

const COLUMNS = {
  registry: [
    { name: 'name', type: 'TEXT', isPrimaryKey: true },
    { name: 'def', type: 'JSON', isNotNull: true },
    { name: 'state', type: 'JSON', isNotNull: true },
  ],
  vq: [
    { name: 'id', type: 'TEXT', isPrimaryKey: true },
    { name: 'q', type: 'BLOB' },
    { name: 'scale', type: 'REAL' },
  ],
  vf: [
    { name: 'id', type: 'TEXT', isPrimaryKey: true },
    { name: 'f', type: 'BLOB' },
  ],
  hnsw: [
    { name: 'id', type: 'TEXT', isPrimaryKey: true },
    { name: 'level', type: 'INTEGER' },
    { name: 'links', type: 'JSON' },
  ],
  pending: [
    { name: 'k', type: 'TEXT', isPrimaryKey: true },
    { name: 'name', type: 'TEXT' },
    { name: 'id', type: 'TEXT' },
    { name: 'at', type: 'INTEGER' },
  ],
  cache: [
    { name: 'k', type: 'TEXT', isPrimaryKey: true },
    { name: 'f', type: 'BLOB' },
  ],
} satisfies Record<string, ColumnDef[]>;

/** Most entries kept in the in-memory node and vector caches before they are dropped */
const MAX_CACHE = 200_000;

export function tablesFor(name: string): string {
  return 'i' + createHash('sha256').update(name).digest('hex').slice(0, 16);
}

export function unit(values: ArrayLike<number>): Float32Array {
  const v = Float32Array.from(values);
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n);
  if (!(n > 0) || !Number.isFinite(n)) throw new AiError('BAD_RESPONSE', 'A vector of zero length (or with non-finite numbers) cannot be indexed');
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

function bytesOf(v: Float32Array | Int8Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function floatsOf(b: Uint8Array): Float32Array {
  // Copy: the bytes may not be 4-byte aligned in the page buffer
  return new Float32Array(new Uint8Array(b).buffer);
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * What is kept in memory for one index: decoded HNSW nodes and 8-bit vectors (caches, dropped
 * when they grow past MAX_CACHE), and the nodes the running transaction changed (`dirty`, null =
 * deleted). One insert changes the neighbour lists of ~30 other nodes, and a batch of inserts
 * changes the same lists again and again: they are kept here and each written once, just
 * before the commit (see VectorStore.flush). Reads look in `dirty` first. A rollback drops them
 * with the rest (reset).
 */
interface IndexCache {
  nodes: Map<string, HnswNode>;
  quant: Map<string, StoredVector>;
  dirty: Map<string, HnswNode | null>;
}

export class VectorStore {
  private entries: Map<string, { def: VectorDef; state: VectorState }> | null = null;
  /** In-memory state of each index, by index name (see IndexCache) */
  private caches = new Map<string, IndexCache>();
  /** Indexes whose registry row (count, entry node) changed in the running transaction */
  private dirtyState = new Set<string>();
  private readonly flushHook = () => this.flush();

  constructor(private catalog: Catalog, readonly options: VectorOptions) {}

  /** Forget cached state (after a rollback, or when another process changed the file) */
  reset(): void {
    this.entries = null;
    this.caches.clear();
    this.dirtyState.clear();
  }

  private cacheOf(name: string): IndexCache {
    let c = this.caches.get(name);
    if (!c) this.caches.set(name, (c = { nodes: new Map(), quant: new Map(), dirty: new Map() }));
    return c;
  }

  /** Have flush() run before the transaction commits; without a transaction, run it now */
  private deferFlush(): void | Promise<void> {
    if (this.options.beforeCommit?.(this, this.flushHook)) return;
    return this.flush();
  }

  /**
   * Write what the transaction changed: each changed HNSW node once (in key order, which keeps
   * the B-tree writes on neighbouring pages), then each changed registry row once. Runs inside
   * the transaction, so it commits (or rolls back) with the vectors.
   */
  async flush(): Promise<void> {
    for (const [name, c] of this.caches) {
      if (c.dirty.size === 0) continue;
      const dirty = [...c.dirty].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      c.dirty.clear();
      const e = this.entries?.get(name);
      const t = e && this.table(`_antopus_hnsw_${e.def.tables}`);
      if (!t) continue;
      for (const [id, node] of dirty) {
        if (node) await t.btree.insert(id, RecordCodec.encode([id, node.level, node.links as any]), true);
        else await t.btree.delete(id);
      }
    }
    const names = [...this.dirtyState];
    this.dirtyState.clear();
    for (const name of names) if (this.entries?.has(name)) await this.save(name);
  }

  /** The registry row of an index changed: written once per transaction (see flush) */
  private async stateChanged(name: string): Promise<void> {
    this.dirtyState.add(name);
    await this.deferFlush();
  }

  private table(name: string): TableSchema | undefined {
    return this.catalog.getTable(name);
  }

  private async ensure(name: string, columns: ColumnDef[]): Promise<TableSchema> {
    return this.table(name) ?? (await this.catalog.createTable(name, columns.map(c => ({ ...c }))));
  }

  private load(): Map<string, { def: VectorDef; state: VectorState }> {
    if (this.entries) return this.entries;
    throw new Error('VectorStore: call refresh() first');
  }

  /** Read the registry (cheap when it is already loaded) */
  async refresh(): Promise<void> {
    if (this.entries) return;
    const out = new Map<string, { def: VectorDef; state: VectorState }>();
    const reg = this.table(VECTORS_TABLE);
    if (reg) {
      for await (const entry of reg.btree.scan()) {
        const [name, def, state] = RecordCodec.decode(entry.value) as [string, VectorDef, VectorState];
        out.set(name, { def, state });
      }
    }
    this.entries = out;
  }

  async list(): Promise<{ def: VectorDef; state: VectorState }[]> {
    await this.refresh();
    return [...this.load().values()];
  }

  async get(name: string): Promise<{ def: VectorDef; state: VectorState } | undefined> {
    await this.refresh();
    return this.load().get(name);
  }

  /** Create an index (inside a transaction); an existing one is returned as it is */
  async define(def: Omit<VectorDef, 'tables'>): Promise<{ def: VectorDef; state: VectorState; created: boolean }> {
    await this.refresh();
    const existing = this.load().get(def.name);
    if (existing) return { ...existing, created: false };
    const full: VectorDef = { ...def, tables: tablesFor(def.name) };
    await this.ensure(VECTORS_TABLE, COLUMNS.registry);
    await this.ensureData(full);
    const state: VectorState = { count: 0, entry: null, level: 0 };
    this.load().set(def.name, { def: full, state });
    await this.save(def.name);
    return { def: full, state, created: true };
  }

  private async ensureData(def: VectorDef): Promise<void> {
    await this.ensure(`_antopus_vq_${def.tables}`, COLUMNS.vq);
    await this.ensure(`_antopus_vf_${def.tables}`, COLUMNS.vf);
    if (def.hnsw) await this.ensure(`_antopus_hnsw_${def.tables}`, COLUMNS.hnsw);
  }

  private async save(name: string): Promise<void> {
    const e = this.load().get(name)!;
    await this.table(VECTORS_TABLE)!.btree.insert(name, RecordCodec.encode([name, e.def as any, e.state as any]), true);
  }

  /** Empty an index and record a new model (reindex after a change of embedder) */
  async clear(name: string, model: string, dims: number | null): Promise<void> {
    await this.refresh();
    const e = this.load().get(name);
    if (!e) return;
    await this.ensureData(e.def);
    for (const kind of ['vq', 'vf', 'hnsw']) {
      const t = `_antopus_${kind}_${e.def.tables}`;
      if (this.table(t)) await this.catalog.resetTableTree(t);
    }
    e.def.model = model;
    e.def.dims = dims;
    e.state = { count: 0, entry: null, level: 0 };
    // Changes not yet written belong to the tree that was just emptied
    this.caches.delete(name);
    this.dirtyState.delete(name);
    await this.save(name);
  }

  /** Change the recorded model of an index that has no vectors */
  async adopt(name: string, model: string, dims: number | null): Promise<void> {
    const e = await this.get(name);
    if (!e) return;
    e.def.model = model;
    e.def.dims = dims;
    await this.save(name);
  }

  // ---------- Vectors ----------

  private hnswFor(name: string): Hnsw | null {
    const e = this.load().get(name)!;
    if (!e.def.hnsw || !this.options.enabled) return null;
    const t = e.def.tables;
    const nodes = this.table(`_antopus_hnsw_${t}`);
    if (!nodes) return null;
    const c = this.cacheOf(name);
    const remember = (id: string, node: HnswNode) => {
      if (c.nodes.size >= MAX_CACHE) c.nodes.clear();
      c.nodes.set(id, node);
    };
    const readNode = async (id: string): Promise<HnswNode | null> => {
      const raw = await nodes.btree.get(id);
      if (!raw) return null;
      const [, level, links] = RecordCodec.decode(raw) as [string, number, string[][]];
      const node = { level, links };
      remember(id, node);
      return node;
    };
    const storage: HnswStorage = {
      getNode: id => {
        const dirty = c.dirty.get(id);
        if (dirty !== undefined) return dirty;
        return c.nodes.get(id) ?? readNode(id);
      },
      putNode: (id, node) => {
        remember(id, node);
        c.dirty.set(id, node);
        return this.deferFlush();
      },
      deleteNode: id => {
        c.nodes.delete(id);
        c.dirty.set(id, null);
        return this.deferFlush();
      },
      vector: id => this.quantized(name, id),
      entry: () => ({ id: e.state.entry, level: e.state.level }),
      setEntry: async (id, level) => {
        e.state.entry = id;
        e.state.level = level;
        await this.stateChanged(name);
      },
      findTopNode: async () => {
        // Stored nodes, as changed by the running transaction
        let best: { id: string; level: number } | null = null;
        for await (const entry of nodes.btree.scan()) {
          const [id, level] = RecordCodec.decode(entry.value) as [string, number];
          if (c.dirty.has(id)) continue;
          if (!best || level > best.level) best = { id, level };
        }
        for (const [id, node] of c.dirty) if (node && (!best || node.level > best.level)) best = { id, level: node.level };
        return best;
      },
    };
    return new Hnsw(storage, this.options.params);
  }

  /** The 8-bit vector of a node: from the cache without a promise (the HNSW walk's hot loop), else read */
  private quantized(name: string, id: string): StoredVector | null | Promise<StoredVector | null> {
    const hit = this.caches.get(name)?.quant.get(id);
    if (hit) return hit;
    return this.readQuantized(name, id);
  }

  private async readQuantized(name: string, id: string): Promise<StoredVector | null> {
    const e = this.load().get(name);
    const t = e && this.table(`_antopus_vq_${e.def.tables}`);
    if (!t) return null;
    const raw = await t.btree.get(id);
    if (!raw) return null;
    const [, bytes, scale] = RecordCodec.decode(raw) as [string, Uint8Array, number];
    const v = { q: new Int8Array(new Uint8Array(bytes).buffer), scale };
    const quant = this.cacheOf(name).quant;
    if (quant.size >= MAX_CACHE) quant.clear();
    quant.set(id, v);
    return v;
  }

  async exact(name: string, id: string): Promise<Float32Array | null> {
    const e = this.load().get(name);
    const t = e && this.table(`_antopus_vf_${e.def.tables}`);
    if (!t) return null;
    const raw = await t.btree.get(id);
    return raw ? floatsOf((RecordCodec.decode(raw) as [string, Uint8Array])[1]) : null;
  }

  /** Store the vector of a row (inside a transaction). Replaces an older one. */
  async put(name: string, id: string, values: ArrayLike<number>): Promise<void> {
    await this.refresh();
    const e = this.load().get(name);
    if (!e) throw new AiError('VALIDATION', `There is no vector index "${name}"`);
    if (e.def.dims !== null && values.length !== e.def.dims) {
      throw new AiError('DIMS', `Vector index "${name}" holds vectors of ${e.def.dims} numbers, but model "${e.def.model}" returned ${values.length}`);
    }
    const v = unit(values);
    await this.ensureData(e.def);
    const vq = this.table(`_antopus_vq_${e.def.tables}`)!;
    const vf = this.table(`_antopus_vf_${e.def.tables}`)!;
    const existed = (await vq.btree.get(id)) !== null;
    const hnsw = this.hnswFor(name);
    if (existed && hnsw) await hnsw.remove(id);
    const q = quantizeUnit(v);
    this.cacheOf(name).quant.set(id, q);
    await vq.btree.insert(id, RecordCodec.encode([id, bytesOf(q.q), q.scale]), true);
    await vf.btree.insert(id, RecordCodec.encode([id, bytesOf(v)]), true);
    if (hnsw) await hnsw.insert(id, v);
    if (e.def.dims === null) e.def.dims = v.length;
    if (!existed) e.state.count++;
    await this.stateChanged(name);
  }

  async has(name: string, id: string): Promise<boolean> {
    await this.refresh();
    const e = this.load().get(name);
    const t = e && this.table(`_antopus_vq_${e.def.tables}`);
    return !!t && (await t.btree.get(id)) !== null;
  }

  /** Remove the vector of a row (inside a transaction) */
  async remove(name: string, id: string): Promise<boolean> {
    await this.refresh();
    const e = this.load().get(name);
    if (!e) return false;
    const vq = this.table(`_antopus_vq_${e.def.tables}`);
    if (!vq || (await vq.btree.get(id)) === null) return false;
    const hnsw = this.hnswFor(name);
    if (hnsw) await hnsw.remove(id);
    await vq.btree.delete(id);
    await this.table(`_antopus_vf_${e.def.tables}`)?.btree.delete(id);
    this.caches.get(name)?.quant.delete(id);
    e.state.count = Math.max(0, e.state.count - 1);
    await this.stateChanged(name);
    return true;
  }

  /**
   * The k nearest vectors to a query (cosine), best first. Below the HNSW threshold (or with
   * exact: true) every vector is looked at: an 8-bit scan picks candidates, which are then
   * scored with the exact floats. Above it the HNSW graph is searched. `allowed` limits the
   * result to some ids (a filter): small sets are scored directly.
   */
  async knn(name: string, query: ArrayLike<number>, k: number, opts: { allowed?: Set<string>; exact?: boolean; ef?: number } = {}): Promise<Hit[]> {
    await this.refresh();
    const e = this.load().get(name);
    if (!e || e.state.count === 0 || k <= 0) return [];
    if (e.def.dims !== null && query.length !== e.def.dims) {
      throw new AiError('DIMS', `Vector index "${name}" holds vectors of ${e.def.dims} numbers, the query has ${query.length}`);
    }
    const q = unit(query);
    const allowed = opts.allowed;
    if (allowed && allowed.size <= Math.max(2000, k * 4)) return this.scoreIds(name, q, [...allowed], k);
    const useHnsw = !opts.exact && e.state.count >= this.options.threshold && this.hnswFor(name) !== null && e.state.entry !== null;
    if (useHnsw) {
      const hnsw = this.hnswFor(name)!;
      const ef = Math.max(opts.ef ?? hnsw.params.efSearch, k * 2);
      const found = await hnsw.search(q, ef, { ef, allow: allowed ? id => allowed.has(id) : undefined });
      const hits = await this.rescore(name, q, found.map(f => f.id), k);
      if (hits.length >= Math.min(k, allowed?.size ?? k)) return hits;
      // The filter left too few: fall back to looking at everything
    }
    return this.flat(name, q, k, allowed);
  }

  private async flat(name: string, q: Float32Array, k: number, allowed?: Set<string>): Promise<Hit[]> {
    const e = this.load().get(name)!;
    const vq = this.table(`_antopus_vq_${e.def.tables}`);
    if (!vq) return [];
    const top = new TopK<string>(Math.max(k * 4, 64));
    for await (const entry of vq.btree.scan()) {
      const id = String(entry.key);
      if (allowed && !allowed.has(id)) continue;
      const [, bytes, scale] = RecordCodec.decode(entry.value) as [string, Uint8Array, number];
      const s = dotQ(q, { q: new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), scale });
      if (s > top.threshold) top.push(s, id);
    }
    return this.rescore(name, q, top.sorted().map(t => t.item), k);
  }

  private async scoreIds(name: string, q: Float32Array, ids: string[], k: number): Promise<Hit[]> {
    return this.rescore(name, q, ids, k);
  }

  private async rescore(name: string, q: Float32Array, ids: string[], k: number): Promise<Hit[]> {
    const top = new TopK<string>(k);
    for (const id of ids) {
      const v = await this.exact(name, id);
      if (v && v.length === q.length) top.push(dot(q, v), id);
    }
    return top.sorted().map(t => ({ id: t.item, score: t.score }));
  }

  // ---------- Pending markers ----------

  async markPending(name: string, id: string): Promise<void> {
    const t = await this.ensure(PENDING_TABLE, COLUMNS.pending);
    await t.btree.insert(name + SEP + id, RecordCodec.encode([name + SEP + id, name, id, Date.now()]), true);
  }

  async clearPending(name: string, id: string): Promise<void> {
    await this.table(PENDING_TABLE)?.btree.delete(name + SEP + id);
  }

  async isPending(name: string, id: string): Promise<boolean> {
    const t = this.table(PENDING_TABLE);
    return !!t && (await t.btree.get(name + SEP + id)) !== null;
  }

  /** Pending rows, in index order (at most `limit`) */
  async pending(limit: number, names?: Set<string>): Promise<{ name: string; id: string }[]> {
    const t = this.table(PENDING_TABLE);
    if (!t) return [];
    const out: { name: string; id: string }[] = [];
    for await (const entry of t.btree.scan()) {
      const [, name, id] = RecordCodec.decode(entry.value) as [string, string, string];
      if (names && !names.has(name)) continue;
      out.push({ name, id });
      if (out.length >= limit) break;
    }
    return out;
  }

  async countPending(name?: string): Promise<number> {
    const t = this.table(PENDING_TABLE);
    if (!t) return 0;
    if (name === undefined) return t.btree.count();
    let n = 0;
    const prefix = name + SEP;
    for await (const entry of t.btree.scan(prefix, undefined, { keysOnly: true })) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
      n++;
    }
    return n;
  }

  // ---------- Embedding cache ----------

  static cacheKey(model: string, text: string): string {
    return createHash('sha256').update(model).update(SEP).update(text).digest('hex');
  }

  async cacheGet(model: string, text: string): Promise<Float32Array | null> {
    const t = this.table(CACHE_TABLE);
    if (!t) return null;
    const raw = await t.btree.get(VectorStore.cacheKey(model, text));
    return raw ? floatsOf((RecordCodec.decode(raw) as [string, Uint8Array])[1]) : null;
  }

  async cachePut(model: string, text: string, values: ArrayLike<number>): Promise<void> {
    const t = await this.ensure(CACHE_TABLE, COLUMNS.cache);
    const k = VectorStore.cacheKey(model, text);
    await t.btree.insert(k, RecordCodec.encode([k, bytesOf(Float32Array.from(values))]), true);
  }
}
