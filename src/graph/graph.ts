// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * db.graph: a property graph. Push any JSON and it becomes records (one per object), linked by
 * typed relationships, with every property indexed by label, name and value. Find records by
 * property and by what they are related to, walk relationships, find shortest paths, discover
 * the schema, aggregate. Row-level security per label.
 */
import type { PolicyPredicate, SecurityAction } from '../rls/rls.js';
import {
  DEFAULT_FILTER_LIMITS,
  META_FIELDS,
  checkDirection,
  compareStored,
  compileFilter,
  type Direction,
  type FilterNode,
  type PropCond,
  type Traversal,
} from './filter.js';
import {
  DEFAULT_VALUE_LIMITS,
  FORBIDDEN_KEYS,
  GraphError,
  checkEdgeType,
  checkLabel,
  checkPropName,
  edgeTypeForKey,
  encodeFor,
  hasOwn,
  indexText,
  isPlainObject,
  parseIsoDate,
  show,
  storedValue,
  valueEntries,
  type GraphValue,
  type PropType,
  type ValueLimits,
} from './values.js';
import { GraphStore, notFound, toPublic, type Adjacent, type EdgeRow, type GraphHook, type GraphRecord, type PendingGraphRecord, type RecordRow } from './store.js';

// ---------- Public types ----------

export interface PushOptions {
  /** Store lists of 8 or more numbers as vectors (one value, for embeddings) instead of lists of numbers */
  vectors?: boolean;
  /** How deep objects may nest (default 64, at most 1 000) */
  maxDepth?: number;
  /** Most records one push may create (default 100 000) */
  maxRecords?: number;
  /** Most index entries (values, list elements) one push may write (default 2 000 000) */
  maxValues?: number;
  /** Longest text value in characters (default 1 000 000) */
  maxStringLength?: number;
  /** Most elements in one list (default 100 000) */
  maxArrayLength?: number;
  /** Most keys on one object (default 10 000) */
  maxKeys?: number;
}

/** A relationship between two records */
export interface GraphEdge {
  id: number;
  type: string;
  from: number;
  to: number;
  data: Record<string, GraphValue> | null;
}

/** A filter of find(): see the README section "Graph" */
export type GraphFilter = {
  $and?: GraphFilter[];
  $or?: GraphFilter[];
  $not?: GraphFilter | GraphFilter[];
  $relation?: { type?: string | string[]; direction?: Direction };
  [key: string]: unknown;
};

export type OrderTerm = string | Record<string, 'asc' | 'desc'>;

/** One aggregate: 'count', or { count | sum | avg | min | max | collect: field, label?, unique?, limit? } */
export type AggregateSpec =
  | 'count'
  | {
      count?: string | true;
      sum?: string;
      avg?: string;
      min?: string;
      max?: string;
      /** A property name, or '*' for whole records */
      collect?: string;
      /** Aggregate over related records with this label (as matched by the filter's condition on that label, if it has one) */
      label?: string;
      /** collect: leave out repeated values */
      unique?: boolean;
      /** collect: most values per group (default 1 000, at most 100 000) */
      limit?: number;
    };

export interface FindQuery {
  /** Records with one of these labels (all labels when left out) */
  labels?: string | string[];
  where?: GraphFilter;
  /** 'name', '-name' (descending), { name: 'desc' }, or a list of those; $id, $createdAt, $updatedAt, $label too */
  orderBy?: OrderTerm | OrderTerm[];
  limit?: number;
  skip?: number;
  /** Return aggregate rows instead of records */
  aggregate?: Record<string, AggregateSpec>;
  /** With aggregate: one row per distinct value of these properties */
  groupBy?: string | string[];
  /** Most related records the filter may look at (default 1 000 000) */
  maxVisited?: number;
}

export interface NeighboursOptions {
  type?: string | string[];
  direction?: Direction;
  /** How many relationships away (default 1, at most 32) */
  depth?: number;
  /** Return only records with these labels (records of other labels are still walked through) */
  labels?: string | string[];
  limit?: number;
  /** Most records the walk may visit (default 100 000) */
  maxVisited?: number;
}

export interface Neighbour {
  record: GraphRecord;
  /** Relationships away from the start */
  depth: number;
  /** The relationship it was reached through */
  edge: GraphEdge;
}

export interface PathOptions {
  /** Longest path, in relationships (default 8, at most 64) */
  maxDepth?: number;
  type?: string | string[];
  direction?: Direction;
  /** Most records the search may visit (default 100 000) */
  maxVisited?: number;
}

export interface GraphPath {
  records: GraphRecord[];
  edges: GraphEdge[];
  length: number;
}

export interface GraphExport {
  format: 'antopus-graph';
  version: 1;
  records: { id: number; label: string; data: Record<string, GraphValue>; vectors?: string[]; createdAt: number; updatedAt: number }[];
  edges: { id: number; from: number; to: number; type: string; data: Record<string, GraphValue> | null }[];
}

export interface ImportOptions {
  /** Store numeric lists of 8+ as vectors (lists named in a record's "vectors" always are) */
  vectors?: boolean;
  maxRecords?: number;
  maxEdges?: number;
}

export interface GraphPolicy<C = any> {
  name?: string;
  for: SecurityAction[];
  /** Gets the context of db.as(ctx) (undefined for plain db.graph) and the record ({ $id, $label, ...properties }) */
  using: PolicyPredicate<C, GraphRecord>;
}

export type { GraphRecord, GraphValue, PropType, Direction };

// ---------- Limits ----------

const HARD_MAX_DEPTH = 1000;
const SEMIJOIN_MAX = 20_000;
const MAX_BATCH = 512;

function positiveInt(v: unknown, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new GraphError('VALIDATION', `${name} must be a whole number of at least 1, got ${show(v)}`);
  if (v > max) throw new GraphError('VALIDATION', `${name} must be at most ${max}, got ${v}`);
  return v;
}

function countArg(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new GraphError('VALIDATION', `${name} must be a whole number of 0 or more, got ${show(v)}`);
  return v;
}

function recordId(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new GraphError('VALIDATION', `${where}: a record id is a whole number of at least 1, got ${show(v)}`);
  return v;
}

function labelList(v: unknown, where: string): string[] | null {
  if (v === undefined || v === null) return null;
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.length > 256) throw new GraphError('VALIDATION', `${where}: give 1 to 256 labels`);
  return [...new Set(list.map(l => checkLabel(l, where)))];
}

function typeList(v: unknown, where: string): string[] | null {
  if (v === undefined || v === null) return null;
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.length > 64) throw new GraphError('VALIDATION', `${where}: give 1 to 64 relationship types`);
  return [...new Set(list.map(t => checkEdgeType(t, where)))];
}

function valueLimits(opts: { maxStringLength?: number; maxArrayLength?: number; maxKeys?: number }): ValueLimits {
  return {
    maxStringLength: positiveInt(opts.maxStringLength, 'maxStringLength', DEFAULT_VALUE_LIMITS.maxStringLength),
    maxArrayLength: positiveInt(opts.maxArrayLength, 'maxArrayLength', DEFAULT_VALUE_LIMITS.maxArrayLength),
    maxKeys: positiveInt(opts.maxKeys, 'maxKeys', DEFAULT_VALUE_LIMITS.maxKeys),
  };
}

/** Properties of a flat object (relationship data, import): no nested records */
function flatData(raw: unknown, where: string, limits: ValueLimits, vectors: boolean, vectorNames: ReadonlySet<string> = new Set()): { data: Record<string, GraphValue>; vectors: string[] } {
  if (!isPlainObject(raw)) throw new GraphError('VALIDATION', `${where}: expected a plain object of properties, got ${show(raw)}`);
  const keys = Object.keys(raw);
  if (keys.length > limits.maxKeys) throw new GraphError('LIMIT', `${where}: ${keys.length} properties is more than the limit (${limits.maxKeys})`);
  const data: Record<string, GraphValue> = {};
  const vecs: string[] = [];
  for (const key of keys) {
    checkPropName(key, where);
    const v = raw[key];
    if (v === undefined) continue;
    if (isPlainObject(v) || (Array.isArray(v) && v.some(isPlainObject))) {
      throw new GraphError('VALIDATION', `${where}.${key}: nested objects are related records; use push() or link() for those`);
    }
    const stored = storedValue(v, `${where}.${key}`, limits, vectors || vectorNames.has(key));
    data[key] = stored.value;
    if (stored.vector) vecs.push(key);
  }
  return { data, vectors: vecs };
}

