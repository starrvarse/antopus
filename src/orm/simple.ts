// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The simple API: `antopus(path, schema)` with schema strings, and `db.<model>.add / get / find
 * / set / remove ...`. It is a layer over the ORM engine of the builder API (client.ts): writes,
 * cascades, encryption, passwords, search sync and row-level security all go through the same
 * code. This file only translates: schema strings into fields (simple-schema.ts), smart
 * relation values into nested writes, simple filters into engine filters, and the chain into
 * findMany arguments.
 */
import type { Antopus, AboutInfo } from '../index.js';
import type { QueryResult } from '../engine/executor.js';
import type { BlobStorage } from '../blob/storage.js';
import type { SearchEngine } from '../search/engine.js';
import type { Graph } from '../graph/graph.js';
import type { AiApi, BackupResult } from '../index.js';
import type { KeyValue } from '../kv/kv.js';
import type { CheckResult } from '../maintenance/check.js';
import { viewEvent, type ChangeEvent, type WatchOptions } from '../watch/feed.js';
import type { AskOptions, AskResult } from '../ai/ask.js';
import type { ModelInfo, SimpleBridge } from '../ai/tools.js';
import { SYSTEM_CONTEXT } from '../rls/rls.js';
import { ModelClient, OrmEngine, OrmError, SHOW_HIDDEN, type ModelMeta, type OrmHost, type RelationMeta } from './client.js';
import { clientNames, parseSimpleSchema, type SimpleModelInfo } from './simple-schema.js';
import type {
  AddInput, Filter, HistoryEntry, IdOrUnique, LinkInput, PkOf, SelectKey, Selected, SetInput, SimpleRow, SortKey, UniqueRef, WithPath,
} from './simple-types.js';

type Ctx = unknown;
type RawRow = Record<string, any>;
type Where = Record<string | symbol, any>;

function isPlainObject(v: unknown): v is Record<string, any> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A value for an error message (secrets never reach here: passwords cannot be filtered on or linked by) */
function show(v: unknown): string {
  const text = typeof v === 'string' ? JSON.stringify(v) : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
  return text.length > 200 ? text.slice(0, 200) + '...' : text;
}

/** Keys that could reach an object's prototype: never accepted from data or filters */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OPERATORS = ['equals', 'not', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'startsWith', 'endsWith', 'contains', 'has'];
const OPERATOR_SET = new Set(OPERATORS);
/** Deepest .with('a.b.c') path */
const MAX_WITH_DEPTH = 8;

function checkKeys(where: string, obj: Record<string, unknown>): void {
  for (const k of Object.keys(obj)) {
    if (UNSAFE_KEYS.has(k)) throw new OrmError('VALIDATION', `${where}: "${k}" is not allowed as a key`);
  }
}

/** Everything the clients of one database share */
class Core {
  readonly engine: OrmEngine | null = null;
  /** Resolves when the database is open and matches the schema; rejects with what went wrong */
  readonly ready: Promise<void>;
  readonly models: SimpleModelInfo[];

  constructor(readonly db: Antopus, readonly host: OrmHost, schema: unknown) {
    let ready: Promise<void>;
    let models: SimpleModelInfo[];
    try {
      const parsed = parseSimpleSchema(schema);
      this.engine = new OrmEngine(host, parsed.schema, parsed.options);
      ready = this.engine.ready;
      models = parsed.models;
    } catch (err) {
      // A bad schema is reported by the first call (and db.ready), not thrown by antopus():
      // clients are still made for the model names so that call gets the real error
      ready = Promise.reject(err);
      models = clientNames(schema);
    }
    // Nobody may be listening yet: a failure must not become an unhandled rejection
    ready.catch(() => {});
    this.ready = ready;
    this.models = models;
    for (const meta of this.engine?.models.values() ?? []) {
      const fields = [...meta.fields.values()].filter(f => f.embed).map(f => f.name);
      if (fields.length) this.embedFields.set(meta.name, fields);
    }
    // $ttl models: expired records are hidden by every read already; the background sweep
    // deletes them (once the schema is in place)
    const engine = this.engine;
    const expiring = [...(engine?.models.values() ?? [])].filter(m => m.ttl !== null);
    if (engine && expiring.length) {
      ready.then(() => {
        for (const meta of expiring) db.addSweepTarget(ttlSweep(engine, meta));
      }, () => {});
    }
  }

  /** Fields marked embed, by model */
  readonly embedFields = new Map<string, string[]>();

  /**
   * Embed the texts a write is about to store, before its transaction takes the lock (see the
   * AI layer). Returns a function to call once the write is done. Inside a transaction the app
   * opened (the lock is held already) nothing is embedded here: the rows are saved pending and
   * embedded right after, in the background.
   */
  async prepare(model: string, values: unknown[]): Promise<() => void> {
    if (this.embedFields.size === 0 || !this.engine || this.db.inTransaction) return () => {};
    const texts = new Set<string>();
    const walk = (name: string, value: unknown, depth: number) => {
      if (depth > 8 || texts.size > 10_000 || !isPlainObject(value)) return;
      const meta = this.engine!.models.get(name);
      if (!meta) return;
      for (const f of this.embedFields.get(name) ?? []) if (typeof value[f] === 'string') texts.add(value[f]);
      for (const [k, v] of Object.entries(value)) {
        const rel = meta.relations.get(k);
        if (!rel) continue;
        for (const item of Array.isArray(v) ? v : isPlainObject(v) && (v.add !== undefined || v.remove !== undefined) ? [].concat(v.add ?? []) : [v]) walk(rel.target, item, depth + 1);
      }
    };
    for (const v of values) walk(model, v, 0);
    if (texts.size === 0) return () => {};
    const ai = await this.db.aiEngine();
    return ai.prepareTexts(texts);
  }

  /** What the AI tools need to use the models */
  bridge(): SimpleBridge {
    const models: ModelInfo[] = [...(this.engine?.models.values() ?? [])].map(meta => ({
      name: meta.name,
      table: meta.table,
      pk: meta.pk,
      fields: [...meta.fields.values()].map(f => ({ name: f.name, kind: f.kind, optional: f.optional, secret: !!f.encrypted || f.kind === 'password', embed: f.embed === true, search: !!f.search })),
      relations: [...meta.relations.values()].map(r => ({ name: r.name, kind: r.kind, target: r.target })),
    }));
    return { models, client: ctx => createSimpleClient(this, ctx) };
  }
}

/** The background sweep of a $ttl model: delete records whose expiry has passed, a batch at a time */
function ttlSweep(engine: OrmEngine, meta: ModelMeta) {
  const expired = (now: number): Where => ({ [meta.ttl!]: { lte: now }, [SHOW_HIDDEN]: 'all' });
  return {
    name: `model ${meta.name}`,
    due: (now: number) => engine.existsRecord(meta, expired(now), SYSTEM_CONTEXT),
    sweep: async (batch: number, now: number) => {
      const rows = await engine.findRows(meta, { where: expired(now), take: batch }, SYSTEM_CONTEXT);
      const seen = new Set<string>();
      // As remove({ hard: true }) does: relations, links, history and search follow
      for (const row of rows) await engine.deleteRecord(meta, row, SYSTEM_CONTEXT, seen);
      return rows.length;
    },
  };
}

// ---------- Translating values ----------

/** Turns simple filters and smart relation values into what the engine takes (one per call, with its context) */
class Translator {
  constructor(private engine: OrmEngine, private ctx: Ctx) {}

  /** Unique text fields of a model (not the id): what a bare string names */
  uniqueText(meta: ModelMeta): string[] {
    return [...meta.fields.values()]
      .filter(f => f.name !== meta.pk && meta.uniqueColumns.has(f.name) && (f.kind === 'string' || f.kind === 'text' || f.kind === 'enum'))
      .map(f => f.name);
  }

  /**
   * The where object naming one record. A value is the id when it has the id's type: a number
   * on models with numeric ids, a string on models with uuid ids. A string on a model with
   * numeric ids is its one unique text field (an error when it has none or several). An object
   * must hold the id or a unique field.
   */
  uniqueWhere(meta: ModelMeta, value: unknown, label = meta.name): Where {
    if (typeof value === 'number') {
      if (meta.pkKind !== 'id') throw new OrmError('VALIDATION', `${label}: ${meta.name} ids are text (uuid), got the number ${value}`);
      return { [meta.pk]: value };
    }
    if (typeof value === 'string') {
      if (meta.pkKind === 'uuid') return { [meta.pk]: value };
      const texts = this.uniqueText(meta);
      if (texts.length === 1) return { [texts[0]]: value };
      throw new OrmError('VALIDATION', texts.length === 0
        ? `${label}: ${meta.name} has no unique text field to find ${show(value)} by; give its id (a number) or an object`
        : `${label}: ${meta.name} has several unique text fields (${texts.join(', ')}); write { ${texts[0]}: ${show(value)} } to say which`);
    }
    if (isPlainObject(value)) {
      checkKeys(label, value);
      const keys = Object.keys(value).filter(k => value[k] !== undefined);
      const unique = [meta.pk, ...meta.uniqueColumns];
      if (!keys.some(k => unique.includes(k))) {
        throw new OrmError('VALIDATION', `${label}: ${this.engine.describe(meta, value)} does not name one ${meta.name}; give ${unique.join(' or ')}`);
      }
      for (const k of keys) {
        if (isPlainObject(value[k]) || Array.isArray(value[k])) throw new OrmError('VALIDATION', `${label}: ${meta.name}.${k} must be a plain value here, not an operator or a list`);
      }
      return Object.fromEntries(keys.map(k => [k, value[k]]));
    }
    throw new OrmError('VALIDATION', `${label}: expected an id, a unique value or an object with a unique field, got ${show(value)}`);
  }

  /** "id 5", "email \"a@x.io\"" */
  private named(meta: ModelMeta, where: Where): string {
    const k = Object.keys(where)[0];
    const f = meta.fields.get(k);
    const value = f?.encrypted ? '(hidden)' : show(where[k]);
    return `${k} ${value}`;
  }

  /**
   * What a smart relation value means (see the README, "Linking records"):
   * - a number or string: an existing record, by id (when the value has the id's type) or by
   *   the model's one unique text field; in a list (mode 'list'), a string that names no record
   *   by that field creates the record with it;
   * - an object with the id: that existing record (the id alone, nothing else);
   * - an object with unique fields: the existing record they name (they must all name the
   *   same one), or a new record made from the object when none matches;
   * - an object without unique fields: a new record.
   * mode 'ref' only ever names existing records.
   */
  async resolve(owner: ModelMeta, rel: RelationMeta, value: unknown, mode: 'one' | 'list' | 'ref'): Promise<{ pk: unknown } | { create: Record<string, any> }> {
    const target = this.engine.model(rel.target);
    const label = `${owner.name}.${rel.name}`;
    const find = async (where: Where): Promise<RawRow | null> => (await this.engine.queryRows(target, where, this.ctx))[0] ?? null;
    const missing = (where: Where) => new OrmError('NOT_FOUND', `${label}: no ${target.name} with ${this.named(target, where)}`);

    if (typeof value === 'number' || typeof value === 'string') {
      const where = this.uniqueWhere(target, value, label);
      const row = await find(where);
      if (row) return { pk: row[target.pk] };
      const field = Object.keys(where)[0];
      if (mode === 'list' && typeof value === 'string' && field !== target.pk) return { create: { [field]: value } };
      throw missing(where);
    }
    if (isPlainObject(value)) {
      checkKeys(label, value);
      const keys = Object.keys(value).filter(k => value[k] !== undefined);
      if (value[target.pk] !== undefined) {
        if (keys.length > 1) throw new OrmError('VALIDATION', `${label}: give { ${target.pk} } alone to link a ${target.name}, or leave ${target.pk} out to create one`);
        const where = { [target.pk]: value[target.pk] };
        const row = await find(where);
        if (!row) throw missing(where);
        return { pk: row[target.pk] };
      }
      const uniqueKeys = keys.filter(k => target.uniqueColumns.has(k) && value[k] !== null && !isPlainObject(value[k]) && !Array.isArray(value[k]));
      let matched: RawRow | null = null;
      const unmatched: string[] = [];
      for (const k of uniqueKeys) {
        const row = await find({ [k]: value[k] });
        if (!row) {
          unmatched.push(k);
          continue;
        }
        if (matched && matched[target.pk] !== row[target.pk]) {
          throw new OrmError('VALIDATION', `${label}: ${this.engine.describe(target, value)} names two different ${target.name} records (by ${uniqueKeys.join(' and ')})`);
        }
        matched = row;
      }
      if (matched) {
        if (unmatched.length) {
          throw new OrmError('VALIDATION', `${label}: ${this.engine.describe(target, value)} matches ${target.name} ${show(matched[target.pk])} by ${uniqueKeys.filter(k => !unmatched.includes(k)).join(', ')} but not by ${unmatched.join(', ')}`);
        }
        return { pk: matched[target.pk] };
      }
      if (mode === 'ref') {
        throw uniqueKeys.length
          ? missing({ [uniqueKeys[0]]: value[uniqueKeys[0]] })
          : new OrmError('VALIDATION', `${label}: ${this.engine.describe(target, value)} does not name a ${target.name}; give its id or a unique field`);
      }
      return { create: value };
    }
    if (value === null) throw new OrmError('VALIDATION', `${label}: null is not a ${target.name}`);
    throw new OrmError('VALIDATION', `${label}: expected an id, a unique value or an object, got ${show(value)}`);
  }

  /** add() data -> createRecord data */
  async create(meta: ModelMeta, data: unknown): Promise<Record<string, any>> {
    if (!isPlainObject(data)) throw new OrmError('VALIDATION', `${meta.name}: the data to add must be an object`);
    checkKeys(meta.name, data);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      const rel = meta.relations.get(k);
      if (!rel) {
        out[k] = v;
        continue;
      }
      const target = this.engine.model(rel.target);
      if (rel.kind === 'belongsTo') {
        if (v === null) {
          if (!rel.optional) throw new OrmError('VALIDATION', `${meta.name}.${k} is required`);
          out[rel.fk!] = null;
          continue;
        }
        const r = await this.resolve(meta, rel, v, 'one');
        if ('pk' in r) out[rel.fk!] = r.pk;
        else out[k] = { create: await this.create(target, r.create) };
      } else if (rel.kind === 'hasOne') {
        if (v === null) continue;
        const r = await this.resolve(meta, rel, v, 'one');
        out[k] = 'pk' in r ? { connect: { [target.pk]: r.pk } } : { create: await this.create(target, r.create) };
      } else {
        out[k] = await this.listOps(meta, rel, v, false);
      }
    }
    return out;
  }

  /** A list value: link (and create) each element */
  private async listOps(meta: ModelMeta, rel: RelationMeta, value: unknown, replace: boolean): Promise<Record<string, any>> {
    const target = this.engine.model(rel.target);
    if (!Array.isArray(value)) {
      throw new OrmError('VALIDATION', `${meta.name}.${rel.name} takes a list${replace ? ' (it replaces the linked records) or { add, remove }' : ''}, got ${show(value)}`);
    }
    const connect: Where[] = [];
    const create: Record<string, any>[] = [];
    for (const item of value) {
      const r = await this.resolve(meta, rel, item, 'list');
      if ('pk' in r) connect.push({ [target.pk]: r.pk });
      else if (rel.join) {
        // Made now, so a later element naming the same record finds it
        connect.push({ [target.pk]: await this.engine.createRecord(target, await this.create(target, r.create), this.ctx) });
      } else create.push(await this.create(target, r.create));
    }
    if (replace) return { set: connect, ...(create.length ? { create } : {}) };
    return { ...(connect.length ? { connect } : {}), ...(create.length ? { create } : {}) };
  }

  /** set() data -> updateRecord data */
  async update(meta: ModelMeta, data: unknown): Promise<Record<string, any>> {
    if (!isPlainObject(data)) throw new OrmError('VALIDATION', `${meta.name}: the changes must be an object`);
    checkKeys(meta.name, data);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      const rel = meta.relations.get(k);
      if (!rel) {
        out[k] = v;
        continue;
      }
      const target = this.engine.model(rel.target);
      if (rel.kind === 'belongsTo') {
        if (v === null) {
          if (!rel.optional) throw new OrmError('VALIDATION', `${meta.name}.${k} is required and cannot be emptied`);
          out[rel.fk!] = null;
          continue;
        }
        const r = await this.resolve(meta, rel, v, 'one');
        if ('pk' in r) out[rel.fk!] = r.pk;
        else out[k] = { create: await this.create(target, r.create) };
      } else if (rel.kind === 'hasOne') {
        if (v === null) out[k] = { disconnect: true };
        else {
          const r = await this.resolve(meta, rel, v, 'one');
          out[k] = 'pk' in r ? { connect: { [target.pk]: r.pk } } : { create: await this.create(target, r.create) };
        }
      } else if (isPlainObject(v) && Object.keys(v).length > 0 && Object.keys(v).every(op => op === 'add' || op === 'remove')) {
        const ops: Record<string, any> = v.add !== undefined ? await this.listOps(meta, rel, v.add, false) : {};
        if (v.remove !== undefined) {
          if (!Array.isArray(v.remove)) throw new OrmError('VALIDATION', `${meta.name}.${k}: remove takes a list`);
          const disconnect: Where[] = [];
          for (const item of v.remove) {
            const r = await this.resolve(meta, rel, item, 'ref');
            disconnect.push({ [target.pk]: (r as { pk: unknown }).pk });
          }
          ops.disconnect = disconnect;
        }
        out[k] = ops;
      } else {
        out[k] = await this.listOps(meta, rel, v, true);
      }
    }
    return out;
  }

  /** A simple filter -> an engine where */
  filter(meta: ModelMeta, filter: unknown, depth = 0): Where {
    if (filter === undefined || filter === null) return {};
    if (!isPlainObject(filter)) throw new OrmError('VALIDATION', `${meta.name}: a filter must be an object, got ${show(filter)}`);
    if (depth > 32) throw new OrmError('VALIDATION', `${meta.name}: the filter is nested too deeply`);
    checkKeys(meta.name, filter);
    const out: Where = {};
    const extra: Where[] = [];
    const put = (k: string, v: unknown) => {
      if (k in out) extra.push({ [k]: v });
      else out[k] = v;
    };
    const list = (k: string, v: unknown): unknown[] => {
      if (!Array.isArray(v)) throw new OrmError('VALIDATION', `${meta.name}: "${k}" takes a list of filters`);
      return v;
    };
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined) continue;
      if (k === 'or') {
        put('OR', list(k, v).map(f => this.filter(meta, f, depth + 1)));
        continue;
      }
      if (k === 'and') {
        extra.push(...list(k, v).map(f => this.filter(meta, f, depth + 1)));
        continue;
      }
      if (k === 'not') {
        put('NOT', Array.isArray(v) ? v.map(f => this.filter(meta, f, depth + 1)) : this.filter(meta, v, depth + 1));
        continue;
      }
      const rel = meta.relations.get(k);
      if (rel) {
        const target = this.engine.model(rel.target);
        if (rel.kind === 'belongsTo' || rel.kind === 'hasOne') {
          if (v === null) put(k, null);
          else if (isPlainObject(v)) put(k, { is: this.filter(target, v, depth + 1) });
          else if (rel.kind === 'belongsTo' && (typeof v === 'number' || typeof v === 'string')) put(rel.fk!, v);
          else put(k, { is: { [target.pk]: v } });
        } else {
          if (!isPlainObject(v)) throw new OrmError('VALIDATION', `${meta.name}.${k}: filter a list with an object (some records match), or { some }, { every }, { none }`);
          const keys = Object.keys(v);
          if (keys.length > 0 && keys.every(q => q === 'some' || q === 'every' || q === 'none')) {
            put(k, Object.fromEntries(keys.filter(q => v[q] !== undefined).map(q => [q, this.filter(target, v[q], depth + 1)])));
          } else put(k, { some: this.filter(target, v, depth + 1) });
        }
        continue;
      }
      const f = meta.fields.get(k);
      if (!f && !meta.fks.has(k)) throw new OrmError('VALIDATION', `Unknown field "${k}" in the filter for ${meta.name}`);
      if (f?.kind === 'json') put(k, v);
      else if (Array.isArray(v)) put(k, { in: v });
      else if (isPlainObject(v)) put(k, this.operators(meta, k, v));
      else put(k, v);
    }
    if (extra.length) out.AND = extra;
    return out;
  }

  private operators(meta: ModelMeta, field: string, ops: Record<string, any>): Record<string, any> {
    const keys = Object.keys(ops).filter(k => ops[k] !== undefined);
    if (!keys.length) throw new OrmError('VALIDATION', `${meta.name}.${field}: the operator object is empty`);
    const out: Record<string, any> = {};
    for (const op of keys) {
      if (!OPERATOR_SET.has(op)) throw new OrmError('VALIDATION', `${meta.name}.${field}: unknown operator "${op}" (use ${OPERATORS.join(', ')})`);
      const v = ops[op];
      if (op === 'not') {
        if (Array.isArray(v)) out.notIn = [...(out.notIn ?? []), ...v];
        else if (isPlainObject(v)) out.not = this.operators(meta, field, v);
        else out.not = v;
      } else if (op === 'notIn') out.notIn = [...(out.notIn ?? []), ...(Array.isArray(v) ? v : [v])];
      else out[op] = v;
    }
    return out;
  }
}

// ---------- The chain ----------

interface QueryState {
  filters: unknown[];
  with: string[];
  sort: string[];
  limit?: number;
  skip?: number;
  select?: string[];
  withDeleted: boolean;
}

const EMPTY_STATE: QueryState = { filters: [], with: [], sort: [], withDeleted: false };

/**
 * A query being built: where(), with(), sort(), limit(), skip(), select() each return a new
 * query, so a query can be kept and extended. It runs when awaited (it is a thenable), once:
 * awaiting the same query again gives the same result without running it again.
 */
class QueryImpl {
  private result: Promise<any[]> | null = null;

  constructor(private model: SimpleModelImpl, private state: QueryState) {}

  private next(change: Partial<QueryState>): QueryImpl {
    return new QueryImpl(this.model, { ...this.state, ...change });
  }

  where(filter: unknown): QueryImpl {
    return this.next({ filters: [...this.state.filters, filter] });
  }

  with(...paths: string[]): QueryImpl {
    return this.next({ with: [...this.state.with, ...paths] });
  }

  sort(...keys: string[]): QueryImpl {
    return this.next({ sort: [...this.state.sort, ...keys] });
  }

  limit(n: number): QueryImpl {
    return this.next({ limit: count('limit', n) });
  }

  skip(n: number): QueryImpl {
    return this.next({ skip: count('skip', n) });
  }

  select(...fields: string[]): QueryImpl {
    return this.next({ select: fields });
  }

  withDeleted(): QueryImpl {
    return this.next({ withDeleted: true });
  }

  first(): Promise<any> {
    return this.model.runFind({ ...this.state, limit: 1 }).then(rows => rows[0] ?? null);
  }

  count(): Promise<number> {
    return this.model.runCount(this.state);
  }

  exists(): Promise<boolean> {
    return this.model.runExists(this.state);
  }

  set(data: unknown): Promise<number> {
    return this.model.runSet(this.state, data);
  }

  remove(opts?: { hard?: boolean }): Promise<number> {
    return this.model.runRemove(this.state, opts);
  }

  then<A = any[], B = never>(onfulfilled?: ((value: any[]) => A | PromiseLike<A>) | null, onrejected?: ((reason: any) => B | PromiseLike<B>) | null): Promise<A | B> {
    this.result ??= this.model.runFind(this.state);
    return this.result.then(onfulfilled, onrejected);
  }

  catch<B = never>(onrejected?: ((reason: any) => B | PromiseLike<B>) | null): Promise<any[] | B> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<any[]> {
    return this.then().finally(onfinally ?? undefined);
  }

  get [Symbol.toStringTag](): string {
    return 'AntopusQuery';
  }
}

function count(what: string, n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new OrmError('VALIDATION', `${what}() takes a whole number of at least 0, got ${show(n)}`);
  return n;
}

// ---------- One model ----------

class SimpleModelImpl {
  constructor(private core: Core, private name: string, private ctx: Ctx) {}

  private get engine(): OrmEngine {
    return this.core.engine!;
  }

  private get meta(): ModelMeta {
    return this.engine.model(this.name);
  }

  private get tr(): Translator {
    return new Translator(this.engine, this.ctx);
  }

  private async read<T>(fn: () => Promise<T>): Promise<T> {
    await this.core.ready;
    return fn();
  }

  private async write<T>(fn: () => Promise<T>, values?: unknown[]): Promise<T> {
    await this.core.ready;
    const release = values ? await this.core.prepare(this.name, values) : null;
    try {
      return await this.core.db.transaction(fn);
    } finally {
      release?.();
    }
  }

  /** The builder API's client for this model (search and password checks are shared from there) */
  private builder(): ModelClient<any, any> {
    return new ModelClient(this.engine, this.core.host, this.name, this.ctx);
  }

  private async one(pk: unknown): Promise<any> {
    const row = await this.engine.rawByPk(this.meta, pk);
    return row ? (await this.engine.shape(this.meta, [row], {}, this.ctx))[0] : null;
  }

  private softDeletes(): boolean {
    return this.meta.softDelete !== null;
  }

  /** The where a query state stands for */
  private whereOf(state: { filters: unknown[]; withDeleted?: boolean }, show?: 'deleted' | 'all'): Where {
    const tr = this.tr;
    const parts = state.filters.map(f => tr.filter(this.meta, f));
    const where: Where = parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { AND: parts };
    const visible = show ?? (state.withDeleted ? 'deleted' : undefined);
    if (visible) where[SHOW_HIDDEN] = visible;
    return where;
  }

  /** include/select arguments for .with() and .select() */
  private shapeOf(state: { with: string[]; select?: string[] }): { include?: Record<string, any>; select?: Record<string, any> } {
    const meta = this.meta;
    const include: Record<string, any> = {};
    for (const path of state.with) {
      if (typeof path !== 'string' || !path) throw new OrmError('VALIDATION', `${meta.name}: with() takes relation names`);
      const parts = path.split('.');
      if (parts.length > MAX_WITH_DEPTH) throw new OrmError('VALIDATION', `${meta.name}: with("${path}") goes deeper than ${MAX_WITH_DEPTH} relations`);
      let node = include;
      let m = meta;
      for (const part of parts) {
        const rel = m.relations.get(part);
        if (!rel) throw new OrmError('VALIDATION', `${m.name} has no relation "${part}" (in with(${JSON.stringify(path)}))`);
        node[part] ??= { include: {} };
        node = node[part].include;
        m = this.engine.model(rel.target);
      }
    }
    if (!state.select) return Object.keys(include).length ? { include } : {};
    const select: Record<string, any> = {};
    for (const field of state.select) {
      if (typeof field !== 'string' || (!meta.fields.has(field) && !meta.fks.has(field))) throw new OrmError('VALIDATION', `${meta.name} has no field "${field}" to select`);
      select[field] = true;
    }
    return { select: { ...select, ...include } };
  }

  private orderOf(sort: string[]): Record<string, 'asc' | 'desc'>[] {
    return sort.map(key => {
      if (typeof key !== 'string' || key === '' || key === '-') throw new OrmError('VALIDATION', `${this.meta.name}: sort() takes field names, "-name" for descending`);
      return key.startsWith('-') ? { [key.slice(1)]: 'desc' as const } : { [key]: 'asc' as const };
    });
  }

  // ---- What the chain runs

  runFind(state: QueryState): Promise<any[]> {
    return this.read(async () => {
      const rows = await this.engine.findRows(this.meta, { where: this.whereOf(state), orderBy: this.orderOf(state.sort), take: state.limit, skip: state.skip }, this.ctx);
      return this.engine.shape(this.meta, rows, this.shapeOf(state), this.ctx);
    });
  }

  runCount(state: QueryState): Promise<number> {
    return this.read(async () => {
      const n = await this.engine.countRecords(this.meta, this.whereOf(state), this.ctx);
      const left = Math.max(0, n - (state.skip ?? 0));
      return state.limit === undefined ? left : Math.min(left, state.limit);
    });
  }

  runExists(state: QueryState): Promise<boolean> {
    if (state.skip || state.limit !== undefined) return this.runCount(state).then(n => n > 0);
    return this.read(() => this.engine.existsRecord(this.meta, this.whereOf(state), this.ctx));
  }

  /** The records a chain's set()/remove() works on: with sort, skip or limit, exactly the ones it would return */
  private async targets(state: QueryState, show?: 'deleted' | 'all'): Promise<RawRow[]> {
    const where = this.whereOf(state, show);
    if (state.sort.length || state.skip || state.limit !== undefined) {
      return this.engine.findRows(this.meta, { where, orderBy: this.orderOf(state.sort), take: state.limit, skip: state.skip }, this.ctx);
    }
    return this.engine.queryRows(this.meta, where, this.ctx);
  }

  runSet(state: QueryState, data: unknown): Promise<number> {
    return this.write(async () => {
      const rows = await this.targets(state);
      const changes = await this.tr.update(this.meta, data);
      for (const row of rows) await this.engine.updateRecord(this.meta, row, changes, this.ctx);
      return rows.length;
    }, [data]);
  }

  runRemove(state: QueryState, opts?: { hard?: boolean }): Promise<number> {
    return this.write(async () => {
      const hard = opts?.hard === true || !this.softDeletes();
      // Removing for good also reaches records that were soft-deleted before
      const rows = await this.targets(state, hard && this.softDeletes() ? 'deleted' : undefined);
      const seen = new Set<string>();
      for (const row of rows) {
        if (hard) await this.engine.deleteRecord(this.meta, row, this.ctx, seen);
        else await this.engine.softDeleteRecord(this.meta, row, this.ctx);
      }
      return rows.length;
    });
  }

  // ---- Methods

  add(data: unknown): Promise<any> {
    return this.write(async () => this.one(await this.engine.createRecord(this.meta, await this.tr.create(this.meta, data), this.ctx)), [data]);
  }

  addMany(list: unknown): Promise<any[]> {
    return this.write(async () => {
      if (!Array.isArray(list)) throw new OrmError('VALIDATION', `${this.name}.addMany takes a list of records`);
      const meta = this.meta;
      const tr = this.tr;
      const pks: unknown[] = [];
      for (const data of list) pks.push(await this.engine.createRecord(meta, await tr.create(meta, data), this.ctx));
      // Read them back in one pass
      const rows = await this.engine.queryRows(meta, { [meta.pk]: { in: pks }, [SHOW_HIDDEN]: 'all' }, SYSTEM_CONTEXT);
      const shaped = await this.engine.shape(meta, rows, {}, this.ctx);
      const byPk = new Map(rows.map((r, i) => [r[meta.pk], shaped[i]]));
      return pks.map(pk => byPk.get(pk) ?? null);
    }, Array.isArray(list) ? list : undefined);
  }

  get(idOrUnique: unknown, opts: { with?: string[]; select?: string[]; withDeleted?: boolean } = {}): Promise<any> {
    return this.read(async () => {
      const where = this.tr.uniqueWhere(this.meta, idOrUnique);
      if (opts.withDeleted) where[SHOW_HIDDEN] = 'deleted';
      const row = (await this.engine.queryRows(this.meta, where, this.ctx))[0];
      if (!row) return null;
      return (await this.engine.shape(this.meta, [row], this.shapeOf({ with: opts.with ?? [], select: opts.select }), this.ctx))[0];
    });
  }

  find(filter?: unknown, opts: { with?: string[]; select?: string[]; sort?: string[]; limit?: number; skip?: number; withDeleted?: boolean } = {}): QueryImpl {
    return new QueryImpl(this, {
      filters: filter === undefined ? [] : [filter],
      with: opts.with ?? [],
      sort: opts.sort ?? [],
      ...(opts.limit !== undefined ? { limit: count('limit', opts.limit) } : {}),
      ...(opts.skip !== undefined ? { skip: count('skip', opts.skip) } : {}),
      ...(opts.select ? { select: opts.select } : {}),
      withDeleted: opts.withDeleted === true,
    });
  }

  first(filter?: unknown): Promise<any> {
    return this.find(filter).first();
  }

  count(filter?: unknown): Promise<number> {
    return this.find(filter).count();
  }

  exists(filter?: unknown): Promise<boolean> {
    return this.find(filter).exists();
  }

  /** One record (an id or a unique text value): it is changed and returned. A filter object: every match is changed, the number is returned */
  set(target: unknown, data: unknown): Promise<any> {
    if (isPlainObject(target)) return this.find(target).set(data);
    return this.write(async () => {
      const row = await this.locate(target);
      await this.engine.updateRecord(this.meta, row, await this.tr.update(this.meta, data), this.ctx);
      return this.one(row[this.meta.pk]);
    }, [data]);
  }

  remove(target: unknown, opts?: { hard?: boolean }): Promise<any> {
    if (isPlainObject(target)) return this.find(target).remove(opts);
    return this.write(async () => {
      const hard = opts?.hard === true || !this.softDeletes();
      const row = await this.locate(target, hard && this.softDeletes() ? 'deleted' : undefined);
      if (!hard) {
        await this.engine.softDeleteRecord(this.meta, row, this.ctx);
        return this.one(row[this.meta.pk]);
      }
      const before = (await this.engine.shape(this.meta, [row], {}, this.ctx))[0];
      await this.engine.deleteRecord(this.meta, row, this.ctx);
      return before;
    });
  }

  restore(target: unknown): Promise<any> {
    return this.write(async () => {
      if (!this.softDeletes()) throw new OrmError('VALIDATION', `${this.name} has no soft delete: add $softDelete: true to the model`);
      const meta = this.meta;
      if (isPlainObject(target)) {
        const where = this.whereOf({ filters: [target, { [meta.softDelete!]: { not: null } }] }, 'deleted');
        const rows = await this.engine.queryRows(meta, where, this.ctx);
        for (const row of rows) await this.engine.restoreRecord(meta, row, this.ctx);
        return rows.length;
      }
      const row = await this.locate(target, 'deleted');
      if (row[meta.softDelete!] !== null && row[meta.softDelete!] !== undefined) await this.engine.restoreRecord(meta, row, this.ctx);
      return this.one(row[meta.pk]);
    });
  }

  /** The record an id or unique value names, or NOT_FOUND */
  private async locate(target: unknown, visible?: 'deleted'): Promise<RawRow> {
    const where = this.tr.uniqueWhere(this.meta, target);
    if (visible) where[SHOW_HIDDEN] = visible;
    const row = (await this.engine.queryRows(this.meta, where, this.ctx))[0];
    if (!row) {
      const k = Object.keys(where)[0];
      throw new OrmError('NOT_FOUND', `No ${this.name} with ${k} ${this.meta.fields.get(k)?.encrypted ? '(hidden)' : show(where[k])}`);
    }
    return row;
  }

  upsert(unique: unknown, data: unknown): Promise<any> {
    return this.write(async () => {
      const meta = this.meta;
      const where = this.tr.uniqueWhere(meta, unique);
      const row = (await this.engine.queryRows(meta, where, this.ctx))[0];
      if (row) {
        await this.engine.updateRecord(meta, row, await this.tr.update(meta, data), this.ctx);
        return this.one(row[meta.pk]);
      }
      if (!isPlainObject(data)) throw new OrmError('VALIDATION', `${meta.name}: the data must be an object`);
      return this.one(await this.engine.createRecord(meta, await this.tr.create(meta, { ...where, ...data }), this.ctx));
    }, [isPlainObject(unique) && isPlainObject(data) ? { ...unique, ...data } : data]);
  }

  search(text: string, opts: { where?: unknown; limit?: number; skip?: number; with?: string[]; mode?: string; exact?: boolean } = {}): Promise<any[]> {
    return this.read(async () => {
      if (opts.mode !== undefined && opts.mode !== 'text' && opts.mode !== 'semantic' && opts.mode !== 'hybrid') {
        throw new OrmError('VALIDATION', `${this.name}.search: mode must be 'hybrid', 'semantic' or 'text', got ${show(opts.mode)}`);
      }
      if (typeof text !== 'string') throw new OrmError('VALIDATION', `${this.name}.search takes the text to look for`);
      const embedded = this.core.embedFields.get(this.name) ?? [];
      const mode = opts.mode ?? (embedded.length ? 'hybrid' : 'text');
      if (mode !== 'text') {
        if (!embedded.length) throw new OrmError('VALIDATION', `${this.name}.search: mode '${mode}' needs fields marked embed ('text embed'); ${this.name} has none`);
        return this.semanticSearch(text, mode, embedded, opts);
      }
      return this.builder().search(text, {
        where: this.whereOf({ filters: opts.where === undefined ? [] : [opts.where] }),
        ...(opts.limit !== undefined ? { take: count('limit', opts.limit) } : {}),
        ...(opts.skip !== undefined ? { skip: count('skip', opts.skip) } : {}),
        ...this.shapeOf({ with: opts.with ?? [] }),
      } as any);
    });
  }

  /** Hybrid / semantic search: rank with the AI layer, then load, filter (and RLS) and shape through the ORM */
  private async semanticSearch(text: string, mode: 'semantic' | 'hybrid', fields: string[], opts: { where?: unknown; limit?: number; skip?: number; with?: string[]; exact?: boolean }): Promise<any[]> {
    if (!text.trim()) return [];
    const meta = this.meta;
    const take = opts.limit !== undefined ? count('limit', opts.limit) : 10;
    const skip = opts.skip !== undefined ? count('skip', opts.skip) : 0;
    const shape = this.shapeOf({ with: opts.with ?? [] });
    const where = this.whereOf({ filters: opts.where === undefined ? [] : [opts.where] });
    const filtered = opts.where !== undefined || this.core.host.hasSelectPolicy(meta.table) || meta.softDelete !== null || meta.ttl !== null;
    // With a filter, the candidates are the matching rows: nothing that matches is crowded out
    const allowed = filtered ? new Set((await this.engine.queryRows(meta, where, this.ctx)).map(r => String(r[meta.pk]))) : undefined;
    if (allowed && allowed.size === 0) return [];
    const ai = await this.core.db.aiEngine();
    const ranked = await ai.rankOrm({ table: meta.table, fields, textIndex: meta.searchIndex, text, mode, window: Math.max(100, (skip + take) * 5), allowed, exact: opts.exact === true });
    const page = ranked.slice(skip, skip + take);
    if (page.length === 0) return [];
    const ids = page.map(h => (meta.pkKind === 'id' ? Number(h.id) : h.id));
    const rows = await this.engine.queryRows(meta, { AND: [{ [meta.pk]: { in: ids } }, where] }, this.ctx);
    const byId = new Map(rows.map(r => [String(r[meta.pk]), r]));
    const ordered = page.filter(h => byId.has(h.id));
    const shaped = await this.engine.shape(meta, ordered.map(h => byId.get(h.id)!), shape, this.ctx);
    return shaped.map((s, i) => Object.assign(s, { _score: Math.round(ordered[i].score * 1e6) / 1e6 }));
  }

  /**
   * Committed changes of records matching a filter (see SimpleModel.watch). The filter takes
   * the same forms as find(); relation filters are looked up again for each change.
   */
  watch(filter: unknown, callback?: unknown, opts?: WatchOptions): () => void {
    if (typeof filter === 'function') {
      opts = callback as WatchOptions | undefined;
      callback = filter;
      filter = undefined;
    }
    if (typeof callback !== 'function') throw new OrmError('VALIDATION', `${this.name}.watch(filter, callback): the callback must be a function`);
    const cb = callback as (event: ChangeEvent) => void | Promise<void>;
    const engine = this.core.engine;
    if (!engine) {
      // The schema did not parse: the reason comes through ready
      this.core.ready.catch(err => (opts?.onError ? opts.onError(err) : process.emitWarning(`Antopus watch: ${err instanceof Error ? err.message : String(err)}`, { type: 'AntopusWarning', code: 'ANTOPUS_WATCH' })));
      return () => {};
    }
    const meta = this.meta;
    // A bad filter is reported here, not by every change
    const where = this.whereOf({ filters: filter === undefined ? [] : [filter] });
    const ctx = this.ctx;
    const rls = this.core.db.getRLSEngine();
    const hidden = (row: RawRow) =>
      (meta.softDelete !== null && row[meta.softDelete] !== null && row[meta.softDelete] !== undefined) ||
      (meta.ttl !== null && typeof row[meta.ttl] === 'number' && row[meta.ttl] <= Date.now());
    return this.core.db.subscribe(
      meta.table,
      async change => {
        await this.core.ready;
        const test = await engine.compileWhere(meta, where, ctx);
        const event = viewEvent(change, row => !hidden(row) && rls.authorize(meta.table, 'SELECT', ctx, row) && test(row));
        if (!event) return;
        const shaped = await engine.shape(meta, event.old ? [event.row, event.old] : [event.row], {}, ctx);
        await cb({ type: event.type, row: shaped[0], ...(event.old ? { old: shaped[1] } : {}), table: meta.table });
      },
      opts
    );
  }

  verify(idOrUnique: unknown, password: string): Promise<boolean> {
    return this.read(async () => this.builder().verifyPassword(this.tr.uniqueWhere(this.meta, idOrUnique) as any, password));
  }

  history(idOrUnique: unknown): Promise<any[]> {
    return this.read(async () => {
      const meta = this.meta;
      const where = this.tr.uniqueWhere(meta, idOrUnique);
      let pk: unknown = where[meta.pk];
      const restricted = this.ctx !== SYSTEM_CONTEXT && this.core.host.hasSelectPolicy(meta.table);
      if (pk === undefined || restricted) {
        // A unique value (or a policy) needs the record: it must exist and be visible
        const row = (await this.engine.queryRows(meta, { ...where, [SHOW_HIDDEN]: 'all' }, this.ctx))[0];
        if (!row) return [];
        pk = row[meta.pk];
      }
      const entries = await this.engine.historyOf(meta, pk);
      const shaped = await this.engine.shape(meta, entries.map(e => e.data), {}, this.ctx);
      return entries.map((e, i) => ({ id: e.id, action: e.action, at: e.at, changed: e.changed, data: shaped[i] }));
    });
  }

  where(filter: unknown): QueryImpl {
    return new QueryImpl(this, { ...EMPTY_STATE, filters: [filter] });
  }

  with(...paths: string[]): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).with(...paths);
  }

  sort(...keys: string[]): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).sort(...keys);
  }

  limit(n: number): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).limit(n);
  }

  skip(n: number): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).skip(n);
  }

  select(...fields: string[]): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).select(...fields);
  }

  withDeleted(): QueryImpl {
    return new QueryImpl(this, EMPTY_STATE).withDeleted();
  }
}

// ---------- The database object ----------

/**
 * Build the object antopus() returns, for one row-level security context. Model clients are
 * properties named after the models; everything else is defined in attachNamespaces.
 */
function createSimpleClient(core: Core, ctx: Ctx): any {
  const client: Record<string, unknown> = {};
  for (const { name, client: key } of core.models) client[key] = new SimpleModelImpl(core, name, ctx);
  attachNamespaces(client, core, ctx);
  return client;
}

/**
 * Everything on the database object besides the models: the one place where namespaces are
 * attached, for the database and for each db.as(ctx). Names used here are the reserved model
 * names (simple-schema.ts). Later releases attach db.graph, db.kv, db.watch, db.backup,
 * db.check, db.ask and db.ai here, from the Antopus instance (core.db), scoped by ctx.
 */
function attachNamespaces(client: Record<string, unknown>, core: Core, ctx: Ctx): void {
  const db = core.db;
  const after = async <T>(fn: () => Promise<T>): Promise<T> => {
    await core.ready;
    return fn();
  };
  Object.defineProperties(client, {
    ready: { value: core.ready, enumerable: false },
    $db: { value: db, enumerable: false },
    $tx: { value: <T>(fn: (tx: any) => Promise<T>) => after(() => db.transaction(() => fn(client))), enumerable: false },
    as: { value: (context: unknown) => createSimpleClient(core, context), enumerable: false },
    sql: {
      value: (strings: TemplateStringsArray, ...values: unknown[]) => after(async () => {
        const { text, params } = sqlTemplate(strings, values);
        return (await db.query(text, params, ctx)).rows;
      }),
      enumerable: false,
    },
    exec: { value: (sql: string) => after(() => db.exec(sql, ctx)), enumerable: false },
    query: { value: (sql: string, params: unknown[] = []) => after(() => db.query(sql, params as any[], ctx)), enumerable: false },
    about: { value: () => db.about(), enumerable: false },
    close: {
      value: async () => {
        await core.ready.catch(() => {});
        await db.close();
      },
      enumerable: false,
    },
    storage: { get: () => (ctx === undefined ? db.storage : db.storage.as(ctx)), enumerable: false },
    search: { get: () => db.search, enumerable: false },
    graph: { get: () => (ctx === undefined ? db.graph : db.graph.as(ctx)), enumerable: false },
    ai: {
      get: (): AiApi => ({
        reindex: opts => after(() => db.ai.reindex(opts)),
        status: () => after(() => db.ai.status()),
        embed: (texts, opts) => after(() => db.ai.embed(texts, opts)),
        tools: opts => after(() => db.toolsFor({ context: ctx, ...(opts ?? {}) }, core.bridge())),
      }),
      enumerable: false,
    },
    ask: { value: (question: string, opts: AskOptions = {}) => after(() => db.askWith(question, opts, ctx, core.bridge())), enumerable: false },
    // Row-level security does not apply to the key-value store: every context sees the same one
    kv: { get: (): KeyValue => db.kv, enumerable: false },
    watch: {
      value: (table: string, callback: (event: ChangeEvent) => void | Promise<void>, opts: WatchOptions = {}) => {
        // A model name (or its client name) stands for its table
        const model = core.models.find(m => m.name === table || m.client === table);
        return db.watch(model && core.engine?.models.has(model.name) ? core.engine.model(model.name).table : table, callback, { ...opts, context: ctx });
      },
      enumerable: false,
    },
    backup: { value: (file: string) => after(() => db.backup(file)), enumerable: false },
    check: { value: () => after(() => db.check()), enumerable: false },
  });
}

/** Most values one sql`...` may bind (arrays count each element) */
const MAX_SQL_PARAMS = 10_000;

/**
 * sql`SELECT * FROM User WHERE id = ${id}`: every ${value} becomes a ? parameter, never SQL
 * text, so values cannot inject SQL. An array becomes a list of parameters (for IN (...)).
 * Table and column names cannot be parameters: write them in the SQL itself.
 */
export function sqlTemplate(strings: TemplateStringsArray | readonly string[], values: unknown[]): { text: string; params: unknown[] } {
  if (!Array.isArray(strings) && !(strings as any)?.raw) throw new OrmError('VALIDATION', 'sql is a tagged template: sql`SELECT ... ${value}`');
  let text = strings[0];
  const params: unknown[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Array.isArray(v)) {
      if (v.length === 0) text += 'NULL';
      else {
        text += v.map(() => '?').join(', ');
        params.push(...v);
      }
    } else {
      text += '?';
      params.push(v);
    }
    if (params.length > MAX_SQL_PARAMS) throw new OrmError('VALIDATION', `sql: more than ${MAX_SQL_PARAMS} values`);
    text += strings[i + 1];
  }
  return { text, params };
}

/** @internal Used by antopus() in index.ts */
export function createSimpleDb(db: Antopus, host: OrmHost, schema: unknown): any {
  return createSimpleClient(new Core(db, host, schema), undefined);
}

// ---------- Types of the database object ----------

/** Options of find() (the same as the chain) */
export interface FindOptions<S, N extends keyof S, P extends string, K extends string> {
  with?: P[];
  select?: K[];
  sort?: SortKey<S, N>[];
  limit?: number;
  skip?: number;
  withDeleted?: boolean;
}

/**
 * A query being built (db.post.where(...).with(...).sort(...).limit(...)): await it for the
 * rows. It runs once; awaiting it again gives the same rows.
 */
export interface Query<S, N extends keyof S, Sel extends string = never, W extends string = never> extends PromiseLike<Selected<S, N, Sel, W>[]> {
  /** Add a filter (all filters must match) */
  where(filter: Filter<S, N>): Query<S, N, Sel, W>;
  /** Load related records: relation names, or paths like 'posts.tags' */
  with<P extends WithPath<S, N>>(...paths: P[]): Query<S, N, Sel, W | P>;
  /** Order by fields; '-field' for descending */
  sort(...keys: SortKey<S, N>[]): Query<S, N, Sel, W>;
  limit(n: number): Query<S, N, Sel, W>;
  skip(n: number): Query<S, N, Sel, W>;
  /** Only these fields (relations from with() are added) */
  select<K extends SelectKey<S, N>>(...fields: K[]): Query<S, N, K, W>;
  /** Also soft-deleted records ($softDelete models) */
  withDeleted(): Query<S, N, Sel, W>;
  /** The first record, or null */
  first(): Promise<Selected<S, N, Sel, W> | null>;
  count(): Promise<number>;
  exists(): Promise<boolean>;
  /** Change every record the query matches; returns how many */
  set(data: SetInput<S, N>): Promise<number>;
  /** Remove every record the query matches; returns how many */
  remove(opts?: { hard?: boolean }): Promise<number>;
  then<A = Selected<S, N, Sel, W>[], B = never>(
    onfulfilled?: ((rows: Selected<S, N, Sel, W>[]) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: any) => B | PromiseLike<B>) | null
  ): Promise<A | B>;
  catch<B = never>(onrejected?: ((reason: any) => B | PromiseLike<B>) | null): Promise<Selected<S, N, Sel, W>[] | B>;
  finally(onfinally?: (() => void) | null): Promise<Selected<S, N, Sel, W>[]>;
}

/** What upsert() takes: a new record's data, where the unique fields named by the first argument may be left out */
export type UpsertInput<S, N extends keyof S> = Partial<AddInput<S, N>>;

/** db.<model> */
export interface SimpleModel<S, N extends keyof S> {
  /** Add a record; returns it (with its id and defaults) */
  add(data: AddInput<S, N>): Promise<SimpleRow<S, N>>;
  /** Add many records in one transaction (all or nothing); returns them in order */
  addMany(list: AddInput<S, N>[]): Promise<SimpleRow<S, N>[]>;
  /** One record by id, unique text value or { uniqueField: value }; null when there is none */
  get<P extends WithPath<S, N> = never, K extends SelectKey<S, N> = never>(
    idOrUnique: IdOrUnique<S, N>,
    opts?: { with?: P[]; select?: K[]; withDeleted?: boolean }
  ): Promise<Selected<S, N, K, P> | null>;
  /** Records matching a filter: await it, or keep chaining */
  find<P extends WithPath<S, N> = never, K extends SelectKey<S, N> = never>(filter?: Filter<S, N>, opts?: FindOptions<S, N, P, K>): Query<S, N, K, P>;
  first(filter?: Filter<S, N>): Promise<SimpleRow<S, N> | null>;
  count(filter?: Filter<S, N>): Promise<number>;
  exists(filter?: Filter<S, N>): Promise<boolean>;
  /** Change one record (id or unique text value; NOT_FOUND if there is none); returns it */
  set(id: PkOf<S, N> | string, data: SetInput<S, N>): Promise<SimpleRow<S, N>>;
  /** Change every record matching a filter; returns how many */
  set(filter: Filter<S, N>, data: SetInput<S, N>): Promise<number>;
  /** Remove one record; returns it. $softDelete models mark it removed unless { hard: true } */
  remove(id: PkOf<S, N> | string, opts?: { hard?: boolean }): Promise<SimpleRow<S, N>>;
  /** Remove every record matching a filter; returns how many */
  remove(filter: Filter<S, N>, opts?: { hard?: boolean }): Promise<number>;
  /** Undo soft deletes ($softDelete models) */
  restore(id: PkOf<S, N> | string): Promise<SimpleRow<S, N>>;
  restore(filter: Filter<S, N>): Promise<number>;
  /** Change the record the unique value names, or add it if there is none */
  upsert(unique: IdOrUnique<S, N>, data: UpsertInput<S, N>): Promise<SimpleRow<S, N>>;
  /** Full-text search over the fields marked search; best first, each with _score */
  /**
   * Search, best first, each with _score. mode 'text': words (BM25) over the fields marked
   * search; 'semantic': meaning, nearest vectors of the fields marked embed; 'hybrid' (default
   * when the model has embed fields): both, fused with reciprocal rank fusion. where, RLS, soft
   * deletes apply to every mode. Above 10 000 vectors the nearest ones are found with HNSW
   * (approximate); exact: true compares every vector.
   */
  search<P extends WithPath<S, N> = never>(
    text: string,
    opts?: { where?: Filter<S, N>; limit?: number; skip?: number; with?: P[]; mode?: 'text' | 'semantic' | 'hybrid'; /** Compare every vector even above the HNSW threshold */ exact?: boolean }
  ): Promise<(Selected<S, N, never, P> & { _score: number })[]>;
  /** Check a password field (false for a wrong password or a missing record; same time either way) */
  verify(idOrUnique: IdOrUnique<S, N>, password: string): Promise<boolean>;
  /** Every change of a record, oldest first ($history models) */
  history(idOrUnique: IdOrUnique<S, N>): Promise<HistoryEntry<SimpleRow<S, N>>[]>;
  /**
   * Live query: `callback` gets `{ type, row, old? }` for every committed change of a record
   * that matches the filter (and that this client's context may read): 'add' when a record comes
   * into view (added, or changed to match), 'set' when a matching record changes, 'remove' when
   * one goes (removed, soft-deleted, expired, or changed to no longer match). Never for work
   * that is rolled back; outside the write lock; changes of other processes too (polled every
   * pollMs, default 250). Returns the function that stops watching.
   */
  watch(filter: Filter<S, N> | undefined, callback: (event: ChangeEvent<SimpleRow<S, N>>) => void | Promise<void>, opts?: WatchOptions): () => void;
  watch(callback: (event: ChangeEvent<SimpleRow<S, N>>) => void | Promise<void>, opts?: WatchOptions): () => void;
  where(filter: Filter<S, N>): Query<S, N>;
  with<P extends WithPath<S, N>>(...paths: P[]): Query<S, N, never, P>;
  sort(...keys: SortKey<S, N>[]): Query<S, N>;
  limit(n: number): Query<S, N>;
  skip(n: number): Query<S, N>;
  select<K extends SelectKey<S, N>>(...fields: K[]): Query<S, N, K>;
  withDeleted(): Query<S, N>;
}

/** The parts of the database object that are not models */
export interface SimpleDbBase<S> {
  /** Resolves once the database is open and matches the schema; rejects with what went wrong (a bad schema, a wrong key ...) */
  readonly ready: Promise<void>;
  /** Run fn in one transaction: everything inside is saved together, or nothing */
  $tx<T>(fn: (db: SimpleDb<S>) => Promise<T>): Promise<T>;
  /** The same database seen with a row-level security context */
  as(context: unknown): SimpleDb<S>;
  /** sql`SELECT ... WHERE x = ${value}`: values are bound as parameters; returns the rows */
  sql<T = Record<string, any>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  about(): AboutInfo;
  close(): Promise<void>;
  /** Blob storage (scoped by the context of db.as) */
  readonly storage: BlobStorage;
  /** The search engine (indexes beyond the models' own) */
  readonly search: SearchEngine;
  /** The property graph (scoped by the context of db.as) */
  readonly graph: Graph;
  /** The Antopus instance underneath (SQL, collections, policies ...) */
  readonly $db: Antopus;
  /** The AI layer: reindex(), status(), embed(), tools() */
  readonly ai: AiApi;
  /** Ask a question about the data; the chat model uses tools that run with this client's context */
  ask(question: string, opts?: AskOptions): Promise<AskResult>;
  /** The key-value store (the same for every context: row-level security does not apply to it) */
  readonly kv: KeyValue;
  /** Watch a table (or a model's table, by model name) as raw rows; scoped by this client's context (see Antopus.watch) */
  watch<R extends Record<string, any> = Record<string, any>>(table: string, callback: (event: ChangeEvent<R>) => void | Promise<void>, opts?: WatchOptions): () => void;
  /** Copy the database into a backup file while it stays in use (see Antopus.backup) */
  backup(file: string): Promise<BackupResult>;
  /** Read the whole database and report problems (see Antopus.check) */
  check(): Promise<CheckResult>;
}

/** What antopus() returns: a client per model (db.user, db.post ...) and the database methods */
export type SimpleDb<S> = { [N in keyof S & string as Uncapitalize<N>]: SimpleModel<S, N> } & SimpleDbBase<S>;

// Keep the imported names used only in types referenced (UniqueRef, LinkInput are part of the public types)
export type { UniqueRef, LinkInput };