function toEdge(e: EdgeRow): GraphEdge {
  return { id: e.id, type: e.type, from: e.from, to: e.to, data: e.data };
}

/** The type of the value index a filter value is looked up in */
function indexTypeOf(v: unknown): PropType | null {
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : null;
  if (typeof v === 'boolean') return 'boolean';
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? 'datetime' : null;
  if (typeof v === 'string') return parseIsoDate(v) !== null ? 'datetime' : 'string';
  return null;
}

const reverse = (d: Direction): Direction => (d === 'out' ? 'in' : d === 'in' ? 'out' : 'both');

function fieldValue(r: RecordRow, name: string): unknown {
  switch (name) {
    case '$id':
      return r.id;
    case '$label':
      return r.label;
    case '$createdAt':
      return r.createdAt;
    case '$updatedAt':
      return r.updatedAt;
    default:
      return hasOwn(r.data, name) ? r.data[name] : undefined;
  }
}

// ---------- Push ----------

interface Planned {
  label: string;
  data: Record<string, GraphValue>;
  vectors: string[];
  parent: number;
  edgeType: string | null;
  out: Record<string, unknown>;
  path: string;
}

function planPush(label: string, input: unknown, opts: PushOptions): { records: Planned[]; result: unknown } {
  const maxDepth = positiveInt(opts.maxDepth, 'maxDepth', 64, HARD_MAX_DEPTH);
  const maxRecords = positiveInt(opts.maxRecords, 'maxRecords', 100_000);
  const maxValues = positiveInt(opts.maxValues, 'maxValues', 2_000_000);
  const limits = valueLimits(opts);
  const vectors = opts.vectors === true;
  const records: Planned[] = [];
  const onPath = new Set<object>();
  let values = 0;

  const walk = (obj: Record<string, unknown>, lbl: string, depth: number, path: string, parent: number, edgeType: string | null): Record<string, unknown> => {
    if (depth > maxDepth) throw new GraphError('LIMIT', `push: ${path} is nested deeper than ${maxDepth} levels (maxDepth)`);
    if (onPath.has(obj)) throw new GraphError('VALIDATION', `push: ${path} contains itself (a cycle); records must form a tree`);
    if (records.length >= maxRecords) throw new GraphError('LIMIT', `push: more than ${maxRecords} records in one push (maxRecords)`);
    const keys = Object.keys(obj);
    if (keys.length > limits.maxKeys) throw new GraphError('LIMIT', `push: ${path} has ${keys.length} keys, more than the limit (${limits.maxKeys})`);
    onPath.add(obj);
    const out: Record<string, unknown> = { $id: 0, $label: lbl };
    const rec: Planned = { label: lbl, data: {}, vectors: [], parent, edgeType, out, path };
    const index = records.length;
    records.push(rec);
    for (const key of keys) {
      checkPropName(key, `push: ${path}`);
      const v = obj[key];
      const at = `${path}.${key}`;
      if (v === undefined) continue;
      if (isPlainObject(v)) {
        out[key] = walk(v, checkLabel(key, `push: ${at}`), depth + 1, at, index, edgeTypeForKey(key));
        continue;
      }
      if (Array.isArray(v) && v.some(isPlainObject)) {
        if (v.length > limits.maxArrayLength) throw new GraphError('LIMIT', `push: ${at} has ${v.length} elements, more than the limit (${limits.maxArrayLength})`);
        const childLabel = checkLabel(key, `push: ${at}`);
        const type = edgeTypeForKey(key);
        const children: unknown[] = [];
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          if (!isPlainObject(item)) throw new GraphError('VALIDATION', `push: ${at}[${i}]: a list mixes objects with other values (${show(item)}); lists hold either records or values`);
          children.push(walk(item, childLabel, depth + 1, `${at}[${i}]`, index, type));
        }
        out[key] = children;
        continue;
      }
      const stored = storedValue(v, `push: ${at}`, limits, vectors);
      values += Array.isArray(stored.value) && !stored.vector ? Math.max(1, stored.value.length) : 1;
      if (values > maxValues) throw new GraphError('LIMIT', `push: more than ${maxValues} values in one push (maxValues)`);
      rec.data[key] = stored.value;
      if (stored.vector) rec.vectors.push(key);
      out[key] = Array.isArray(stored.value) ? [...stored.value] : stored.value;
    }
    out.$createdAt = 0;
    out.$updatedAt = 0;
    onPath.delete(obj);
    return out;
  };

  if (Array.isArray(input)) {
    if (input.length > maxRecords) throw new GraphError('LIMIT', `push: ${input.length} records is more than the limit (${maxRecords})`);
    const result = input.map((item, i) => {
      if (!isPlainObject(item)) throw new GraphError('VALIDATION', `push(${label}): element ${i} must be a plain object, got ${show(item)}`);
      return walk(item, label, 1, `${label}[${i}]`, -1, null);
    });
    return { records, result };
  }
  if (!isPlainObject(input)) throw new GraphError('VALIDATION', `push(${label}): expected a plain object or a list of objects, got ${show(input)}`);
  return { records, result: walk(input, label, 1, label, -1, null) };
}

// ---------- One run of find ----------

/** State of one find(): records read for related-record conditions, and their results */
class FindRun {
  private cache = new Map<number, RecordRow | null>();
  private memo = new Map<Traversal, Map<number, boolean>>();
  private visits = 0;

  constructor(private graph: Graph, private store: GraphStore, private maxVisited: number) {}

  private async load(ids: number[]): Promise<void> {
    const missing = ids.filter(id => !this.cache.has(id));
    if (missing.length === 0) return;
    const found = await this.store.getRecords(missing);
    for (const id of missing) this.cache.set(id, found.get(id) ?? null);
  }

  private count(n: number): void {
    this.visits += n;
    if (this.visits > this.maxVisited) {
      throw new GraphError('LIMIT', `find: the filter looked at more than ${this.maxVisited} related records; narrow it, or raise maxVisited`);
    }
  }

  async match(r: RecordRow, node: FilterNode): Promise<boolean> {
    for (const c of node.conds) if (!c.test(fieldValue(r, c.name))) return false;
    for (const a of node.and) if (!(await this.match(r, a))) return false;
    for (const group of node.or) {
      let ok = false;
      for (const alt of group) {
        if (await this.match(r, alt)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }
    for (const n of node.not) if (await this.match(r, n)) return false;
    for (const t of node.travs) if (!(await this.related(r, t))) return false;
    return true;
  }

  /** Visible related records of a traversal's label that match its filter */
  async relatedRecords(r: RecordRow, t: Traversal, all: boolean): Promise<RecordRow[]> {
    const adj = await this.store.adjacent(r.id, t.direction, t.types);
    const others = [...new Set(adj.map(a => a.other))];
    this.count(others.length);
    await this.load(others);
    const out: RecordRow[] = [];
    for (const id of others) {
      const o = this.cache.get(id);
      if (!o || o.label !== t.label || !this.graph.visible(o)) continue;
      if (await this.match(o, t.node)) {
        out.push(o);
        if (!all) break;
      }
    }
    return out;
  }

  /**
   * Whether some related record matches. The answer per (condition, record) is kept: data with
   * cycles costs no more than data without, and the depth of the walk is that of the filter.
   */
  private async related(r: RecordRow, t: Traversal): Promise<boolean> {
    let memo = this.memo.get(t);
    if (!memo) this.memo.set(t, (memo = new Map()));
    const known = memo.get(r.id);
    if (known !== undefined) return known;
    const result = (await this.relatedRecords(r, t, false)).length > 0;
    memo.set(r.id, result);
    return result;
  }

  // ---------- Index lookups ----------

  /**
   * Ids of the records that can match a filter node, from the value index and the edge indexes;
   * null when no condition of the node can be answered from an index (then records are read).
   * The set may hold too many ids (every record is checked in full afterwards), never too few.
   */
  async indexed(node: FilterNode, labels: string[] | null): Promise<Set<number> | null> {
    const sets: Set<number>[] = [];
    for (const c of node.conds) {
      const s = await this.condIds(c, labels);
      if (!s) continue;
      if (s.size === 0) return s;
      sets.push(s);
    }
    for (const a of node.and) {
      const s = await this.indexed(a, labels);
      if (!s) continue;
      if (s.size === 0) return s;
      sets.push(s);
    }
    for (const group of node.or) {
      const union = new Set<number>();
      let usable = true;
      for (const alt of group) {
        const s = await this.indexed(alt, labels);
        if (!s) {
          usable = false;
          break;
        }
        for (const id of s) union.add(id);
      }
      if (usable) {
        if (union.size === 0) return union;
        sets.push(union);
      }
    }
    for (const t of node.travs) {
      // Records related to a matching record of the label: found from the far end
      const inner = await this.indexed(t.node, [t.label]);
      if (!inner || inner.size > SEMIJOIN_MAX) continue;
      const near = new Set<number>();
      for (const id of inner) {
        const adj = await this.store.adjacent(id, reverse(t.direction), t.types);
        this.count(adj.length);
        for (const a of adj) near.add(a.other);
      }
      if (near.size === 0) return near;
      sets.push(near);
    }
    if (sets.length === 0) return null;
    sets.sort((a, b) => a.size - b.size);
    let result = sets[0];
    for (const s of sets.slice(1)) {
      const next = new Set<number>();
      for (const id of result) if (s.has(id)) next.add(id);
      result = next;
      if (result.size === 0) break;
    }
    return result;
  }

  private async condIds(c: PropCond, labels: string[] | null): Promise<Set<number> | null> {
    const ops = c.ops;
    if (c.name === '$id') {
      const values = hasOwn(ops, 'equals') ? [ops.equals] : ops.in;
      if (!values) return null;
      return new Set(values.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v)));
    }
    if (c.name.startsWith('$')) return null;
    const props = this.store.propsNamed(c.name, labels);
    const out = new Set<number>();
    const exact = hasOwn(ops, 'equals') ? [ops.equals] : ops.in ?? (ops.has !== undefined ? [ops.has] : null);
    if (exact) {
      if (exact.some(v => v === null || v === undefined)) return null;
      for (const v of exact) {
        const type = indexTypeOf(v);
        if (!type) continue;
        const enc = encodeFor(type, v)!;
        for (const p of props) if (p.type === type) await this.store.exactIds(p.id, enc, out);
      }
      return out;
    }
    const lower = ops.gt !== undefined ? ops.gt : ops.gte;
    const upper = ops.lt !== undefined ? ops.lt : ops.lte;
    if (lower !== undefined || upper !== undefined) {
      const lt = lower !== undefined ? indexTypeOf(lower) : null;
      const ut = upper !== undefined ? indexTypeOf(upper) : null;
      const type = lt ?? ut;
      if (!type || (lt && ut && lt !== ut)) return null;
      const lo = lower !== undefined ? encodeFor(type, lower)! : '';
      const hi = upper !== undefined ? encodeFor(type, upper)! : null;
      for (const p of props) {
        if (p.type !== type) continue;
        await this.store.valueIds(p.id, lo, enc => hi === null || enc <= hi, out);
      }
      return out;
    }
    if (ops.startsWith !== undefined) {
      const prefix = ops.startsWith;
      // Dates are indexed as instants, not as text; a cut surrogate pair would not match
      if (props.some(p => p.type === 'datetime') || /[\uD800-\uDBFF]$/.test(prefix)) return null;
      const enc = indexText(prefix);
      for (const p of props) {
        if (p.type !== 'string') continue;
        await this.store.valueIds(p.id, enc, e => e.startsWith(enc), out);
      }
      return out;
    }
    return null;
  }
}

// ---------- The graph ----------

/**
 * The property graph of a database (db.graph), seen with a security context (db.as(ctx).graph)
 * or without one. All methods wait for the database to open.
 */
export class Graph {
  /** @internal */
  constructor(
    private readonly store: GraphStore,
    private readonly ctx: unknown = undefined
  ) {}

  /** The same graph seen with a row-level security context (policies get it as their first argument) */
  as(context: unknown): Graph {
    return new Graph(this.store, context);
  }

  /** @internal The storage underneath (for built-in features that index graph data, such as embeddings) */
  get $store(): GraphStore {
    return this.store;
  }

  /** @internal See GraphHook: run code before and inside every record write. Returns a function that removes it. */
  addHook(hook: GraphHook): () => void {
    return this.store.addHook(hook);
  }

  /** @internal Whether this graph's context may see the record */
  visible(r: RecordRow): boolean {
    const policies = this.store.policies;
    if (!policies.restricts(r.label, 'SELECT', this.ctx)) return true;
    return policies.authorize(r.label, 'SELECT', this.ctx, toPublic(r));
  }

  private allowed(r: RecordRow, action: SecurityAction, data?: Record<string, GraphValue>): boolean {
    const policies = this.store.policies;
    if (!policies.restricts(r.label, action, this.ctx)) return true;
    return policies.authorize(r.label, action, this.ctx, toPublic(data ? { ...r, data } : r));
  }

  private refuse(action: string, r: RecordRow): GraphError {
    return new GraphError('RLS', `${action}: the policies of label "${r.label}" do not allow this for record ${r.id}`);
  }

  private read<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.host.read(async () => {
      await this.store.syncProps();
      return fn();
    });
  }

  private write<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.host.transaction(() =>
      this.store.exclusive(async () => {
        await this.store.beginWrite();
        const result = await fn();
        await this.store.finishWrite();
        return result;
      })
    );
  }

  /** A visible record by id, inside a read or write */
  private async visibleRecord(id: number, where: string): Promise<RecordRow> {
    const r = await this.store.getRecord(id);
    if (!r || !this.visible(r)) throw notFound(id, where);
    return r;
  }

  /**
   * Row-level security for a label: like db.policy for tables. Applies to every graph call made
   * through db.graph (context undefined) and db.as(ctx).graph, including the records reached
   * through relationships, paths, neighbours, counts and aggregates (a hidden record is treated
   * as if it did not exist). Once any label has a policy, the graph tables are closed to SQL
   * (the record table shows only the rows the label policies allow).
   *
   * ```ts
   * db.graph.policy('Invoice', { for: ['SELECT', 'UPDATE', 'DELETE'], using: (ctx, rec) => rec.tenant === ctx?.tenant });
   * ```
   */
  policy<C = any>(label: string, policy: GraphPolicy<C>): void {
    checkLabel(label, 'policy');
    if (!isPlainObject(policy) || typeof policy.using !== 'function') throw new GraphError('VALIDATION', `policy(${label}): give { for: ['SELECT', ...], using: (ctx, record) => boolean }`);
    const actions = Array.isArray(policy.for) ? policy.for : [];
    if (actions.length === 0 || actions.some(a => !['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(a))) {
      throw new GraphError('VALIDATION', `policy(${label}): "for" must list actions among SELECT, INSERT, UPDATE, DELETE`);
    }
    this.store.policies.definePolicy(label, policy.name ?? `graph_${label}_${this.store.policies.listPolicies(label)[0]?.policies.length ?? 0}`, actions, policy.using as PolicyPredicate);
    this.store.mirrorPolicies();
  }

  /**
   * Store JSON as records. Each object becomes a record with the label; nested objects become
   * related records labelled by their key, linked from the parent by a relationship typed by the
   * key in upper snake case (company -> COMPANY, workHistory -> WORK_HISTORY); lists of objects
   * become several; lists of plain values stay values. Returns the same shape with $id, $label,
   * $createdAt and $updatedAt on every record. All in one transaction: on any error nothing is
   * stored.
   *
   * ```ts
   * const ada = await db.graph.push('Person', { name: 'Ada', company: { name: 'Acme' }, skills: ['math'] });
   * ada.$id; ada.company.$id;
   * ```
   */
  async push(label: string, json: Record<string, unknown>, opts?: PushOptions): Promise<GraphRecord>;
  async push(label: string, json: Record<string, unknown>[], opts?: PushOptions): Promise<GraphRecord[]>;
  async push(label: string, json: unknown, opts: PushOptions = {}): Promise<GraphRecord | GraphRecord[]> {
    checkLabel(label, 'push');
    if (!isPlainObject(opts)) throw new GraphError('VALIDATION', 'push: options must be an object');
    const { records, result } = planPush(label, json, opts);
    const pending: PendingGraphRecord[] = records.map(p => ({ label: p.label, data: p.data, vectors: p.vectors }));
    if (this.store.hooks.size > 0) await this.store.prepare(pending);
    await this.write(async () => {
      const now = Date.now();
      const rows: RecordRow[] = [];
      for (let i = 0; i < records.length; i++) {
        const p = records[i];
        const row = await this.store.insertRecord(p.label, p.data, p.vectors, now);
        if (!this.allowed(row, 'INSERT')) throw new GraphError('RLS', `push: the policies of label "${p.label}" do not allow adding ${p.path}`);
        rows.push(row);
        p.out.$id = row.id;
        p.out.$createdAt = row.createdAt;
        p.out.$updatedAt = row.updatedAt;
        if (p.parent >= 0) await this.store.insertEdge(rows[p.parent], row, p.edgeType!, null);
        await this.store.changed({ kind: 'add', id: row.id, label: row.label, data: row.data, old: null, vectors: p.vectors, pending: pending[i] });
      }
    });
    return result as GraphRecord | GraphRecord[];
  }

  /** A record by id ({ $id, $label, ...properties, $createdAt, $updatedAt }), or null */
  async get(id: number): Promise<GraphRecord | null> {
    recordId(id, 'get');
    return this.read(async () => {
      const r = await this.store.getRecord(id);
      return r && this.visible(r) ? toPublic(r) : null;
    });
  }

  /**
   * Change properties of a record. Keys set to undefined are removed; with { replace: true }
   * the record keeps only the properties given. Related records are not changed here (use push,
   * link and unlink). Returns the record as it is now.
   */
  async set(id: number, patch: Record<string, unknown>, opts: { replace?: boolean; vectors?: boolean } = {}): Promise<GraphRecord> {
    recordId(id, 'set');
    if (!isPlainObject(patch)) throw new GraphError('VALIDATION', `set(${id}): the change must be a plain object of properties, got ${show(patch)}`);
    const limits = valueLimits({});
    const keys = Object.keys(patch);
    if (keys.length > limits.maxKeys) throw new GraphError('LIMIT', `set(${id}): ${keys.length} properties is more than the limit (${limits.maxKeys})`);
    const apply = (old: RecordRow) => {
      const data: Record<string, GraphValue> = opts.replace ? {} : { ...old.data };
      const vectors = new Set(opts.replace ? [] : old.vectors ?? []);
      for (const key of keys) {
        checkPropName(key, `set(${id})`);
        const v = patch[key];
        if (v === undefined) {
          delete data[key];
          vectors.delete(key);
          continue;
        }
        if (isPlainObject(v) || (Array.isArray(v) && v.some(isPlainObject))) {
          throw new GraphError('VALIDATION', `set(${id}).${key}: nested objects are related records; use push() or link() for those`);
        }
        const stored = storedValue(v, `set(${id}).${key}`, limits, opts.vectors === true || vectors.has(key));
        data[key] = stored.value;
        if (stored.vector) vectors.add(key);
        else vectors.delete(key);
      }
      return { data, vectors: [...vectors] };
    };
    let pending: PendingGraphRecord | undefined;
    if (this.store.hooks.size > 0) {
      const before = await this.read(() => this.store.getRecord(id));
      if (before && this.visible(before)) {
        const next = apply(before);
        pending = { label: before.label, data: next.data, vectors: next.vectors };
        await this.store.prepare([pending]);
      }
    }
    return this.write(async () => {
      const old = await this.visibleRecord(id, 'set');
      if (!this.allowed(old, 'UPDATE')) throw this.refuse('set', old);
      const next = apply(old);
      if (!this.allowed(old, 'UPDATE', next.data)) throw new GraphError('RLS', `set: the policies of label "${old.label}" do not allow record ${id} to become like this`);
      const updated = await this.store.updateRecord(old, next.data, next.vectors, Date.now());
      const samePending = pending && JSON.stringify(pending.data) === JSON.stringify(next.data) ? pending : undefined;
      await this.store.changed({ kind: 'set', id, label: old.label, data: updated.data, old: old.data, vectors: next.vectors, pending: samePending });
      return toPublic(updated);
    });
  }

  /**
   * Remove a record and every relationship it has. With { cascade: true } the records below it
   * (reached through its outgoing relationships, at any depth) go too, except records that are
   * also related to something that stays (shared records are kept). Returns what was removed.
   */
  async remove(id: number, opts: { cascade?: boolean; maxRecords?: number } = {}): Promise<{ records: number; edges: number }> {
    recordId(id, 'remove');
    const maxRecords = positiveInt(opts.maxRecords, 'maxRecords', 100_000);
    return this.write(async () => {
      const root = await this.visibleRecord(id, 'remove');
      const targets = new Map<number, RecordRow>([[root.id, root]]);
      if (opts.cascade) {
        // Everything below, then keep records something outside the removed set still points at
        const below = new Map<number, RecordRow>();
        const seen = new Set<number>([root.id]);
        let frontier = [root.id];
        while (frontier.length > 0) {
          const next: number[] = [];
          const found: number[] = [];
          for (const node of frontier) for (const a of await this.store.adjacent(node, 'out', null)) if (!seen.has(a.other)) (seen.add(a.other), found.push(a.other));
          const recs = await this.store.getRecords(found);
          for (const rid of found) {
            const r = recs.get(rid);
            // Hidden records are not the caller's to remove (or to know about)
            if (!r || !this.visible(r)) continue;
            below.set(rid, r);
            next.push(rid);
            if (below.size > maxRecords) throw new GraphError('LIMIT', `remove(${id}, { cascade }): more than ${maxRecords} records below it (maxRecords)`);
          }
          frontier = next;
        }
        for (let changed = true; changed; ) {
          changed = false;
          for (const [rid] of below) {
            const incoming = await this.store.adjacent(rid, 'in', null);
            if (incoming.some(a => a.other !== root.id && !below.has(a.other))) {
              below.delete(rid);
              changed = true;
            }
          }
        }
        for (const [rid, r] of below) targets.set(rid, r);
      }
      for (const r of targets.values()) if (!this.allowed(r, 'DELETE')) throw this.refuse('remove', r);
      const edgeIds = new Set<number>();
      for (const rid of targets.keys()) for (const a of await this.store.adjacent(rid, 'both', null)) edgeIds.add(a.edge);
      const edges = await this.store.getEdges(edgeIds);
      for (const e of edges.values()) await this.store.deleteEdge(e);
      for (const r of targets.values()) {
        await this.store.deleteRecord(r);
        await this.store.changed({ kind: 'remove', id: r.id, label: r.label, data: null, old: r.data, vectors: r.vectors ?? [] });
      }
      return { records: targets.size, edges: edges.size };
    });
  }

  /**
   * Relate record a to record b (a -[type]-> b), with optional properties on the relationship.
   * Linking the same pair with the same type again keeps one relationship (its data is replaced
   * when given). Needs both records to be visible and the UPDATE policy of a's label.
   */
  async link(a: number, b: number, type: string, data?: Record<string, unknown>): Promise<GraphEdge> {
    recordId(a, 'link');
    recordId(b, 'link');
    checkEdgeType(type, 'link');
    const props = data === undefined ? undefined : flatData(data, `link(${a}, ${b}, ${type}) data`, valueLimits({}), false).data;
    return this.write(async () => {
      const from = await this.visibleRecord(a, 'link');
      const to = await this.visibleRecord(b, 'link');
      if (!this.allowed(from, 'UPDATE')) throw this.refuse('link', from);
      const existing = (await this.store.adjacent(a, 'out', [type])).find(x => x.other === b);
      if (existing) {
        const edge = (await this.store.getEdges([existing.edge])).get(existing.edge)!;
        return toEdge(props === undefined ? edge : await this.store.updateEdgeData(edge, props));
      }
      return toEdge(await this.store.insertEdge(from, to, type, props ?? null));
    });
  }

  /** Remove relationships between a and b (of one type, or all), in both directions unless told. Returns how many. */
  async unlink(a: number, b: number, type?: string, opts: { direction?: Direction } = {}): Promise<number> {
    recordId(a, 'unlink');
    recordId(b, 'unlink');
    const types = type === undefined ? null : [checkEdgeType(type, 'unlink')];
    const direction = checkDirection(opts.direction, 'unlink');
    return this.write(async () => {
      const from = await this.visibleRecord(a, 'unlink');
      await this.visibleRecord(b, 'unlink');
      if (!this.allowed(from, 'UPDATE')) throw this.refuse('unlink', from);
      const ids = (await this.store.adjacent(a, direction, types)).filter(x => x.other === b).map(x => x.edge);
      const edges = await this.store.getEdges(ids);
      for (const e of edges.values()) await this.store.deleteEdge(e);
      return edges.size;
    });
  }

  /**
   * Find records: by label, by property (the simple ORM's operators), by related records
   * ({ Company: { name: 'Acme' } }, any depth, $relation for type and direction), with $and /
   * $or / $not; sorted, paged, or aggregated.
   *
   * ```ts
   * await db.graph.find({ labels: 'Person', where: { role: 'CTO', Company: { name: 'Acme' } } });
   * await db.graph.find({ labels: 'Person', aggregate: { n: 'count', avgAge: { avg: 'age' } }, groupBy: 'city' });
   * ```
   */
  async find(query: FindQuery & { aggregate: Record<string, AggregateSpec> }): Promise<Record<string, unknown>[]>;
  async find(query?: FindQuery): Promise<GraphRecord[]>;
  async find(query: FindQuery = {}): Promise<GraphRecord[] | Record<string, unknown>[]> {
    if (!isPlainObject(query)) throw new GraphError('VALIDATION', `find: the query must be an object, got ${show(query)}`);
    for (const k of Object.keys(query)) {
      if (!['labels', 'where', 'orderBy', 'limit', 'skip', 'aggregate', 'groupBy', 'maxVisited'].includes(k)) {
        throw new GraphError('VALIDATION', `find: unknown option "${k}" (use labels, where, orderBy, limit, skip, aggregate, groupBy, maxVisited)`);
      }
    }
    const labels = labelList(query.labels, 'find: labels');
    const node = compileFilter(query.where ?? {}, DEFAULT_FILTER_LIMITS);
    const limit = countArg(query.limit, 'find: limit');
    const skip = countArg(query.skip, 'find: skip') ?? 0;
    const maxVisited = positiveInt(query.maxVisited, 'find: maxVisited', 1_000_000);
    const aggregate = query.aggregate === undefined ? null : checkAggregate(query.aggregate);
    const groupBy = query.groupBy === undefined ? [] : checkGroupBy(query.groupBy, aggregate !== null);
    const order = parseOrder(query.orderBy, aggregate ? new Set([...groupBy, ...Object.keys(aggregate)]) : null);

    return this.read(async () => {
      const run = new FindRun(this, this.store, maxVisited);
      const matched: RecordRow[] = [];
      const enough = aggregate || order.length ? Infinity : skip + (limit ?? Infinity);
      if (enough === 0) return [];
      const consider = async (r: RecordRow | undefined) => {
        if (!r || (labels && !labels.includes(r.label)) || !this.visible(r)) return;
        if (await run.match(r, node)) matched.push(r);
      };
      const fromIds = async (ids: number[]) => {
        for (let at = 0; at < ids.length && matched.length < enough; at += MAX_BATCH) {
          const batch = ids.slice(at, at + MAX_BATCH);
          const recs = await this.store.getRecords(batch);
          for (const id of batch) {
            await consider(recs.get(id));
            if (matched.length >= enough) break;
          }
        }
      };
      const candidates = await run.indexed(node, labels);
      if (candidates) {
        await fromIds([...candidates].sort((a, b) => a - b));
      } else if (labels && labels.length === 1) {
        // One label: read its records in batches straight off the label index; the batches start
        // small and grow, so a query with a small limit stops after reading few records
        let batch: number[] = [];
        let size = 16;
        for await (const id of this.store.labelIds(labels[0])) {
          batch.push(id);
          if (batch.length >= size) {
            await fromIds(batch);
            batch = [];
            size = Math.min(size * 4, MAX_BATCH);
            if (matched.length >= enough) break;
          }
        }
        if (matched.length < enough) await fromIds(batch);
      } else if (labels) {
        const ids: number[] = [];
        for (const l of labels) for await (const id of this.store.labelIds(l)) ids.push(id);
        await fromIds(ids.sort((a, b) => a - b));
      } else {
        for await (const r of this.store.scanRecords()) {
          await consider(r);
          if (matched.length >= enough) break;
        }
      }

      if (aggregate) {
        const rows = await this.aggregateRows(matched, aggregate, groupBy, node, run);
        if (order.length) rows.sort((a, b) => compareRows(a, b, order));
        return rows.slice(skip, limit === undefined ? undefined : skip + limit);
      }
      if (order.length) matched.sort((a, b) => compareRecords(a, b, order));
      return matched.slice(skip, limit === undefined ? undefined : skip + limit).map(toPublic);
    });
  }

  private async aggregateRows(rows: RecordRow[], spec: Record<string, NormalAgg>, groupBy: string[], node: FilterNode, run: FindRun): Promise<Record<string, unknown>[]> {
    const groups = new Map<string, { keys: unknown[]; rows: RecordRow[] }>();
    for (const r of rows) {
      const keys = groupBy.map(g => fieldValue(r, g) ?? null);
      const id = JSON.stringify(keys);
      let group = groups.get(id);
      if (!group) groups.set(id, (group = { keys, rows: [] }));
      group.rows.push(r);
    }
    if (groupBy.length === 0 && groups.size === 0) groups.set('[]', { keys: [], rows: [] });
    const out: Record<string, unknown>[] = [];
    for (const group of groups.values()) {
      const row: Record<string, unknown> = {};
      groupBy.forEach((g, i) => (row[g] = group.keys[i]));
      for (const [name, agg] of Object.entries(spec)) {
        let source = group.rows;
        if (agg.label !== undefined) {
          // Related records of the label: as the filter's condition on that label selects them, else all of them
          const t: Traversal = node.travs.find(x => x.label === agg.label) ?? { label: agg.label, node: { conds: [], travs: [], and: [], or: [], not: [] }, types: null, direction: 'both' };
          const related = new Map<number, RecordRow>();
          for (const r of group.rows) for (const o of await run.relatedRecords(r, t, true)) related.set(o.id, o);
          source = [...related.values()].sort((a, b) => a.id - b.id);
        }
        row[name] = computeAggregate(agg, source);
      }
      out.push(row);
    }
    return out;
  }

  /**
   * Records around a record: up to `depth` relationships away (breadth first, each record once,
   * nearest first), through relationships of some types and directions. Records hidden by a
   * policy are neither returned nor walked through.
   */
  async neighbours(id: number, opts: NeighboursOptions = {}): Promise<Neighbour[]> {
    recordId(id, 'neighbours');
    if (!isPlainObject(opts)) throw new GraphError('VALIDATION', 'neighbours: options must be an object');
    const types = typeList(opts.type, 'neighbours: type');
    const direction = checkDirection(opts.direction, 'neighbours: direction');
    const depth = positiveInt(opts.depth, 'neighbours: depth', 1, 32);
    const labels = labelList(opts.labels, 'neighbours: labels');
    const limit = countArg(opts.limit, 'neighbours: limit');
    const maxVisited = positiveInt(opts.maxVisited, 'neighbours: maxVisited', 100_000);
    return this.read(async () => {
      await this.visibleRecord(id, 'neighbours');
      const visited = new Set<number>([id]);
      const found: { record: RecordRow; depth: number; via: Adjacent; at: number }[] = [];
      let frontier = [id];
      for (let d = 1; d <= depth && frontier.length > 0; d++) {
        const reached: { a: Adjacent; at: number }[] = [];
        for (const node of frontier) for (const a of await this.store.adjacent(node, direction, types)) if (!visited.has(a.other)) reached.push({ a, at: node });
        const recs = await this.store.getRecords(reached.map(x => x.a.other));
        const next: number[] = [];
        for (const { a, at } of reached) {
          if (visited.has(a.other)) continue;
          visited.add(a.other);
          if (visited.size > maxVisited) throw new GraphError('LIMIT', `neighbours(${id}): visited more than ${maxVisited} records; lower depth, filter by type, or raise maxVisited`);
          const r = recs.get(a.other);
          if (!r || !this.visible(r)) continue;
          next.push(a.other);
          if (!labels || labels.includes(r.label)) found.push({ record: r, depth: d, via: a, at });
        }
        frontier = next;
        if (limit !== undefined && found.length >= limit) break;
      }
      const picked = limit === undefined ? found : found.slice(0, limit);
      const edges = await this.store.getEdges(picked.map(f => f.via.edge));
      return picked.map(f => ({
        record: toPublic(f.record),
        depth: f.depth,
        edge: edges.has(f.via.edge) ? toEdge(edges.get(f.via.edge)!) : { id: f.via.edge, type: f.via.type, from: f.via.dir === 'out' ? f.at : f.via.other, to: f.via.dir === 'out' ? f.via.other : f.at, data: null },
      }));
    });
  }

  /**
   * The shortest path from a to b (fewest relationships), or null when there is none within
   * maxDepth. Searched breadth first from both ends at once (always widening the smaller side),
   * so a long path costs about the square root of what a one-sided search would. Records hidden
   * by a policy are never part of a path, and every record is visited at most once.
   */
  async path(a: number, b: number, opts: PathOptions = {}): Promise<GraphPath | null> {
    recordId(a, 'path');
    recordId(b, 'path');
    if (!isPlainObject(opts)) throw new GraphError('VALIDATION', 'path: options must be an object');
    const maxDepth = positiveInt(opts.maxDepth, 'path: maxDepth', 8, 64);
    const types = typeList(opts.type, 'path: type');
    const direction = checkDirection(opts.direction, 'path: direction');
    const maxVisited = positiveInt(opts.maxVisited, 'path: maxVisited', 100_000);
    type Step = { prev: number; via: Adjacent | null; record: RecordRow; dist: number } | null;
    return this.read(async () => {
      const start = await this.visibleRecord(a, 'path');
      const end = await this.visibleRecord(b, 'path');
      if (a === b) return { records: [toPublic(start)], edges: [], length: 0 };
      // Per side: how each record was reached (null: seen but hidden by a policy)
      const fwd = new Map<number, Step>([[a, { prev: -1, via: null, record: start, dist: 0 }]]);
      const bwd = new Map<number, Step>([[b, { prev: -1, via: null, record: end, dist: 0 }]]);
      let fFront = [a];
      let bFront = [b];
      let fDepth = 0;
      let bDepth = 0;
      while (fFront.length > 0 && bFront.length > 0 && fDepth + bDepth < maxDepth) {
        const forward = fFront.length <= bFront.length;
        const seen = forward ? fwd : bwd;
        const other = forward ? bwd : fwd;
        const front = forward ? fFront : bFront;
        const depth = (forward ? fDepth : bDepth) + 1;
        const reached: { x: Adjacent; at: number }[] = [];
        for (const node of front) for (const x of await this.store.adjacent(node, forward ? direction : reverse(direction), types)) if (!seen.has(x.other)) reached.push({ x, at: node });
        const recs = await this.store.getRecords(reached.map(r => r.x.other));
        const next: number[] = [];
        let meet = -1;
        let best = Infinity;
        for (const { x, at } of reached) {
          if (seen.has(x.other)) continue;
          const r = recs.get(x.other);
          if (!r || !this.visible(r)) {
            seen.set(x.other, null);
            continue;
          }
          seen.set(x.other, { prev: at, via: x, record: r, dist: depth });
          if (fwd.size + bwd.size > maxVisited) {
            throw new GraphError('LIMIT', `path(${a}, ${b}): visited more than ${maxVisited} records without finding a path; lower maxDepth, filter by type, or raise maxVisited`);
          }
          // Every record of this round is `depth` away; of the meeting points, take the one nearest the other end
          const there = other.get(x.other);
          if (there && depth + there.dist < best) {
            best = depth + there.dist;
            meet = x.other;
          }
          next.push(x.other);
        }
        if (meet !== -1 && best <= maxDepth) {
          const head: RecordRow[] = [];
          const headVias: Adjacent[] = [];
          for (let cur = meet; cur !== a; ) {
            const step = fwd.get(cur)!;
            head.push(step.record);
            headVias.push(step.via!);
            cur = step.prev;
          }
          head.push(start);
          head.reverse();
          headVias.reverse();
          const tailVias: Adjacent[] = [];
          const tail: RecordRow[] = [];
          for (let cur = meet; cur !== b; ) {
            const step = bwd.get(cur)!;
            tailVias.push(step.via!);
            cur = step.prev;
            tail.push(bwd.get(cur)!.record);
          }
          const vias = [...headVias, ...tailVias];
          const edges = await this.store.getEdges(vias.map(v => v.edge));
          return { records: [...head, ...tail].map(toPublic), edges: vias.map(v => toEdge(edges.get(v.edge)!)), length: vias.length };
        }
        if (forward) {
          fFront = next;
          fDepth = depth;
        } else {
          bFront = next;
          bDepth = depth;
        }
      }
      return null;
    });
  }

  /** Every label with its number of records (as visible to this context) */
  async labels(): Promise<{ label: string; count: number }[]> {
    return this.read(async () => {
      const out: { label: string; count: number }[] = [];
      for (const { key, count } of await this.store.stats('L|')) {
        const label = key.slice(2);
        const n = this.store.policies.restricts(label, 'SELECT', this.ctx) ? await this.countVisible(label) : count;
        if (n > 0) out.push({ label, count: n });
      }
      return out.sort((x, y) => (x.label < y.label ? -1 : x.label > y.label ? 1 : 0));
    });
  }

  private async countVisible(label: string): Promise<number> {
    let n = 0;
    await this.eachVisible(label, () => {
      n++;
    });
    return n;
  }

  private async eachVisible(label: string, fn: (r: RecordRow) => void | Promise<void>): Promise<void> {
    let batch: number[] = [];
    const flush = async () => {
      const recs = await this.store.getRecords(batch);
      batch = [];
      for (const r of recs.values()) if (this.visible(r)) await fn(r);
    };
    for await (const id of this.store.labelIds(label)) {
      batch.push(id);
      if (batch.length >= MAX_BATCH) await flush();
    }
    await flush();
  }

  /**
   * Properties (of one label, or all): name, type, label and how many records have it. A name
   * used with values of different types is listed once per type.
   */
  async properties(label?: string): Promise<{ label: string; name: string; type: PropType; count: number }[]> {
    if (label !== undefined) checkLabel(label, 'properties');
    return this.read(async () => {
      const rows = await this.store.propRows(label);
      const restricted = new Map<string, Map<string, number>>();
      for (const row of rows) {
        if (restricted.has(row.label) || !this.store.policies.restricts(row.label, 'SELECT', this.ctx)) continue;
        const counts = new Map<string, number>();
        await this.eachVisible(row.label, r => {
          const seen = new Set<string>();
          for (const e of valueEntries(r.data, new Set(r.vectors ?? []))) seen.add(`${e.name}\u0000${e.type}`);
          for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
        });
        restricted.set(row.label, counts);
      }
      return rows
        .map(row => ({ label: row.label, name: row.name, type: row.type, count: restricted.get(row.label)?.get(`${row.name}\u0000${row.type}`) ?? (restricted.has(row.label) ? 0 : row.count) }))
        .filter(p => p.count > 0)
        .sort((x, y) => cmpText(x.label, y.label) || cmpText(x.name, y.name) || cmpText(x.type, y.type));
    });
  }

  /** Relationship kinds: type, the labels at both ends, and how many */
  async relations(): Promise<{ type: string; from: string; to: string; count: number }[]> {
    return this.read(async () => {
      const out: { type: string; from: string; to: string; count: number }[] = [];
      for (const { key, count } of await this.store.stats('R|')) {
        const [, type, from, to] = key.split('|');
        const policies = this.store.policies;
        let n = count;
        if (policies.restricts(from, 'SELECT', this.ctx) || policies.restricts(to, 'SELECT', this.ctx)) {
          n = 0;
          await this.eachVisible(from, async r => {
            const adj = await this.store.adjacent(r.id, 'out', [type]);
            const recs = await this.store.getRecords(adj.map(x => x.other));
            for (const x of adj) {
              const o = recs.get(x.other);
              if (o && o.label === to && this.visible(o)) n++;
            }
          });
        }
        if (n > 0) out.push({ type, from, to, count: n });
      }
      return out.sort((x, y) => cmpText(x.type, y.type) || cmpText(x.from, y.from) || cmpText(x.to, y.to));
    });
  }

  /** Every record and relationship (visible to this context) as plain JSON, for import() */
  async export(): Promise<GraphExport> {
    return this.read(async () => {
      const records: GraphExport['records'] = [];
      const ids = new Set<number>();
      for await (const r of this.store.scanRecords()) {
        if (!this.visible(r)) continue;
        ids.add(r.id);
        records.push({ id: r.id, label: r.label, data: r.data, ...(r.vectors ? { vectors: r.vectors } : {}), createdAt: r.createdAt, updatedAt: r.updatedAt });
      }
      const edges: GraphExport['edges'] = [];
      for await (const e of this.store.scanEdges()) {
        if (ids.has(e.from) && ids.has(e.to)) edges.push({ id: e.id, from: e.from, to: e.to, type: e.type, data: e.data });
      }
      return { format: 'antopus-graph', version: 1, records, edges };
    });
  }

  /**
   * Add the records and relationships of an export() to this graph, in one transaction. Records
   * get new ids; the result maps each old id to its new one.
   */
  async import(doc: GraphExport | Record<string, unknown>, opts: ImportOptions = {}): Promise<{ records: number; edges: number; ids: Map<number | string, number> }> {
    if (!isPlainObject(doc) || doc.format !== 'antopus-graph' || doc.version !== 1) {
      throw new GraphError('VALIDATION', `import: expected the result of export() ({ format: 'antopus-graph', version: 1, records, edges })`);
    }
    const maxRecords = positiveInt(opts.maxRecords, 'import: maxRecords', 100_000);
    const maxEdges = positiveInt(opts.maxEdges, 'import: maxEdges', 1_000_000);
    const limits = valueLimits({});
    const inRecords = doc.records;
    const inEdges = doc.edges ?? [];
    if (!Array.isArray(inRecords) || !Array.isArray(inEdges)) throw new GraphError('VALIDATION', 'import: records and edges must be lists');
    if (inRecords.length > maxRecords) throw new GraphError('LIMIT', `import: ${inRecords.length} records is more than the limit (${maxRecords})`);
    if (inEdges.length > maxEdges) throw new GraphError('LIMIT', `import: ${inEdges.length} relationships is more than the limit (${maxEdges})`);
    const now = Date.now();
    const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : now);
    const keyOf = (v: unknown, where: string): number | string => {
      if ((typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && v.length > 0 && v.length <= 128)) return v;
      throw new GraphError('VALIDATION', `${where}: id must be a whole number or a short text, got ${show(v)}`);
    };
    const planned = inRecords.map((raw, i) => {
      const where = `import: records[${i}]`;
      if (!isPlainObject(raw)) throw new GraphError('VALIDATION', `${where}: expected an object`);
      const vectorNames = Array.isArray(raw.vectors) ? new Set(raw.vectors.filter((v): v is string => typeof v === 'string')) : new Set<string>();
      const { data, vectors } = flatData(raw.data ?? {}, `${where}.data`, limits, opts.vectors === true, vectorNames);
      return { key: keyOf(raw.id, where), label: checkLabel(raw.label, `${where}.label`), data, vectors, createdAt: time(raw.createdAt), updatedAt: time(raw.updatedAt) };
    });
    const keys = new Set<number | string>();
    for (const p of planned) {
      if (keys.has(p.key)) throw new GraphError('VALIDATION', `import: the id ${show(p.key)} is used by two records`);
      keys.add(p.key);
    }
    const edges = inEdges.map((raw, i) => {
      const where = `import: edges[${i}]`;
      if (!isPlainObject(raw)) throw new GraphError('VALIDATION', `${where}: expected an object`);
      const from = keyOf(raw.from, `${where}.from`);
      const to = keyOf(raw.to, `${where}.to`);
      if (!keys.has(from) || !keys.has(to)) throw new GraphError('VALIDATION', `${where}: relates ${show(from)} to ${show(to)}, which is not a record of the import`);
      return { from, to, type: checkEdgeType(raw.type, `${where}.type`), data: raw.data === null || raw.data === undefined ? null : flatData(raw.data, `${where}.data`, limits, false).data };
    });
    const pending: PendingGraphRecord[] = planned.map(p => ({ label: p.label, data: p.data, vectors: p.vectors }));
    if (this.store.hooks.size > 0) await this.store.prepare(pending);
    return this.write(async () => {
      const ids = new Map<number | string, number>();
      const rows = new Map<number | string, RecordRow>();
      for (let i = 0; i < planned.length; i++) {
        const p = planned[i];
        const row = await this.store.insertRecord(p.label, p.data, p.vectors, now, { createdAt: p.createdAt, updatedAt: p.updatedAt });
        if (!this.allowed(row, 'INSERT')) throw new GraphError('RLS', `import: the policies of label "${p.label}" do not allow adding records[${i}]`);
        ids.set(p.key, row.id);
        rows.set(p.key, row);
        await this.store.changed({ kind: 'add', id: row.id, label: row.label, data: row.data, old: null, vectors: p.vectors, pending: pending[i] });
      }
      for (const e of edges) await this.store.insertEdge(rows.get(e.from)!, rows.get(e.to)!, e.type, e.data);
      return { records: planned.length, edges: edges.length, ids };
    });
  }

  // ---------- AI: embeddings and search ----------

  /**
   * Embed a property for semantic search, automatically: every record that has it (of one
   * label, or of all) gets a vector of its text, now and on every later push/set, and the text
   * is indexed for word search too. Safe to call on every start (nothing happens the second
   * time). Embedding happens before a write takes the lock; when it fails, the record is saved
   * and embedded later (see db.ai.reindex()).
   */
  async indexProperty(name: string, opts: { label?: string } = {}): Promise<{ name: string; created: boolean }> {
    checkPropName(name, 'indexProperty');
    if (!isPlainObject(opts)) throw new GraphError('VALIDATION', 'indexProperty: options must be { label? }');
    for (const k of Object.keys(opts)) if (k !== 'label') throw new GraphError('VALIDATION', `indexProperty: unknown option "${k}" (use label)`);
    if (opts.label !== undefined) checkLabel(opts.label, 'indexProperty');
    const ai = await this.store.aiLoader?.();
    if (!ai) throw new GraphError('VALIDATION', 'indexProperty needs the AI layer, which this graph is not connected to');
    return ai.indexProperty(name, opts.label === undefined ? {} : { label: opts.label });
  }

  /**
   * Search records by text over the properties given to indexProperty(): words (BM25) and
   * meaning (nearest vectors), fused with reciprocal rank fusion; best first, each with _score.
   * labels and where narrow the records first (same filters as find); row-level security
   * applies. mode: 'hybrid' (default), 'semantic' or 'text'.
   */
  async search(query: { query: string; labels?: string | string[]; where?: GraphFilter; limit?: number; mode?: 'hybrid' | 'semantic' | 'text'; property?: string }): Promise<(GraphRecord & { _score: number })[]> {
    const ai = await this.store.aiLoader?.();
    if (!ai) throw new GraphError('VALIDATION', 'search needs the AI layer, which this graph is not connected to');
    return ai.graphSearch(this, query);
  }

  /**
   * @internal Every value of a property (of one label, or all), with its record: read from the
   * value index, so it costs the number of records that have the property. Visible records only.
   */
  async propertyValues(name: string, opts: { label?: string } = {}): Promise<{ id: number; label: string; value: GraphValue }[]> {
    checkPropName(name, 'propertyValues');
    const labels = opts.label === undefined ? null : [checkLabel(opts.label, 'propertyValues')];
    return this.read(async () => {
      const ids = new Set<number>();
      for (const p of this.store.propsNamed(name, labels)) await this.store.valueIds(p.id, '', () => true, ids);
      const recs = await this.store.getRecords(ids);
      const out: { id: number; label: string; value: GraphValue }[] = [];
      for (const r of recs.values()) if (this.visible(r) && hasOwn(r.data, name)) out.push({ id: r.id, label: r.label, value: r.data[name] });
      return out;
    });
  }
}

// ---------- Sorting and aggregates ----------

interface OrderBy {
  field: string;
  desc: boolean;
}

function parseOrder(raw: unknown, outputs: Set<string> | null): OrderBy[] {
  if (raw === undefined) return [];
  const terms = Array.isArray(raw) ? raw : [raw];
  if (terms.length > 16) throw new GraphError('VALIDATION', 'find: orderBy takes at most 16 terms');
  const out: OrderBy[] = [];
  const add = (field: string, desc: boolean) => {
    if (FORBIDDEN_KEYS.has(field) || field.length === 0 || field.length > 256) throw new GraphError('VALIDATION', `find: orderBy "${field.slice(0, 60)}" is not a property name`);
    if (outputs && !outputs.has(field)) throw new GraphError('VALIDATION', `find: with aggregate, orderBy names a groupBy property or an aggregate (${[...outputs].join(', ')}), not "${field}"`);
    if (!outputs && field.startsWith('$') && !META_FIELDS.has(field)) throw new GraphError('VALIDATION', `find: orderBy "${field}": only $id, $label, $createdAt, $updatedAt start with $`);
    out.push({ field, desc });
  };
  for (const t of terms) {
    if (typeof t === 'string') add(t.startsWith('-') ? t.slice(1) : t, t.startsWith('-'));
    else if (isPlainObject(t)) {
      for (const [field, dir] of Object.entries(t)) {
        if (dir !== 'asc' && dir !== 'desc') throw new GraphError('VALIDATION', `find: orderBy { ${field}: ${show(dir)} }: use 'asc' or 'desc'`);
        add(field, dir === 'desc');
      }
    } else throw new GraphError('VALIDATION', `find: orderBy takes 'name', '-name' or { name: 'asc' | 'desc' }, got ${show(t)}`);
  }
  return out;
}

function compareRecords(a: RecordRow, b: RecordRow, order: OrderBy[]): number {
  for (const o of order) {
    const va = fieldValue(a, o.field);
    const vb = fieldValue(b, o.field);
    const missingA = va === null || va === undefined;
    const missingB = vb === null || vb === undefined;
    // Records without the value come last either way
    if (missingA || missingB) {
      if (missingA !== missingB) return missingA ? 1 : -1;
      continue;
    }
    const c = compareStored(va, vb);
    if (c !== 0) return o.desc ? -c : c;
  }
  return a.id - b.id;
}

function compareRows(a: Record<string, unknown>, b: Record<string, unknown>, order: OrderBy[]): number {
  for (const o of order) {
    const c = compareStored(a[o.field], b[o.field]);
    if (c !== 0) return o.desc ? -c : c;
  }
  return 0;
}

const cmpText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface NormalAgg {
  fn: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'collect';
  field: string | null;
  label?: string;
  unique: boolean;
  limit: number;
}

function checkAggregate(raw: unknown): Record<string, NormalAgg> {
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) throw new GraphError('VALIDATION', `find: aggregate must be an object of named aggregates, like { n: 'count', total: { sum: 'amount' } }`);
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new GraphError('VALIDATION', 'find: at most 64 aggregates');
  const out: Record<string, NormalAgg> = {};
  for (const name of keys) {
    if (FORBIDDEN_KEYS.has(name) || name.length === 0 || name.length > 128) throw new GraphError('VALIDATION', `find: "${name.slice(0, 60)}" cannot name an aggregate`);
    const spec = raw[name];
    const where = `find: aggregate.${name}`;
    if (spec === 'count') {
      out[name] = { fn: 'count', field: null, unique: false, limit: 0 };
      continue;
    }
    if (!isPlainObject(spec)) throw new GraphError('VALIDATION', `${where}: use 'count' or { count | sum | avg | min | max | collect: property }`);
    const fns = (['count', 'sum', 'avg', 'min', 'max', 'collect'] as const).filter(f => spec[f] !== undefined);
    if (fns.length !== 1) throw new GraphError('VALIDATION', `${where}: give exactly one of count, sum, avg, min, max, collect`);
    for (const k of Object.keys(spec)) {
      if (![...fns, 'label', 'unique', 'limit'].includes(k)) throw new GraphError('VALIDATION', `${where}: unknown key "${k}"`);
    }
    const fn = fns[0];
    const arg = spec[fn];
    let field: string | null;
    if (fn === 'count' && arg === true) field = null;
    else if (typeof arg !== 'string' || arg.length === 0) throw new GraphError('VALIDATION', `${where}: ${fn} takes a property name${fn === 'count' ? ' or true' : ''}`);
    else if (fn === 'collect' && arg === '*') field = '*';
    else {
      if (arg.startsWith('$') ? !META_FIELDS.has(arg) : (checkPropName(arg, where), false)) throw new GraphError('VALIDATION', `${where}: "${arg}" is not a property`);
      field = arg;
    }
    out[name] = {
      fn,
      field,
      label: spec.label === undefined ? undefined : checkLabel(spec.label, `${where}.label`),
      unique: spec.unique === true,
      limit: positiveInt(spec.limit, `${where}.limit`, 1000, 100_000),
    };
  }
  return out;
}

function checkGroupBy(raw: unknown, hasAggregate: boolean): string[] {
  if (!hasAggregate) throw new GraphError('VALIDATION', 'find: groupBy needs aggregate');
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0 || list.length > 16) throw new GraphError('VALIDATION', 'find: groupBy takes 1 to 16 properties');
  return list.map(g => {
    if (typeof g !== 'string') throw new GraphError('VALIDATION', `find: groupBy takes property names, got ${show(g)}`);
    if (g.startsWith('$')) {
      if (!META_FIELDS.has(g)) throw new GraphError('VALIDATION', `find: groupBy "${g}" is not a property`);
      return g;
    }
    return checkPropName(g, 'find: groupBy');
  });
}

function computeAggregate(agg: NormalAgg, rows: RecordRow[]): unknown {
  if (agg.fn === 'count') {
    if (agg.field === null) return rows.length;
    return rows.filter(r => {
      const v = fieldValue(r, agg.field!);
      return v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0);
    }).length;
  }
  if (agg.fn === 'collect' && agg.field === '*') return rows.slice(0, agg.limit).map(toPublic);
  const values: unknown[] = [];
  for (const r of rows) {
    const v = fieldValue(r, agg.field!);
    if (Array.isArray(v)) for (const x of v) (x !== null ? values.push(x) : 0);
    else if (v !== null && v !== undefined) values.push(v);
  }
  switch (agg.fn) {
    case 'sum':
      return values.reduce<number>((s, v) => (typeof v === 'number' ? s + v : s), 0);
    case 'avg': {
      const nums = values.filter((v): v is number => typeof v === 'number');
      return nums.length ? nums.reduce((s, v) => s + v, 0) / nums.length : null;
    }
    case 'min':
    case 'max': {
      let best: unknown = null;
      for (const v of values) {
        if (best === null) best = v;
        else {
          const c = compareStored(v, best);
          if (agg.fn === 'min' ? c < 0 : c > 0) best = v;
        }
      }
      return best;
    }
    case 'collect': {
      const out: unknown[] = [];
      const seen = new Set<string>();
      for (const v of values) {
        if (agg.unique) {
          const k = typeof v + ':' + String(v);
          if (seen.has(k)) continue;
          seen.add(k);
        }
        out.push(v);
        if (out.length >= agg.limit) break;
      }
      return out;
    }
  }
  return null;
}

