// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import { Catalog, TableSchema } from '../engine/catalog.js';
import { QueryExecutor } from '../engine/executor.js';
import { ColumnDef } from '../parser/sql.js';
import { RecordCodec, Value } from '../storage/record.js';
import { Analyzer, AnalyzerSpec, autoFuzziness, editDistance } from './analyzer.js';
import type { Transaction, TransactionManager } from '../storage/transactions.js';
import { quantize, vectorScore, prepareQuery, fromDot, int8Dot, TopK, VECTOR_PIECE_BYTES } from './vector.js';
import {
  GEOHASH_PRECISION, geohashEncode, geohashDecode, parseGeoPoints, parseGeoPoint, parseDistance,
  haversine, cellsForCircle, cellsForBox, distanceUnit, GeoPoint,
} from './geo.js';

// ---------- Public types ----------

export type FieldType = 'text' | 'keyword' | 'number' | 'date' | 'boolean' | 'vector' | 'geo_point';

export type VectorSimilarity = 'cosine' | 'dot_product' | 'l2_norm';

export interface FieldMapping {
  type: FieldType;
  /** Analyzer for text fields (default: the index analyzer) */
  analyzer?: AnalyzerSpec;
  /** Analyzer applied to query text (default: same as analyzer) */
  searchAnalyzer?: AnalyzerSpec;
  /** Text fields: also index the exact value as "<field>.keyword" (for term filters, sorting, facets) */
  keyword?: boolean;
  /** Vector fields: number of dimensions (required) */
  dims?: number;
  /** Vector fields: how closeness is measured (default "cosine") */
  similarity?: VectorSimilarity;
}

export type MappingInput = FieldType | FieldMapping;

export interface CreateSearchIndexOptions {
  /** Field types, by dotted path ("author.name"). */
  mappings?: Record<string, MappingInput>;
  /** Map fields that are not in `mappings` automatically (default true) */
  dynamic?: boolean;
  /** Default analyzer for text fields (default "standard") */
  analyzer?: AnalyzerSpec;
  /** Keep the index in sync with a SQL table or a collection */
  source?: { table: string } | { collection: string };
  /** Only index (and, for a source, store) these fields */
  fields?: string[];
  /**
   * Shape each source row before it is indexed: add computed fields, look up related data,
   * or return null to leave the row out. Runs inside the writing transaction.
   */
  transform?: (doc: Record<string, any>) => Record<string, any> | null | undefined;
}

export type Query = Record<string, any>;

/** k-nearest-neighbour search on a vector field */
export interface KnnSearch {
  field: string;
  query_vector: number[];
  /** How many nearest documents to return (default 10) */
  k?: number;
  /** How many candidates to re-score exactly (default max(k * 10, 100)); more = more accurate */
  num_candidates?: number;
  /** Only consider documents matching this query */
  filter?: Query | Query[];
  /** Minimum similarity (cosine/dot product value, or maximum l2 distance) */
  similarity?: number;
  boost?: number;
}

/**
 * A script for script_score / function_score: a JavaScript function (never a string, so
 * scripts cannot be sent over HTTP)
 */
export type ScoreScript = (doc: {
  _id: string;
  _score: number;
  _source: any;
  /** Indexed values of a field (numbers for number/date fields) */
  values(field: string): unknown[];
}) => number;

export interface SearchRequest {
  query?: Query;
  /** Vector search; combined with `query` (scores add up, or see `rank`) */
  knn?: KnnSearch | KnnSearch[];
  /** Combine the rankings of `query` and `knn` with reciprocal rank fusion instead of adding scores */
  rank?: { rrf?: { rank_constant?: number; rank_window_size?: number } };
  /** Drop hits scoring below this */
  min_score?: number;
  from?: number;
  size?: number;
  /**
   * e.g. [{ price: 'asc' }, { rating: { order: 'desc' } }, '_score',
   * { _geo_distance: { location: { lat: 52.37, lon: 4.89 }, order: 'asc', unit: 'km' } }]
   */
  sort?: (string | Record<string, 'asc' | 'desc' | { order?: 'asc' | 'desc'; [key: string]: any }>)[];
  /** true (default), false, or a list of fields to return */
  _source?: boolean | string[];
  highlight?: {
    fields: string[] | Record<string, { fragment_size?: number; number_of_fragments?: number }>;
    pre_tags?: string[];
    post_tags?: string[];
    fragment_size?: number;
    number_of_fragments?: number;
  };
  aggs?: Record<string, Aggregation>;
  aggregations?: Record<string, Aggregation>;
}

export type Aggregation = Record<string, any> & { aggs?: Record<string, Aggregation> };

export interface SearchHit<T = any> {
  _index: string;
  _id: string;
  _score: number | null;
  _source?: T;
  highlight?: Record<string, string[]>;
  sort?: unknown[];
}

export interface SearchResponse<T = any> {
  took: number;
  timed_out: false;
  hits: { total: { value: number; relation: 'eq' }; max_score: number | null; hits: SearchHit<T>[] };
  aggregations?: Record<string, any>;
}

export interface Suggestion {
  text: string;
  freq: number;
}

// ---------- Storage layout ----------

/** Internal tables of search indexes (hidden in Studio) */
export const SEARCH_TABLE_PREFIX = '_search_';
const REGISTRY_TABLE = '_search_indexes';
const SEP = '\u0000';
const EXISTS_FIELD = '_exists';
const KEYWORD_IGNORE_ABOVE = 256;
const MAX_ID_LENGTH = 512;
const INDEX_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

// BM25 parameters (Elasticsearch defaults)
const K1 = 1.2;
const B = 0.75;
const MAX_EXPANSIONS = 50;
const MAX_PREFIX_EXPANSIONS = 1000;

const REGISTRY_COLUMNS: ColumnDef[] = [
  { name: 'name', type: 'TEXT', isPrimaryKey: true },
  { name: 'definition', type: 'JSON', isNotNull: true },
  { name: 'stats', type: 'JSON', isNotNull: true },
];
const DATA_TABLES: Record<'docs' | 'terms' | 'postings' | 'numbers' | 'vectors' | 'vecraw' | 'geo', ColumnDef[]> = {
  docs: [
    { name: 'id', type: 'TEXT', isPrimaryKey: true },
    { name: 'source', type: 'JSON' },
  ],
  terms: [
    { name: 'key', type: 'TEXT', isPrimaryKey: true },
    { name: 'df', type: 'INTEGER' },
  ],
  postings: [
    { name: 'key', type: 'TEXT', isPrimaryKey: true },
    { name: 'tf', type: 'INTEGER' },
    { name: 'len', type: 'INTEGER' },
    { name: 'positions', type: 'JSON' },
  ],
  numbers: [{ name: 'key', type: 'TEXT', isPrimaryKey: true }],
  vectors: [
    { name: 'key', type: 'TEXT', isPrimaryKey: true },
    { name: 'q', type: 'BLOB' },
    { name: 'scale', type: 'REAL' },
    { name: 'norm2', type: 'REAL' },
  ],
  vecraw: [
    { name: 'key', type: 'TEXT', isPrimaryKey: true },
    { name: 'v', type: 'BLOB' },
  ],
  geo: [{ name: 'key', type: 'TEXT', isPrimaryKey: true }],
};
type DataKind = 'docs' | 'terms' | 'postings' | 'numbers' | 'vectors' | 'vecraw' | 'geo';
const DATA_KINDS = Object.keys(DATA_TABLES) as DataKind[];

interface IndexDefinition {
  name: string;
  mappings: Record<string, FieldMapping>;
  /** The mappings as declared (mappings also holds fields learned from documents) */
  declared?: Record<string, FieldMapping>;
  dynamic: boolean;
  analyzer: AnalyzerSpec;
  source?: { kind: 'table' | 'collection'; name: string };
  fields?: string[];
  /** Fingerprint of the transform function's code; the function itself lives in the app */
  transform?: string;
}

interface IndexStats {
  docCount: number;
  /** Sum of token counts per text field, for BM25's average field length */
  fieldLengths: Record<string, number>;
  /** Source rows changed while the transform function was unknown: rebuild when it is defined */
  stale?: boolean;
}

interface Posting {
  field: string;
  term: string;
  tf: number;
  len: number;
  positions: number[];
}

interface DocEntries {
  postings: Posting[];
  numbers: { field: string; value: number }[];
  lengths: Record<string, number>;
  vectors: { field: string; values: Float32Array }[];
  geo: { field: string; hash: string }[];
}

/**
 * Linear wildcard match (no regex), so a pattern full of `*` can never cause catastrophic
 * backtracking (ReDoS) — the previous `*`→`.*` regex went exponential. `*` matches any
 * sequence; `?` matches any single character only when `questionMark` is true (otherwise literal).
 */
function wildcardMatch(value: string, pattern: string, questionMark: boolean): boolean {
  const n = value.length, m = pattern.length;
  let i = 0, j = 0, star = -1, mark = 0;
  while (i < n) {
    const pc = pattern[j];
    if (j < m && pc !== '*' && (pc === value[i] || (questionMark && pc === '?'))) { i++; j++; }
    else if (j < m && pc === '*') { star = j++; mark = i; }
    else if (star !== -1) { j = star + 1; i = ++mark; }
    else return false;
  }
  while (j < m && pattern[j] === '*') j++;
  return j === m;
}

/** Key of one piece of a stored vector: field, document, piece number (sorts in piece order) */
function pieceKey(field: string, id: string, piece: number): string {
  return field + SEP + id + SEP + piece.toString(36).padStart(2, '0');
}

/** A copy of doc with only the given (dotted) paths */
function pickPaths(doc: any, paths: string[]): any {
  if (doc === null || typeof doc !== 'object') return doc;
  let out: any = {};
  for (const path of paths) {
    const value = getPath(doc, path);
    if (value !== undefined) out = withPath(out, path, value);
  }
  return out;
}

/** A copy of doc with value set at a dotted path (copies only the objects along the path) */
function withPath(doc: any, path: string, value: unknown): any {
  if (path in doc || !path.includes('.')) return { ...doc, [path]: value };
  const [head, ...rest] = path.split('.');
  const child = doc[head] !== null && typeof doc[head] === 'object' ? doc[head] : {};
  return { ...doc, [head]: withPath(child, rest.join('.'), value) };
}

/** A copy of doc without the given dotted paths */
function withoutPaths(doc: any, paths: string[]): any {
  let out = doc;
  for (const path of paths) {
    if (path in out) {
      const { [path]: _, ...rest } = out;
      out = rest;
      continue;
    }
    const [head, ...tail] = path.split('.');
    if (tail.length && out[head] !== null && typeof out[head] === 'object' && !Array.isArray(out[head])) {
      out = { ...out, [head]: withoutPaths(out[head], [tail.join('.')]) };
    }
  }
  return out;
}

function toVector(value: unknown, mapping: FieldMapping, field: string): Float32Array {
  if (!Array.isArray(value) && !(value instanceof Float32Array) && !(value instanceof Float64Array)) {
    throw new Error(`Vector field "${field}" needs an array of ${mapping.dims} numbers`);
  }
  const arr = value as ArrayLike<unknown>;
  if (arr.length !== mapping.dims) {
    throw new Error(`Vector field "${field}" needs ${mapping.dims} dimensions, got ${arr.length}`);
  }
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const n = arr[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`Vector field "${field}" contains a value that is not a number`);
    out[i] = n;
  }
  if (mapping.similarity === 'cosine' && !out.some(x => x !== 0)) {
    throw new Error(`Vector field "${field}": an all-zero vector has no direction (cosine similarity)`);
  }
  return out;
}

/** Float32 values printed without float noise (0.1 instead of 0.10000000149011612) */
function roundFloat(x: number): number {
  return Number(x.toPrecision(7));
}

function packPositions(positions: number[]): Uint8Array {
  const out = new Uint8Array(positions.length * 4);
  const view = new DataView(out.buffer);
  positions.forEach((p, i) => view.setUint32(i * 4, p, true));
  return out;
}

function unpackPositions(packed: Uint8Array): number[] {
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const out: number[] = new Array(packed.byteLength >> 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getUint32(i * 4, true);
  return out;
}

/** Inverse of sortableNumber */
function fromSortableNumber(hex: string): number {
  const buf = Buffer.from(hex, 'hex');
  if (buf[0] & 0x80) {
    buf[0] &= 0x7f;
  } else {
    for (let i = 0; i < 8; i++) buf[i] = ~buf[i] & 0xff;
  }
  return buf.readDoubleBE(0);
}

/** Order-preserving string form of a number, so B-tree ranges are numeric ranges */
function sortableNumber(n: number): string {
  const buf = Buffer.alloc(8);
  buf.writeDoubleBE(n === 0 ? 0 : n); // fold -0 into 0
  if (buf[0] & 0x80) {
    for (let i = 0; i < 8; i++) buf[i] = ~buf[i] & 0xff;
  } else {
    buf[0] |= 0x80;
  }
  return buf.toString('hex');
}

function getPath(doc: any, path: string): unknown {
  if (doc === null || typeof doc !== 'object') return undefined;
  if (path in doc) return doc[path];
  let curr = doc;
  for (const part of path.split('.')) {
    if (curr === null || curr === undefined) return undefined;
    curr = curr[part];
  }
  return curr;
}

/** Every leaf value of a document, by dotted path; arrays contribute each element */
function flatten(doc: any, prefix = '', out = new Map<string, unknown[]>(), skip?: Set<string>): Map<string, unknown[]> {
  if (doc === null || typeof doc !== 'object') return out;
  for (const [key, value] of Object.entries(doc)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (skip?.has(path)) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'object' && !(v instanceof Date)) {
        flatten(v, path, out, skip);
      } else {
        const list = out.get(path) ?? [];
        list.push(v instanceof Date ? v.toISOString() : v);
        out.set(path, list);
      }
    }
  }
  return out;
}

function toNumber(value: unknown, type: FieldType): number | null {
  if (type === 'date') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const ms = Date.parse(value);
      return Number.isNaN(ms) ? null : ms;
    }
    return null;
  }
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function asArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function normalizeMapping(input: MappingInput): FieldMapping {
  const m: FieldMapping = typeof input === 'string' ? { type: input } : { ...input };
  if (!['text', 'keyword', 'number', 'date', 'boolean', 'vector', 'geo_point'].includes(m.type)) {
    throw new Error(`Unknown field type "${m.type}"`);
  }
  if (m.type === 'vector') {
    if (!Number.isInteger(m.dims) || m.dims! < 1 || m.dims! > 4096) throw new Error('A vector field needs dims: 1 to 4096');
    m.similarity ??= 'cosine';
    if (!['cosine', 'dot_product', 'l2_norm'].includes(m.similarity)) throw new Error(`Unknown vector similarity "${m.similarity}"`);
  }
  return m;
}

/** Scores per document id */
type Scores = Map<string, number>;

interface EvalContext {
  /** Terms each field's matches were made of, for highlighting */
  highlight: Map<string, Set<string>>;
  /** Documents and field values loaded while running this search */
  cache: ValueCache;
}

function newContext(): EvalContext {
  return { highlight: new Map(), cache: { sources: new Map(), fromIndex: new Map() } };
}

type WriteOp<T> = (df: Map<string, number>) => Promise<T>;

interface GroupItem {
  op: WriteOp<any>;
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  result?: any;
}

/** The loaded state and logic of one index (use it through SearchIndex) */
class IndexCore {
  private analyzers = new Map<string, Analyzer>();
  private writeQueue: Promise<unknown> = Promise.resolve();
  /** Document-frequency changes of the running transaction, applied once when it commits */
  private pending: { tx: Transaction; df: Map<string, number> } | null = null;
  /** Writes waiting for the writer lock; they all go into one transaction */
  private group: GroupItem[] | null = null;
  /** @internal Stops syncing with the source table */
  unsubscribe: () => void = () => {};

  /** @internal */
  constructor(
    private engine: SearchEngine,
    public def: IndexDefinition,
    public stats: IndexStats
  ) {}

  /** @internal Adopt state re-read after a rollback */
  restore(def: IndexDefinition, stats: IndexStats): void {
    this.def = def;
    this.stats = stats;
    this.pending = null;
    this.analyzers.clear();
  }

  get name(): string {
    return this.def.name;
  }

  /** Current field mappings (including dynamically added fields) */
  get mappings(): Record<string, FieldMapping> {
    return JSON.parse(JSON.stringify(this.def.mappings));
  }

  get source(): { table: string } | { collection: string } | undefined {
    if (!this.def.source) return undefined;
    return this.def.source.kind === 'table' ? { table: this.def.source.name } : { collection: this.def.source.name };
  }

  /** Number of documents in the index (O(1)) */
  get docCount(): number {
    return this.stats.docCount;
  }

  // ---------- Writing ----------

  /** Add or replace a document; returns its id (generated if not given) */
  async put(id: string | number | undefined, doc: Record<string, any>): Promise<string> {
    this.assertWritable();
    const docId = id === undefined || id === null ? crypto.randomUUID() : String(id);
    await this.enqueue(df => this.write(docId, doc, df));
    return docId;
  }

  /** Add a document with a generated id */
  add(doc: Record<string, any>): Promise<string> {
    return this.put(undefined, doc);
  }

  /** Index many documents at once: [{ id?, doc }]. Much faster than one put() per document. */
  async bulk(items: { id?: string | number; doc: Record<string, any> }[]): Promise<string[]> {
    this.assertWritable();
    const ids = items.map(item => (item.id === undefined || item.id === null ? crypto.randomUUID() : String(item.id)));
    await this.batch(async df => {
      for (let i = 0; i < items.length; i++) await this.write(ids[i], items[i].doc, df);
    });
    return ids;
  }

  async delete(id: string | number): Promise<boolean> {
    this.assertWritable();
    return this.enqueue(df => this.remove(String(id), df));
  }

  /**
   * Run a write in the caller's transaction, or in one shared with every other write that
   * arrives while waiting for the writer lock. Many concurrent put() calls thus cost about as
   * much as one bulk(). If the shared transaction fails, each write is retried on its own so
   * one bad document does not fail the others.
   */
  private enqueue<T>(op: WriteOp<T>): Promise<T> {
    if (this.engine.currentTx()) return this.batch(op);
    return new Promise<T>((resolve, reject) => {
      const item: GroupItem = { op, resolve, reject };
      if (this.group) {
        this.group.push(item);
        return;
      }
      this.group = [item];
      void this.runGroup();
    });
  }

  private async runGroup(): Promise<void> {
    let items: GroupItem[] = [];
    try {
      await this.engine.transact(async () => {
        // Taken once the lock is ours: everything queued meanwhile is included
        items = this.group ?? [];
        this.group = null;
        await this.serialize(async () => {
          const df = this.txDf();
          for (const item of items) item.result = await item.op(df);
        });
      });
      for (const item of items) item.resolve(item.result);
    } catch (err) {
      if (items.length === 0 && this.group) {
        items = this.group;
        this.group = null;
      }
      if (items.length === 1) return items[0].reject(err);
      for (const item of items) this.batch(item.op).then(item.resolve, item.reject);
    }
  }

  /** Run writes in a transaction; term document frequencies are applied once at commit */
  private batch<T>(op: WriteOp<T>): Promise<T> {
    return this.engine.transact(() => this.serialize(() => op(this.txDf())));
  }

  private txDf(): Map<string, number> {
    const tx = this.engine.currentTx();
    if (!tx) throw new Error('Search index writes must run in a transaction');
    if (!this.pending || this.pending.tx !== tx) {
      this.pending = { tx, df: new Map() };
      tx.beforeCommit.set(this, () => this.flushPending());
    }
    return this.pending.df;
  }

  /**
   * Apply each term's total change once (a common term in a batch of 500 documents is
   * updated once, not 500 times), then save the index statistics
   */
  private async flushPending(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    const terms = this.table('terms');
    for (const [key, delta] of pending.df) {
      if (delta === 0) continue;
      const raw = await terms.btree.get(key);
      const next = (raw ? (RecordCodec.decode(raw)[1] as number) : 0) + delta;
      if (next <= 0) await terms.btree.delete(key);
      else await terms.btree.insert(key, RecordCodec.encode([null, next]), true);
    }
    await this.engine.saveRegistry(this.def, this.stats);
  }

  async get<T = any>(id: string | number): Promise<T | null> {
    await this.engine.ready();
    const raw = await this.table('docs').btree.get(String(id));
    return raw ? ((await this.withVectors(String(id), RecordCodec.decode(raw)[1])) as T) : null;
  }

  /** Rebuild from the source table/collection (or re-analyze stored documents), all-or-nothing */
  reindex(): Promise<void> {
    return this.batch(df => this.rebuild(df));
  }

  private async rebuild(df: Map<string, number>): Promise<void> {
    const stored: { id: string; doc: any }[] = [];
    if (!this.def.source) {
      for await (const entry of this.table('docs').btree.scan()) {
        const [id, doc] = RecordCodec.decode(entry.value) as [string, any];
        stored.push({ id, doc: await this.withVectors(id, doc) });
      }
    }
    for (const kind of DATA_KINDS) await this.engine.catalogRef.resetTableTree(this.tableName(kind));
    // The terms table was emptied: forget changes counted against the old one
    df.clear();
    this.stats = { docCount: 0, fieldLengths: {} };
    if (this.def.source) {
      await this.engine.forEachSourceRow(this.def, async row => {
        const doc = this.sourceDoc(row);
        if (doc) await this.write(doc.id, doc.doc, df);
      });
    } else {
      for (const { id, doc } of stored) await this.write(id, doc, df);
    }
  }

  /** @internal Keep a source-backed index in step with its table (runs in the writing statement's transaction) */
  async applySourceChange(oldRow: Record<string, any> | null, newRow: Record<string, any> | null): Promise<void> {
    if (this.def.transform && !this.engine.transformFor(this.def.name)) {
      // The function that shapes documents is only known to the app that defined it. Writes
      // still succeed; the index catches up when the app calls defineIndex() again.
      if (!this.stats.stale) {
        await this.batch(async () => {
          this.stats.stale = true;
        });
      }
      return;
    }
    const oldDoc = oldRow && this.sourceDoc(oldRow);
    const newDoc = newRow && this.sourceDoc(newRow);
    // Changes to columns the index does not use need no work
    if (oldDoc && newDoc && oldDoc.id === newDoc.id && JSON.stringify(oldDoc.doc) === JSON.stringify(newDoc.doc)) return;
    await this.batch(async df => {
      if (oldDoc && (!newDoc || newDoc.id !== oldDoc.id)) await this.remove(oldDoc.id, df);
      if (newDoc) await this.write(newDoc.id, newDoc.doc, df);
    });
  }

  /** The document a source row becomes: `fields` picked, then `transform` applied (null = not indexed) */
  sourceDoc(row: Record<string, any>): { id: string; doc: any } | null {
    const def = this.def;
    let id: string;
    let doc: any;
    if (def.source!.kind === 'collection') {
      if (!row._data || typeof row._data !== 'object') return null;
      id = String(row._id);
      doc = row._data;
    } else {
      const table = this.engine.catalogRef.getTable(def.source!.name);
      if (!table) return null;
      id = String(row[table.primaryKeyCol]);
      doc = { ...row };
    }
    const transform = this.engine.transformFor(def.name);
    if (transform) {
      doc = transform(doc);
      if (doc === null || doc === undefined) return null;
    }
    if (def.fields) doc = pickPaths(doc, def.fields);
    return { id, doc };
  }

  private assertWritable(): void {
    if (this.def.source) {
      throw new Error(`Search index "${this.name}" follows ${this.def.source.kind} "${this.def.source.name}"; change the data there instead`);
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private async write(id: string, doc: Record<string, any>, df: Map<string, number>): Promise<void> {
    if (id.length === 0 || id.length > MAX_ID_LENGTH || id.includes(SEP)) {
      throw new Error(`Invalid document id "${id}"`);
    }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('A search document must be a JSON object');
    }
    // Analyze (and validate) first: a rejected document must not change anything
    const entries = this.entriesFor(doc);
    const docs = this.table('docs');
    const old = await docs.btree.get(id);
    if (old) await this.removeEntries(id, RecordCodec.decode(old)[1], df);
    const postings = this.table('postings');
    const numbers = this.table('numbers');

    // Values carry no copy of the key (it is the B-tree key already); positions are packed binary
    for (const p of entries.postings) {
      await postings.btree.insert(p.field + SEP + p.term + SEP + id, RecordCodec.encode([null, p.tf, p.len, packPositions(p.positions)]), true);
      const termKey = p.field + SEP + p.term;
      df.set(termKey, (df.get(termKey) ?? 0) + 1);
    }
    for (const n of entries.numbers) {
      await numbers.btree.insert(n.field + SEP + sortableNumber(n.value) + SEP + id, RecordCodec.encode([null]), true);
    }
    // Vectors: an 8-bit copy for fast scanning, and the exact values for final scoring
    for (const v of entries.vectors) {
      const q = quantize(v.values, this.mappingFor(v.field)!.similarity === 'cosine');
      const exact = new Uint8Array(v.values.buffer, v.values.byteOffset, v.values.byteLength);
      for (let i = 0, off = 0; off < q.bytes.length; i++, off += VECTOR_PIECE_BYTES) {
        const piece = q.bytes.subarray(off, off + VECTOR_PIECE_BYTES);
        await this.table('vectors').btree.insert(pieceKey(v.field, id, i), RecordCodec.encode([null, piece, i === 0 ? q.scale : null, i === 0 ? q.norm2 : null]), true);
      }
      for (let i = 0, off = 0; off < exact.length; i++, off += VECTOR_PIECE_BYTES) {
        await this.table('vecraw').btree.insert(pieceKey(v.field, id, i), RecordCodec.encode([null, exact.subarray(off, off + VECTOR_PIECE_BYTES)]), true);
      }
    }
    for (const g of entries.geo) {
      await this.table('geo').btree.insert(g.field + SEP + g.hash + SEP + id, RecordCodec.encode([null]), true);
    }
    // Vectors are kept out of the stored document (they live in their own table)
    const stored = entries.vectors.length ? withoutPaths(doc, entries.vectors.map(v => v.field)) : doc;
    await docs.btree.insert(id, RecordCodec.encode([id, stored as Value]), true);

    this.stats.docCount++;
    for (const [field, len] of Object.entries(entries.lengths)) {
      this.stats.fieldLengths[field] = (this.stats.fieldLengths[field] ?? 0) + len;
    }
  }

  private async remove(id: string, df: Map<string, number>): Promise<boolean> {
    const docs = this.table('docs');
    const raw = await docs.btree.get(id);
    if (!raw) return false;
    await this.removeEntries(id, RecordCodec.decode(raw)[1], df);
    await docs.btree.delete(id);
    return true;
  }

  private async removeEntries(id: string, stored: any, df: Map<string, number>): Promise<void> {
    const entries = this.entriesFor(await this.withVectors(id, stored), false);
    const postings = this.table('postings');
    const numbers = this.table('numbers');
    for (const p of entries.postings) {
      if (await postings.btree.delete(p.field + SEP + p.term + SEP + id)) {
        const termKey = p.field + SEP + p.term;
        df.set(termKey, (df.get(termKey) ?? 0) - 1);
      }
    }
    for (const n of entries.numbers) {
      await numbers.btree.delete(n.field + SEP + sortableNumber(n.value) + SEP + id);
    }
    for (const v of entries.vectors) {
      const dims = v.values.length;
      for (let i = 0; i * VECTOR_PIECE_BYTES < dims; i++) await this.table('vectors').btree.delete(pieceKey(v.field, id, i));
      for (let i = 0; i * VECTOR_PIECE_BYTES < dims * 4; i++) await this.table('vecraw').btree.delete(pieceKey(v.field, id, i));
    }
    for (const g of entries.geo) {
      await this.table('geo').btree.delete(g.field + SEP + g.hash + SEP + id);
    }
    this.stats.docCount = Math.max(0, this.stats.docCount - 1);
    for (const [field, len] of Object.entries(entries.lengths)) {
      this.stats.fieldLengths[field] = Math.max(0, (this.stats.fieldLengths[field] ?? 0) - len);
    }
  }

  private vectorFields(): string[] {
    return Object.entries(this.def.mappings).filter(([, m]) => m.type === 'vector').map(([f]) => f);
  }

  /** The stored document with its vectors put back */
  private async withVectors(id: string, stored: any): Promise<any> {
    const fields = this.vectorFields();
    if (!fields.length || stored === null || typeof stored !== 'object') return stored;
    let doc = stored;
    for (const field of fields) {
      const vec = await this.exactVector(field, id);
      if (vec) doc = withPath(doc, field, Array.from(vec, roundFloat));
    }
    return doc;
  }

  private async exactVector(field: string, id: string): Promise<Float32Array | null> {
    const dims = this.mappingFor(field)?.dims ?? 0;
    const out = new Uint8Array(dims * 4);
    for (let i = 0, off = 0; off < out.length; i++, off += VECTOR_PIECE_BYTES) {
      const raw = await this.table('vecraw').btree.get(pieceKey(field, id, i));
      if (!raw) return null;
      out.set(RecordCodec.decode(raw)[1] as Uint8Array, off);
    }
    return dims ? new Float32Array(out.buffer) : null;
  }

  /** Everything a document contributes to the index. `learn` adds dynamic mappings. */
  private entriesFor(doc: any, learn = true): DocEntries {
    const entries: DocEntries = { postings: [], numbers: [], lengths: {}, vectors: [], geo: [] };
    const byKey = new Map<string, Posting>();
    const addTerm = (field: string, term: string, position: number, len: number) => {
      const key = field + SEP + term;
      const existing = byKey.get(key);
      if (existing) {
        existing.tf++;
        existing.positions.push(position);
      } else {
        const posting = { field, term, tf: 1, len, positions: [position] };
        byKey.set(key, posting);
        entries.postings.push(posting);
      }
    };

    // Vectors and geo points are structured values: read them whole, not leaf by leaf
    const structured = new Set<string>();
    for (const [path, mapping] of Object.entries(this.def.mappings)) {
      if (mapping.type !== 'vector' && mapping.type !== 'geo_point') continue;
      structured.add(path);
      const value = getPath(doc, path);
      if (value === undefined || value === null) continue;
      if (mapping.type === 'vector') {
        entries.vectors.push({ field: path, values: toVector(value, mapping, path) });
      } else {
        const hashes = new Set(parseGeoPoints(value, path).map(p => geohashEncode(p.lat, p.lon, GEOHASH_PRECISION)));
        for (const hash of hashes) entries.geo.push({ field: path, hash });
      }
      addTerm(EXISTS_FIELD, path, 0, 1);
    }

    const fields = this.def.fields;
    for (const [path, values] of flatten(doc, '', new Map(), structured)) {
      if (fields && !fields.some(f => path === f || path.startsWith(f + '.'))) continue;
      const mapping = this.mappingFor(path) ?? (learn ? this.learnMapping(path, values[0]) : this.guessMapping(values[0]));
      if (!mapping) continue;
      let indexed = false;

      if (mapping.type === 'text') {
        // Array values are indexed as one field with a position gap between elements
        const tokens: { term: string; position: number }[] = [];
        let offset = 0;
        for (const value of values) {
          const analyzed = this.analyzer(path, false).analyze(String(value));
          for (const t of analyzed) tokens.push({ term: t.term, position: t.position + offset });
          offset += (analyzed.length ? analyzed[analyzed.length - 1].position + 1 : 0) + 100;
        }
        for (const t of tokens) addTerm(path, t.term, t.position, tokens.length);
        if (tokens.length) {
          entries.lengths[path] = tokens.length;
          indexed = true;
        }
        if (mapping.keyword) {
          for (const value of values) {
            const s = String(value);
            if (s.length <= KEYWORD_IGNORE_ABOVE && !s.includes(SEP)) addTerm(`${path}.keyword`, s, 0, 1);
          }
          addTerm(EXISTS_FIELD, `${path}.keyword`, 0, 1);
        }
      } else if (mapping.type === 'keyword' || mapping.type === 'boolean') {
        for (const value of values) {
          const s = mapping.type === 'boolean' ? String(value === true || value === 'true') : String(value);
          if (s.length <= KEYWORD_IGNORE_ABOVE && !s.includes(SEP)) {
            addTerm(path, s, 0, 1);
            indexed = true;
          }
        }
      } else if (mapping.type === 'number' || mapping.type === 'date') {
        for (const value of values) {
          const n = toNumber(value, mapping.type);
          if (n !== null) {
            entries.numbers.push({ field: path, value: n });
            indexed = true;
          }
        }
      }
      if (indexed) addTerm(EXISTS_FIELD, path, 0, 1);
    }
    // Remove duplicate number entries (same value twice in an array)
    const seen = new Set<string>();
    entries.numbers = entries.numbers.filter(n => {
      const k = n.field + SEP + n.value;
      return seen.has(k) ? false : (seen.add(k), true);
    });
    return entries;
  }

  private guessMapping(value: unknown): FieldMapping | null {
    if (!this.def.dynamic) return null;
    if (typeof value === 'number') return { type: 'number' };
    if (typeof value === 'boolean') return { type: 'boolean' };
    if (typeof value === 'string') return ISO_DATE.test(value) ? { type: 'date' } : { type: 'text', keyword: true };
    return null;
  }

  private learnMapping(path: string, value: unknown): FieldMapping | null {
    const guessed = this.guessMapping(value);
    if (guessed) this.def.mappings[path] = guessed;
    return guessed;
  }

  /** Mapping for a field path, including "<text field>.keyword" sub-fields */
  private mappingFor(path: string): FieldMapping | undefined {
    const direct = this.def.mappings[path];
    if (direct) return direct;
    if (path.endsWith('.keyword')) {
      const base = this.def.mappings[path.slice(0, -'.keyword'.length)];
      if (base?.type === 'text' && base.keyword) return { type: 'keyword' };
    }
    return undefined;
  }

  private analyzer(path: string, forSearch: boolean): Analyzer {
    const mapping = this.mappingFor(path);
    const spec = (forSearch ? mapping?.searchAnalyzer : undefined) ?? mapping?.analyzer ?? this.def.analyzer;
    const key = JSON.stringify(spec);
    let analyzer = this.analyzers.get(key);
    if (!analyzer) {
      analyzer = new Analyzer(spec);
      this.analyzers.set(key, analyzer);
    }
    return analyzer;
  }

  private table(kind: DataKind): TableSchema {
    const table = this.engine.catalogRef.getTable(this.tableName(kind));
    if (!table) throw new Error(`Search index "${this.name}" is missing its ${kind} table`);
    return table;
  }

  /** @internal */
  tableName(kind: DataKind): string {
    return `${SEARCH_TABLE_PREFIX}${this.def.name}_${kind}`;
  }

  // ---------- Searching ----------

  /**
   * Search with an Elasticsearch-style request, or a plain string (matched against all text
   * fields, supporting "quoted phrases", +required, -excluded and prefix*).
   */
  async search<T = any>(request: SearchRequest | string = {}): Promise<SearchResponse<T>> {
    await this.engine.ready();
    const started = performance.now();
    const req: SearchRequest = typeof request === 'string' ? { query: { simple_query_string: { query: request } } } : request;
    const from = Math.max(0, req.from ?? 0);
    const size = Math.max(0, req.size ?? 10);
    const ctx: EvalContext = newContext();
    const cache = ctx.cache;

    let scores: Scores;
    const knns = asArray(req.knn);
    if (knns.length === 0) {
      scores = await this.evaluate(req.query ?? { match_all: {} }, ctx, true);
    } else {
      // Hybrid search: the text query's matches and each vector search's nearest documents
      const lists: Scores[] = [];
      if (req.query) lists.push(await this.evaluate(req.query, ctx, true));
      for (const knn of knns) lists.push(await this.knnSearch(knn, ctx));
      scores = req.rank?.rrf ? reciprocalRankFusion(lists, req.rank.rrf) : sumScores(lists);
    }
    if (req.min_score !== undefined) {
      for (const [id, score] of scores) if (score < req.min_score) scores.delete(id);
    }
    const matchedIds = [...scores.keys()];

    // Order matches: by score (default) or by the requested sort keys
    const sortSpec = this.parseSort(req.sort);
    let ordered: { id: string; score: number; sort?: unknown[] }[];
    if (!sortSpec) {
      ordered = [...scores].map(([id, score]) => ({ id, score }));
      ordered.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    } else {
      const accessors = await Promise.all(
        sortSpec.map(s => (s.field === '_score' || s.field === '_id' ? null : this.fieldValues(s.geo?.field ?? s.field, matchedIds, cache)))
      );
      ordered = [...scores].map(([id, score]) => ({
        id,
        score,
        sort: sortSpec.map((s, i) => {
          if (s.field === '_score') return score;
          if (s.field === '_id') return id;
          if (s.geo) {
            const distances = (accessors[i]!(id) as GeoPoint[]).map(p => haversine(s.geo!.origin, p) / s.geo!.unit);
            return distances.length ? (s.order === 'desc' ? Math.max(...distances) : Math.min(...distances)) : null;
          }
          return this.sortValue(accessors[i]!(id), s.field, s.order);
        }),
      }));
      ordered.sort((a, b) => {
        for (let i = 0; i < sortSpec.length; i++) {
          const c = compareSortValues(a.sort![i], b.sort![i], sortSpec[i].order);
          if (c !== 0) return c;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    }

    const page = ordered.slice(from, from + size);
    await this.loadSources(page.map(p => p.id), cache);
    const scored = !sortSpec || sortSpec.some(s => s.field === '_score');
    const shown = new Map<string, any>();
    for (const p of page) {
      const stored = cache.sources.get(p.id);
      shown.set(p.id, req._source === false ? stored : await this.withVectors(p.id, stored));
    }

    const hits: SearchHit<T>[] = page.map(p => {
      const source = shown.get(p.id);
      const hit: SearchHit<T> = { _index: this.name, _id: p.id, _score: scored ? round(p.score) : null };
      if (req._source !== false) hit._source = filterSource(source, req._source) as T;
      if (req.highlight) {
        const highlight = this.highlight(source, req.highlight, ctx);
        if (Object.keys(highlight).length) hit.highlight = highlight;
      }
      if (p.sort) hit.sort = p.sort;
      return hit;
    });

    const response: SearchResponse<T> = {
      took: Math.round(performance.now() - started),
      timed_out: false,
      hits: {
        total: { value: scores.size, relation: 'eq' },
        max_score: scored && ordered.length ? round(ordered.reduce((m, o) => Math.max(m, o.score), -Infinity)) : null,
        hits,
      },
    };

    const aggs = req.aggs ?? req.aggregations;
    if (aggs) response.aggregations = await this.aggregate(matchedIds, aggs, cache);
    return response;
  }

  private async loadSources(ids: Iterable<string>, cache: ValueCache): Promise<void> {
    const docs = this.table('docs');
    for (const id of ids) {
      if (cache.sources.has(id)) continue;
      const raw = await docs.btree.get(id);
      cache.sources.set(id, raw ? RecordCodec.decode(raw)[1] : null);
    }
  }

  /**
   * Values of a field for the given documents, for sorting and aggregations. When many
   * documents are involved, keyword/boolean/number/date values are read straight from the
   * index (one scan per field) instead of loading every matching document.
   */
  private async fieldValues(field: string, ids: string[], cache: ValueCache): Promise<(id: string) => unknown[]> {
    const mapping = this.mappingFor(field);
    if (mapping?.type === 'vector') throw new Error(`Vector field "${field}" cannot be sorted or aggregated on`);
    const indexable = mapping !== undefined && mapping.type !== 'text';
    if (indexable && (cache.fromIndex.has(field) || ids.length * 20 > this.stats.docCount)) {
      let values = cache.fromIndex.get(field);
      if (!values) {
        values = new Map<string, unknown[]>();
        const push = (id: string, v: unknown) => {
          const list = values!.get(id);
          if (list) list.push(v);
          else values!.set(id, [v]);
        };
        if (mapping!.type === 'geo_point') {
          for await (const { id, point } of this.geoScan(field, [''])) push(id, point);
        } else if (mapping!.type === 'number' || mapping!.type === 'date') {
          const base = field + SEP;
          for await (const entry of this.table('numbers').btree.scan(base, undefined, { keysOnly: true })) {
            const key = String(entry.key);
            if (!key.startsWith(base)) break;
            const rest = key.slice(base.length);
            push(rest.slice(17), fromSortableNumber(rest.slice(0, 16)));
          }
        } else {
          for (const term of await this.expandTerms(field, '', () => true, Infinity)) {
            const value = mapping!.type === 'boolean' ? term === 'true' : term;
            for await (const id of this.postingIds(field, term)) push(id, value);
          }
        }
        cache.fromIndex.set(field, values);
      }
      const map = values;
      return id => map.get(id) ?? [];
    }
    await this.loadSources(ids, cache);
    return id => this.sourceValues(cache.sources.get(id), field);
  }

  /** Values of a field in a stored document ("x.keyword" reads "x") */
  private sourceValues(source: any, field: string): unknown[] {
    const path = field.endsWith('.keyword') && !this.def.mappings[field] ? field.slice(0, -'.keyword'.length) : field;
    const mapping = this.mappingFor(field);
    if (mapping?.type === 'geo_point') {
      const raw = getPath(source, path);
      try {
        return raw === undefined || raw === null ? [] : parseGeoPoints(raw, field);
      } catch {
        return [];
      }
    }
    const values = flatten({ v: getPath(source, path) }).get('v') ?? [];
    if (mapping?.type === 'boolean') return values.map(v => v === true || v === 'true');
    if (mapping?.type === 'date') return values.map(v => toNumber(v, 'date')).filter(v => v !== null);
    return values;
  }

  /** Number of documents matching a query (all documents without one) */
  async count(query?: Query): Promise<number> {
    await this.engine.ready();
    if (!query) return this.stats.docCount;
    return (await this.evaluate(query, newContext(), false)).size;
  }

  /**
   * Autocomplete: indexed terms starting with a prefix, most common first.
   * On a keyword field (e.g. "title.keyword") this suggests whole values.
   */
  async suggest(field: string, prefix: string, options: { size?: number } = {}): Promise<Suggestion[]> {
    await this.engine.ready();
    const mapping = this.mappingFor(field);
    if (!mapping) return [];
    const normalized = mapping.type === 'text' ? new Analyzer('standard').terms(prefix).join(' ') : prefix;
    if (!normalized) return [];
    const found: Suggestion[] = [];
    const terms = this.table('terms');
    const start = field + SEP + normalized;
    let scanned = 0;
    for await (const entry of terms.btree.scan(start)) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(start)) break;
      found.push({ text: entry.key.slice(field.length + 1), freq: RecordCodec.decode(entry.value)[1] as number });
      if (++scanned >= 5000) break;
    }
    found.sort((a, b) => b.freq - a.freq || (a.text < b.text ? -1 : 1));
    return found.slice(0, options.size ?? 5);
  }

  /** Terms an analyzer produces for a text, e.g. to debug why something does (not) match */
  analyze(text: string, field?: string): string[] {
    return (field ? this.analyzer(field, false) : new Analyzer(this.def.analyzer)).terms(text);
  }

  // ---------- Query evaluation ----------

  private async evaluate(query: Query, ctx: EvalContext, scoring: boolean): Promise<Scores> {
    const keys = Object.keys(query ?? {});
    if (keys.length !== 1) throw new Error(`A query must have exactly one type, got: ${JSON.stringify(query)}`);
    const type = keys[0];
    const body = query[type];

    switch (type) {
      case 'match_all':
        return this.allDocs(body?.boost ?? 1);
      case 'match_none':
        return new Map();
      case 'match':
        return this.matchQuery(...fieldAndOptions(body, 'query'), ctx);
      case 'match_phrase':
        return this.phraseQuery(...fieldAndOptions(body, 'query'), ctx, false);
      case 'match_phrase_prefix':
        return this.phraseQuery(...fieldAndOptions(body, 'query'), ctx, true);
      case 'match_bool_prefix':
        return this.matchQuery(...fieldAndOptions(body, 'query'), ctx, true);
      case 'multi_match':
        return this.multiMatch(body, ctx);
      case 'simple_query_string':
        return this.evaluate(this.parseSimpleQuery(body), ctx, scoring);
      case 'term': {
        const [field, opts] = fieldAndOptions(body, 'value');
        return this.termQuery(field, [opts.value], opts.boost ?? 1, ctx);
      }
      case 'terms': {
        const field = Object.keys(body).find(k => k !== 'boost')!;
        return this.termQuery(field, asArray(body[field]), body.boost ?? 1, ctx);
      }
      case 'range': {
        const field = Object.keys(body)[0];
        return this.rangeQuery(field, body[field]);
      }
      case 'exists':
        return this.termsToScores(EXISTS_FIELD, [body.field], body.boost ?? 1, false);
      case 'knn':
        return this.knnSearch(body, ctx);
      case 'geo_distance':
        return this.geoDistanceQuery(body);
      case 'geo_bounding_box':
        return this.geoBoxQuery(body);
      case 'function_score':
        return this.functionScore(body, ctx, scoring);
      case 'script_score': {
        const inner = await this.evaluate(body.query ?? { match_all: {} }, ctx, scoring);
        const script = scriptOf(body.script);
        const out: Scores = new Map();
        const contexts = await this.scriptContexts([...inner.keys()], ctx);
        for (const [id, score] of inner) {
          const value = Number(script(contexts(id, score)));
          if (!Number.isFinite(value) || value < 0) throw new Error(`script_score must return a non-negative number (got ${value} for "${id}")`);
          if (body.min_score !== undefined && value < body.min_score) continue;
          out.set(id, value * (body.boost ?? 1));
        }
        return out;
      }
      case 'prefix': {
        const [field, opts] = fieldAndOptions(body, 'value');
        const value = this.normalizeLiteral(field, String(opts.value));
        const terms = await this.expandTerms(field, value, () => true, MAX_PREFIX_EXPANSIONS);
        this.note(ctx, field, terms);
        return this.termsToScores(field, terms, opts.boost ?? 1, false);
      }
      case 'wildcard': {
        const [field, opts] = fieldAndOptions(body, 'value');
        const pattern = this.normalizeLiteral(field, String(opts.value));
        const literal = pattern.split(/[*?]/)[0];
        const terms = await this.expandTerms(field, literal, t => wildcardMatch(t, pattern, true), MAX_PREFIX_EXPANSIONS);
        this.note(ctx, field, terms);
        return this.termsToScores(field, terms, opts.boost ?? 1, false);
      }
      case 'fuzzy': {
        const [field, opts] = fieldAndOptions(body, 'value');
        const value = this.normalizeLiteral(field, String(opts.value));
        const terms = await this.fuzzyTerms(field, value, opts.fuzziness);
        this.note(ctx, field, terms);
        return this.termsToScores(field, terms, opts.boost ?? 1, true);
      }
      case 'ids': {
        const out: Scores = new Map();
        const docs = this.table('docs');
        for (const id of asArray(body.values)) {
          if (await docs.btree.get(String(id))) out.set(String(id), body.boost ?? 1);
        }
        return out;
      }
      case 'bool':
        return this.boolQuery(body, ctx, scoring);
      case 'constant_score': {
        const inner = await this.evaluate(body.filter, ctx, false);
        const boost = body.boost ?? 1;
        return new Map([...inner.keys()].map(id => [id, boost]));
      }
      default:
        throw new Error(`Unsupported query type "${type}"`);
    }
  }

  // ---------- Vector search ----------

  /**
   * Exact k-nearest-neighbour search: scan the 8-bit vectors to pick num_candidates, then
   * re-score those with the exact float values and keep the k best
   */
  private async knnSearch(spec: KnnSearch, ctx: EvalContext): Promise<Scores> {
    const mapping = this.mappingFor(spec.field);
    if (mapping?.type !== 'vector') throw new Error(`"${spec.field}" is not a vector field`);
    const query = toVector(spec.query_vector, mapping, spec.field);
    const similarity = mapping.similarity ?? 'cosine';
    const k = Math.max(1, spec.k ?? 10);
    const candidates = Math.max(k, spec.num_candidates ?? Math.max(k * 10, 100));
    let allowed: Set<string> | null = null;
    const filters = asArray(spec.filter);
    if (filters.length) allowed = new Set((await this.evaluate({ bool: { filter: filters } }, ctx, false)).keys());

    const prepared = prepareQuery(query, similarity);
    const top = new TopK<string>(candidates);
    const prefix = spec.field + SEP;
    // A vector's pieces arrive one after another; add up the dot product piece by piece
    let current: { id: string; dot: number; scale: number; norm2: number; skip: boolean } | null = null;
    const finish = () => {
      if (current && !current.skip) top.push(fromDot(current.dot * current.scale, similarity, prepared.norm2, current.norm2), current.id);
    };
    for await (const entry of this.table('vectors').btree.scan(prefix)) {
      const key = String(entry.key);
      if (!key.startsWith(prefix)) break;
      const rest = key.slice(prefix.length);
      const cut = rest.lastIndexOf(SEP);
      const id = rest.slice(0, cut);
      const piece = parseInt(rest.slice(cut + 1), 36);
      if (piece === 0) {
        finish();
        current = { id, dot: 0, scale: 1, norm2: 0, skip: allowed !== null && !allowed.has(id) };
      }
      if (!current || current.skip || current.id !== id) continue;
      const [, bytes, scale, norm2] = RecordCodec.decode(entry.value) as [null, Uint8Array, number | null, number | null];
      if (piece === 0) {
        current.scale = scale!;
        current.norm2 = norm2!;
      }
      current.dot += int8Dot(prepared.values, bytes, piece * VECTOR_PIECE_BYTES);
    }
    finish();

    const exact = new TopK<string>(k);
    for (const { item: id } of top.sorted()) {
      const vec = await this.exactVector(spec.field, id);
      if (vec) exact.push(vectorScore(query, vec, similarity), id);
    }
    const minScore = spec.similarity === undefined ? -Infinity : similarityToScore(spec.similarity, similarity);
    const boost = spec.boost ?? 1;
    const out: Scores = new Map();
    for (const { score, item } of exact.sorted()) if (score >= minScore) out.set(item, score * boost);
    return out;
  }

  // ---------- Geo ----------

  private geoField(body: Record<string, any>, reserved: string[]): string {
    const field = Object.keys(body).find(k => !reserved.includes(k));
    if (!field) throw new Error('Geo query is missing a field');
    if (this.mappingFor(field)?.type !== 'geo_point') throw new Error(`"${field}" is not a geo_point field`);
    return field;
  }

  /** Points indexed under these geohash prefixes */
  private async *geoScan(field: string, prefixes: string[]): AsyncGenerator<{ id: string; point: GeoPoint }> {
    const base = field + SEP;
    for (const cell of prefixes) {
      const start = base + cell;
      for await (const entry of this.table('geo').btree.scan(start, undefined, { keysOnly: true })) {
        const key = String(entry.key);
        if (!key.startsWith(start)) break;
        const rest = key.slice(base.length);
        yield { id: rest.slice(GEOHASH_PRECISION + 1), point: geohashDecode(rest.slice(0, GEOHASH_PRECISION)) };
      }
    }
  }

  private async geoDistanceQuery(body: Record<string, any>): Promise<Scores> {
    const field = this.geoField(body, ['distance', 'distance_type', 'validation_method', 'boost', '_name']);
    const center = parseGeoPoint(body[field], 'geo_distance');
    const radius = parseDistance(body.distance);
    const out: Scores = new Map();
    for await (const { id, point } of this.geoScan(field, cellsForCircle(center, radius) ?? [''])) {
      if (haversine(center, point) <= radius) out.set(id, body.boost ?? 1);
    }
    return out;
  }

  private async geoBoxQuery(body: Record<string, any>): Promise<Scores> {
    const field = this.geoField(body, ['validation_method', 'boost', '_name', 'type']);
    const box = body[field] ?? {};
    let top: number, left: number, bottom: number, right: number;
    if (box.top_left !== undefined) {
      const tl = parseGeoPoint(box.top_left, 'top_left');
      const br = parseGeoPoint(box.bottom_right, 'bottom_right');
      [top, left, bottom, right] = [tl.lat, tl.lon, br.lat, br.lon];
    } else if (box.top_right !== undefined) {
      const tr = parseGeoPoint(box.top_right, 'top_right');
      const bl = parseGeoPoint(box.bottom_left, 'bottom_left');
      [top, left, bottom, right] = [tr.lat, bl.lon, bl.lat, tr.lon];
    } else {
      [top, left, bottom, right] = [box.top, box.left, box.bottom, box.right].map(Number);
    }
    if (![top, left, bottom, right].every(Number.isFinite) || bottom > top) {
      throw new Error('geo_bounding_box needs top_left and bottom_right (or top, left, bottom, right) with top above bottom');
    }
    const inLon = left <= right ? (lon: number) => lon >= left && lon <= right : (lon: number) => lon >= left || lon <= right;
    const out: Scores = new Map();
    for await (const { id, point } of this.geoScan(field, cellsForBox(top, left, bottom, right))) {
      if (point.lat >= bottom && point.lat <= top && inLon(point.lon)) out.set(id, body.boost ?? 1);
    }
    return out;
  }

  // ---------- Custom scoring ----------

  /** Per-document script input, with the documents loaded once */
  private async scriptContexts(ids: string[], ctx: EvalContext): Promise<(id: string, score: number) => Parameters<ScoreScript>[0]> {
    await this.loadSources(ids, ctx.cache);
    const fieldCache = new Map<string, (id: string) => unknown[]>();
    const ready = new Map<string, Promise<(id: string) => unknown[]>>();
    // values() must be synchronous inside a script: load every field the scripts may ask for up front
    for (const [field, mapping] of Object.entries(this.def.mappings)) {
      if (mapping.type === 'number' || mapping.type === 'date' || mapping.type === 'keyword' || mapping.type === 'boolean' || mapping.type === 'geo_point') {
        ready.set(field, this.fieldValues(field, ids, ctx.cache));
      }
    }
    for (const [field, p] of ready) fieldCache.set(field, await p);
    return (id, score) => ({
      _id: id,
      _score: score,
      _source: ctx.cache.sources.get(id),
      values: (field: string) => fieldCache.get(field)?.(id) ?? this.sourceValues(ctx.cache.sources.get(id), field),
    });
  }

  /**
   * function_score: change scores with field values (popularity, recency, distance...),
   * random scores, weights or a script, like Elasticsearch
   */
  private async functionScore(body: Record<string, any>, ctx: EvalContext, scoring: boolean): Promise<Scores> {
    const inner = await this.evaluate(body.query ?? { match_all: {} }, ctx, scoring);
    const ids = [...inner.keys()];
    const shorthand = ['weight', 'field_value_factor', 'gauss', 'exp', 'linear', 'random_score', 'script_score'].some(k => k in body);
    const functions: Record<string, any>[] = body.functions ?? (shorthand ? [body] : []);
    const scoreMode: string = body.score_mode ?? 'multiply';
    const boostMode: string = body.boost_mode ?? 'multiply';

    // Each function as id -> value (undefined = does not apply to that document)
    const evaluators: ((id: string, score: number) => number | undefined)[] = [];
    for (const fn of functions) {
      const filter = fn.filter ? await this.evaluate(fn.filter, ctx, false) : null;
      const weight = fn.weight ?? 1;
      let value: (id: string, score: number) => number | undefined;
      if (fn.field_value_factor) {
        const f = fn.field_value_factor;
        const values = await this.fieldValues(f.field, ids, ctx.cache);
        value = id => {
          const v = values(id).map(x => toNumber(x, 'number')).find(x => x !== null) ?? f.missing;
          if (v === undefined || v === null) return undefined;
          const result = applyModifier(Number(v) * (f.factor ?? 1), f.modifier ?? 'none');
          if (!Number.isFinite(result)) throw new Error(`field_value_factor on "${f.field}" gave ${result} (modifier ${f.modifier})`);
          return result;
        };
      } else if (fn.gauss || fn.exp || fn.linear) {
        const kind = fn.gauss ? 'gauss' : fn.exp ? 'exp' : 'linear';
        value = await this.decayFunction(kind, fn[kind], ids, ctx);
      } else if (fn.random_score) {
        const seed = fn.random_score.seed ?? crypto.randomUUID();
        value = id => randomScore(String(seed), id);
      } else if (fn.script_score) {
        const script = scriptOf(fn.script_score.script);
        const contexts = await this.scriptContexts(ids, ctx);
        value = (id, score) => Number(script(contexts(id, score)));
      } else if (fn.weight !== undefined) {
        value = () => 1;
      } else {
        throw new Error(`Unknown function in function_score: ${JSON.stringify(Object.keys(fn))}`);
      }
      evaluators.push((id, score) => {
        if (filter && !filter.has(id)) return undefined;
        const v = value(id, score);
        return v === undefined ? undefined : v * weight;
      });
    }

    const maxBoost = body.max_boost ?? Infinity;
    const boost = body.boost ?? 1;
    const out: Scores = new Map();
    for (const [id, score] of inner) {
      const applied = evaluators.map(e => e(id, score)).filter((v): v is number => v !== undefined);
      let fnScore = 1;
      if (applied.length) {
        switch (scoreMode) {
          case 'multiply': fnScore = applied.reduce((a, b) => a * b, 1); break;
          case 'sum': fnScore = applied.reduce((a, b) => a + b, 0); break;
          case 'avg': fnScore = applied.reduce((a, b) => a + b, 0) / applied.length; break;
          case 'first': fnScore = applied[0]; break;
          case 'max': fnScore = Math.max(...applied); break;
          case 'min': fnScore = Math.min(...applied); break;
          default: throw new Error(`Unknown score_mode "${scoreMode}"`);
        }
      }
      fnScore = Math.min(fnScore, maxBoost);
      let combined: number;
      switch (boostMode) {
        case 'multiply': combined = score * fnScore; break;
        case 'replace': combined = fnScore; break;
        case 'sum': combined = score + fnScore; break;
        case 'avg': combined = (score + fnScore) / 2; break;
        case 'max': combined = Math.max(score, fnScore); break;
        case 'min': combined = Math.min(score, fnScore); break;
        default: throw new Error(`Unknown boost_mode "${boostMode}"`);
      }
      combined *= boost;
      if (body.min_score !== undefined && combined < body.min_score) continue;
      out.set(id, combined);
    }
    return out;
  }

  /** gauss / exp / linear decay by distance from an origin: numbers, dates or geo points */
  private async decayFunction(kind: 'gauss' | 'exp' | 'linear', spec: Record<string, any>, ids: string[], ctx: EvalContext): Promise<(id: string) => number> {
    const field = Object.keys(spec).find(k => k !== 'multi_value_mode');
    if (!field) throw new Error(`${kind} decay is missing a field`);
    const opts = spec[field];
    const mapping = this.mappingFor(field);
    if (!mapping) return () => 1;
    const mode = spec.multi_value_mode ?? 'min';
    const decay = opts.decay ?? 0.5;
    if (!(decay > 0 && decay < 1)) throw new Error('decay must be between 0 and 1');

    let distance: (v: unknown) => number | null;
    let scale: number;
    let offset: number;
    if (mapping.type === 'geo_point') {
      const origin = parseGeoPoint(opts.origin, `${kind} origin`);
      scale = parseDistance(opts.scale);
      offset = opts.offset === undefined ? 0 : parseDistance(opts.offset);
      distance = v => haversine(origin, v as GeoPoint);
    } else if (mapping.type === 'date') {
      const origin = opts.origin === undefined || opts.origin === 'now' ? Date.now() : toNumber(opts.origin, 'date');
      if (origin === null) throw new Error(`Invalid origin date "${opts.origin}"`);
      scale = parseDuration(opts.scale);
      offset = opts.offset === undefined ? 0 : parseDuration(opts.offset);
      distance = v => (typeof v === 'number' ? Math.abs(v - origin) : null);
    } else if (mapping.type === 'number') {
      const origin = Number(opts.origin);
      scale = Number(opts.scale);
      offset = Number(opts.offset ?? 0);
      if (!Number.isFinite(origin)) throw new Error(`${kind} on "${field}" needs a numeric origin`);
      distance = v => {
        const n = toNumber(v, 'number');
        return n === null ? null : Math.abs(n - origin);
      };
    } else {
      throw new Error(`${kind} decay needs a number, date or geo_point field ("${field}" is ${mapping.type})`);
    }
    if (!(scale > 0)) throw new Error(`${kind} decay needs a positive scale`);

    const curve = (d: number): number => {
      const x = Math.max(0, d - offset);
      if (kind === 'gauss') return Math.exp((Math.log(decay) * x * x) / (scale * scale));
      if (kind === 'exp') return Math.exp((Math.log(decay) * x) / scale);
      const s = scale / (1 - decay);
      return Math.max(0, (s - x) / s);
    };
    const values = await this.fieldValues(field, ids, ctx.cache);
    return id => {
      const ds = values(id).map(distance).filter((d): d is number => d !== null);
      if (!ds.length) return 1;
      const scores = ds.map(curve);
      switch (mode) {
        case 'max': return Math.min(...scores); // the farthest value decides
        case 'avg': return scores.reduce((a, b) => a + b, 0) / scores.length;
        case 'sum': return scores.reduce((a, b) => a + b, 0);
        default: return Math.max(...scores); // 'min': the closest value decides
      }
    };
  }

  private async allDocs(score: number): Promise<Scores> {
    const out: Scores = new Map();
    for await (const entry of this.table('docs').btree.scan(undefined, undefined, { keysOnly: true })) {
      out.set(String(entry.key), score);
    }
    return out;
  }

  private async matchQuery(field: string, opts: Record<string, any>, ctx: EvalContext, lastIsPrefix = false): Promise<Scores> {
    const mapping = this.mappingFor(field);
    if (!mapping) return new Map();
    const boost = opts.boost ?? 1;
    if (mapping.type !== 'text') return this.termQuery(field, [opts.query], boost, ctx);

    const tokens = [...new Set(this.analyzer(field, true).terms(String(opts.query ?? '')))];
    if (tokens.length === 0) return new Map();

    const perTerm: Scores[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const term = tokens[i];
      let variants: string[];
      if (lastIsPrefix && i === tokens.length - 1) {
        variants = await this.expandTerms(field, term, () => true, MAX_EXPANSIONS);
      } else if (opts.fuzziness !== undefined && opts.fuzziness !== 0 && opts.fuzziness !== '0') {
        variants = await this.fuzzyTerms(field, term, opts.fuzziness);
      } else {
        variants = [term];
      }
      this.note(ctx, field, variants);
      perTerm.push(await this.termsToScores(field, variants, boost, true));
    }

    const operator = String(opts.operator ?? 'or').toLowerCase();
    const required = operator === 'and' ? tokens.length : minimumShouldMatch(opts.minimum_should_match, tokens.length, 1);
    return combineCounting(perTerm, required);
  }

  private async phraseQuery(field: string, opts: Record<string, any>, ctx: EvalContext, lastIsPrefix: boolean): Promise<Scores> {
    const mapping = this.mappingFor(field);
    if (!mapping) return new Map();
    if (mapping.type !== 'text') return this.termQuery(field, [opts.query], opts.boost ?? 1, ctx);
    const tokens = this.analyzer(field, true).analyze(String(opts.query ?? ''));
    if (tokens.length === 0) return new Map();
    const slop = opts.slop ?? 0;
    const boost = opts.boost ?? 1;

    // Positions of every candidate term per document
    const perToken: Map<string, { positions: number[]; score: number }>[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const variants = lastIsPrefix && i === tokens.length - 1
        ? await this.expandTerms(field, tokens[i].term, () => true, MAX_EXPANSIONS)
        : [tokens[i].term];
      this.note(ctx, field, variants);
      const docs = new Map<string, { positions: number[]; score: number }>();
      for (const term of variants) {
        const df = await this.docFreq(field, term);
        for await (const p of this.postings(field, term)) {
          const entry = docs.get(p.id) ?? { positions: [], score: 0 };
          entry.positions.push(...p.positions);
          entry.score = Math.max(entry.score, this.bm25(p.tf, p.len, df, field));
          docs.set(p.id, entry);
        }
      }
      perToken.push(docs);
    }

    const out: Scores = new Map();
    const base = tokens[0].position;
    for (const [id, first] of perToken[0]) {
      if (!perToken.every(m => m.has(id))) continue;
      const matched = first.positions.some(start =>
        tokens.every((tok, i) => {
          if (i === 0) return true;
          const expected = start + (tok.position - base);
          return perToken[i].get(id)!.positions.some(pos => Math.abs(pos - expected) <= slop);
        })
      );
      if (matched) out.set(id, perToken.reduce((sum, m) => sum + m.get(id)!.score, 0) * boost);
    }
    return out;
  }

  private async multiMatch(body: Record<string, any>, ctx: EvalContext): Promise<Scores> {
    const fields = (asArray<string>(body.fields).length ? asArray<string>(body.fields) : this.textFields()).flatMap(f => this.expandFieldPattern(f));
    const type = body.type ?? 'best_fields';
    const perField: Scores[] = [];
    for (const { field, boost } of fields) {
      const opts = { ...body, boost: (body.boost ?? 1) * boost };
      if (type === 'phrase') perField.push(await this.phraseQuery(field, opts, ctx, false));
      else if (type === 'phrase_prefix') perField.push(await this.phraseQuery(field, opts, ctx, true));
      else if (type === 'bool_prefix') perField.push(await this.matchQuery(field, opts, ctx, true));
      else perField.push(await this.matchQuery(field, opts, ctx));
    }
    const out: Scores = new Map();
    const tieBreaker = body.tie_breaker ?? 0;
    const all = new Set(perField.flatMap(m => [...m.keys()]));
    for (const id of all) {
      const scores = perField.map(m => m.get(id) ?? 0);
      const best = Math.max(...scores);
      const sum = scores.reduce((a, b) => a + b, 0);
      out.set(id, type === 'most_fields' ? sum : best + tieBreaker * (sum - best));
    }
    return out;
  }

  private async termQuery(field: string, values: unknown[], boost: number, ctx: EvalContext): Promise<Scores> {
    const mapping = this.mappingFor(field);
    if (mapping && (mapping.type === 'number' || mapping.type === 'date')) {
      const out: Scores = new Map();
      for (const value of values) {
        const n = toNumber(value, mapping.type);
        if (n === null) continue;
        for (const id of await this.numberRange(field, n, n, true, true)) out.set(id, boost);
      }
      return out;
    }
    const terms = values.map(v => (mapping?.type === 'boolean' ? String(v === true || v === 'true') : String(v)));
    this.note(ctx, field, terms);
    return this.termsToScores(field, terms, boost, false);
  }

  private async rangeQuery(field: string, opts: Record<string, any>): Promise<Scores> {
    const mapping = this.mappingFor(field);
    const boost = opts.boost ?? 1;
    const out: Scores = new Map();
    if (mapping && (mapping.type === 'number' || mapping.type === 'date')) {
      const conv = (v: unknown) => (v === undefined || v === null ? undefined : toNumber(v, mapping.type) ?? undefined);
      const lower = conv(opts.gte ?? opts.gt);
      const upper = conv(opts.lte ?? opts.lt);
      for (const id of await this.numberRange(field, lower, upper, opts.gt === undefined, opts.lt === undefined)) out.set(id, boost);
      return out;
    }
    // Keyword/text ranges compare terms as strings
    const lower = opts.gte ?? opts.gt;
    const upper = opts.lte ?? opts.lt;
    const terms = await this.expandTerms(field, '', t =>
      (lower === undefined || (opts.gt !== undefined ? t > String(lower) : t >= String(lower))) &&
      (upper === undefined || (opts.lt !== undefined ? t < String(upper) : t <= String(upper))),
      Infinity, lower === undefined ? undefined : String(lower));
    return this.termsToScores(field, terms, boost, false);
  }

  private async boolQuery(body: Record<string, any>, ctx: EvalContext, scoring: boolean): Promise<Scores> {
    const must = asArray<Query>(body.must);
    const filter = asArray<Query>(body.filter);
    const should = asArray<Query>(body.should);
    const mustNot = asArray<Query>(body.must_not);

    let result: Scores | null = null;
    for (const q of must) {
      const m = await this.evaluate(q, ctx, scoring);
      result = result === null ? m : intersect(result, m, true);
    }
    for (const q of filter) {
      const f = await this.evaluate(q, ctx, false);
      result = result === null ? new Map([...f.keys()].map(id => [id, 0])) : intersect(result, f, false);
    }

    const shouldResults: Scores[] = [];
    for (const q of should) shouldResults.push(await this.evaluate(q, ctx, scoring));
    const hasRequired = must.length > 0 || filter.length > 0;
    const msm = minimumShouldMatch(body.minimum_should_match, should.length, hasRequired ? 0 : 1);

    if (result === null) {
      result = should.length ? combineCounting(shouldResults, msm) : await this.allDocs(0);
    } else if (should.length) {
      const next: Scores = new Map();
      for (const [id, score] of result) {
        let matched = 0;
        let extra = 0;
        for (const s of shouldResults) {
          const v = s.get(id);
          if (v !== undefined) {
            matched++;
            extra += v;
          }
        }
        if (matched >= msm) next.set(id, score + extra);
      }
      result = next;
    }

    for (const q of mustNot) {
      const excluded = await this.evaluate(q, newContext(), false);
      for (const id of excluded.keys()) result.delete(id);
    }
    const boost = body.boost ?? 1;
    if (boost !== 1) for (const [id, s] of result) result.set(id, s * boost);
    return result;
  }

  /**
   * simple_query_string: words (OR by default), "phrases", +required, -excluded, prefix*
   */
  private parseSimpleQuery(body: Record<string, any>): Query {
    const fields = asArray<string>(body.fields);
    const operator = String(body.default_operator ?? 'or').toLowerCase();
    const must: Query[] = [];
    const should: Query[] = [];
    const mustNot: Query[] = [];
    const re = /([+-]?)(?:"([^"]*)"|(\S+))/g;
    for (const m of String(body.query ?? '').matchAll(re)) {
      const sign = m[1];
      const phrase = m[2];
      const word = m[3];
      let clause: Query;
      if (phrase !== undefined) {
        clause = { multi_match: { query: phrase, fields, type: 'phrase' } };
      } else if (word.endsWith('*') && word.length > 1) {
        clause = { multi_match: { query: word.slice(0, -1), fields, type: 'bool_prefix' } };
      } else {
        clause = { multi_match: { query: word, fields } };
      }
      if (sign === '+') must.push(clause);
      else if (sign === '-') mustNot.push(clause);
      else (operator === 'and' ? must : should).push(clause);
    }
    if (!must.length && !should.length && !mustNot.length) return { match_none: {} };
    return { bool: { must, should, must_not: mustNot } };
  }

  // ---------- Index access ----------

  private async *postings(field: string, term: string): AsyncGenerator<{ id: string; tf: number; len: number; positions: number[] }> {
    const prefix = field + SEP + term + SEP;
    for await (const entry of this.table('postings').btree.scan(prefix)) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
      const [, tf, len, packed] = RecordCodec.decode(entry.value) as [null, number, number, Uint8Array];
      yield { id: entry.key.slice(prefix.length), tf, len, positions: unpackPositions(packed) };
    }
  }

  /** Ids of documents containing a term, without reading postings values */
  private async *postingIds(field: string, term: string): AsyncGenerator<string> {
    const prefix = field + SEP + term + SEP;
    for await (const entry of this.table('postings').btree.scan(prefix, undefined, { keysOnly: true })) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
      yield entry.key.slice(prefix.length);
    }
  }

  private async docFreq(field: string, term: string): Promise<number> {
    const raw = await this.table('terms').btree.get(field + SEP + term);
    return raw ? (RecordCodec.decode(raw)[1] as number) : 0;
  }

  /** Union of the documents containing any of the terms; BM25-scored or constant */
  private async termsToScores(field: string, terms: string[], boost: number, bm25: boolean): Promise<Scores> {
    const out: Scores = new Map();
    for (const term of terms) {
      if (!bm25) {
        // Filters only need ids: skip reading the postings values altogether
        for await (const id of this.postingIds(field, term)) out.set(id, boost);
        continue;
      }
      const df = await this.docFreq(field, term);
      for await (const p of this.postings(field, term)) {
        const score = this.bm25(p.tf, p.len, df, field) * boost;
        out.set(p.id, Math.max(out.get(p.id) ?? 0, score));
      }
    }
    return out;
  }

  private bm25(tf: number, len: number, df: number, field: string): number {
    const n = Math.max(1, this.stats.docCount);
    const avgLen = (this.stats.fieldLengths[field] ?? len) / n || 1;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    return idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avgLen)));
  }

  /** Terms of a field starting with a prefix that pass a test */
  private async expandTerms(field: string, prefix: string, test: (term: string) => boolean, limit: number, startAt?: string): Promise<string[]> {
    const found: string[] = [];
    const base = field + SEP;
    const scanFrom = base + (startAt !== undefined && startAt > prefix ? startAt : prefix);
    for await (const entry of this.table('terms').btree.scan(scanFrom, undefined, { keysOnly: true })) {
      const key = String(entry.key);
      if (!key.startsWith(base + prefix)) break;
      const term = key.slice(base.length);
      if (test(term)) {
        found.push(term);
        if (found.length >= limit) break;
      }
    }
    return found;
  }

  /** Terms within the allowed number of edits (the first character must match, like Elasticsearch's default prefix_length) */
  private async fuzzyTerms(field: string, term: string, fuzziness: unknown): Promise<string[]> {
    const max = fuzziness === undefined || String(fuzziness).toUpperCase() === 'AUTO' ? autoFuzziness(term) : Math.min(2, Number(fuzziness) || 0);
    if (max === 0 || term.length === 0) return [term];
    const candidates = await this.expandTerms(field, term[0], t => editDistance(term, t, max) <= max, MAX_EXPANSIONS * 20);
    // Closest matches first; keep the exact term if present
    candidates.sort((a, b) => editDistance(term, a, max) - editDistance(term, b, max));
    return candidates.slice(0, MAX_EXPANSIONS);
  }

  private async numberRange(field: string, lower: number | undefined, upper: number | undefined, includeLower: boolean, includeUpper: boolean): Promise<Set<string>> {
    const ids = new Set<string>();
    const base = field + SEP;
    const start = base + (lower === undefined ? '' : sortableNumber(lower));
    const upperKey = upper === undefined ? undefined : sortableNumber(upper);
    for await (const entry of this.table('numbers').btree.scan(start, undefined, { keysOnly: true })) {
      const key = String(entry.key);
      if (!key.startsWith(base)) break;
      const rest = key.slice(base.length);
      const encoded = rest.slice(0, 16);
      if (upperKey !== undefined && (encoded > upperKey || (!includeUpper && encoded === upperKey))) break;
      if (lower !== undefined && !includeLower && encoded === sortableNumber(lower)) continue;
      ids.add(rest.slice(17));
    }
    return ids;
  }

  /** Literal values in prefix/wildcard/fuzzy queries: lowercase them for text fields, like the indexed terms */
  private normalizeLiteral(field: string, value: string): string {
    const mapping = this.mappingFor(field);
    return mapping?.type === 'text' ? value.toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '') : value;
  }

  private note(ctx: EvalContext, field: string, terms: string[]): void {
    const set = ctx.highlight.get(field) ?? new Set<string>();
    for (const t of terms) set.add(t);
    ctx.highlight.set(field, set);
  }

  private textFields(): { field: string; boost: number }[] {
    return Object.entries(this.def.mappings).filter(([, m]) => m.type === 'text').map(([field]) => ({ field, boost: 1 }));
  }

  /** "title^3" and "author.*" patterns */
  private expandFieldPattern(spec: string | { field: string; boost: number }): { field: string; boost: number }[] {
    if (typeof spec !== 'string') return [spec];
    const [name, boostText] = spec.split('^');
    const boost = boostText ? Number(boostText) || 1 : 1;
    if (!name.includes('*')) return [{ field: name, boost }];
    return Object.keys(this.def.mappings).filter(f => wildcardMatch(f, name, false)).map(field => ({ field, boost }));
  }

  // ---------- Sorting, highlighting, aggregations ----------

  private parseSort(sort: SearchRequest['sort']): SortSpec[] | null {
    if (!sort || sort.length === 0) return null;
    const out = asArray(sort).map((s): SortSpec => {
      if (typeof s === 'string') return { field: s, order: s === '_score' ? 'desc' : 'asc' };
      const [field, value] = Object.entries(s)[0];
      const order = (typeof value === 'string' ? value : value.order) === 'desc' ? 'desc' : 'asc';
      if (field === '_geo_distance' && typeof value === 'object') {
        // { _geo_distance: { <field>: origin, order, unit } }
        const geoField = Object.keys(value).find(k => !['order', 'unit', 'mode', 'distance_type', 'ignore_unmapped'].includes(k));
        if (!geoField || this.mappingFor(geoField)?.type !== 'geo_point') throw new Error('_geo_distance sort needs a geo_point field');
        return { field, order, geo: { field: geoField, origin: parseGeoPoint(value[geoField], '_geo_distance'), unit: distanceUnit(value.unit) } };
      }
      return { field, order };
    });
    if (out.length === 1 && out[0].field === '_score' && out[0].order === 'desc') return null;
    return out;
  }

  /** A document's sort key: multi-valued fields sort by their lowest (asc) or highest (desc) value, like Elasticsearch */
  private sortValue(values: unknown[], field: string, order: 'asc' | 'desc'): unknown {
    if (values.length === 0) return null;
    const mapping = this.mappingFor(field);
    const keys = mapping?.type === 'number' ? values.map(v => toNumber(v, 'number')).filter(v => v !== null) : values;
    if (keys.length === 0) return null;
    return keys.reduce((best, v) => (compareSortValues(v, best, order) < 0 ? v : best));
  }

  private highlight(source: any, spec: NonNullable<SearchRequest['highlight']>, ctx: EvalContext): Record<string, string[]> {
    const pre = spec.pre_tags?.[0] ?? '<em>';
    const post = spec.post_tags?.[0] ?? '</em>';
    const fieldSpecs = Array.isArray(spec.fields)
      ? Object.fromEntries(spec.fields.map(f => [f, {}] as [string, { fragment_size?: number; number_of_fragments?: number }]))
      : spec.fields;
    const out: Record<string, string[]> = {};

    for (const [pattern, opts] of Object.entries(fieldSpecs)) {
      for (const { field } of this.expandFieldPattern(pattern)) {
        const mapping = this.mappingFor(field);
        if (mapping?.type !== 'text') continue;
        const wanted = ctx.highlight.get(field);
        if (!wanted || wanted.size === 0) continue;
        const fragmentSize = opts.fragment_size ?? spec.fragment_size ?? 100;
        const maxFragments = opts.number_of_fragments ?? spec.number_of_fragments ?? 3;
        const fragments: string[] = [];
        for (const value of asArray(getPath(source, field) as unknown)) {
          if (value === null || value === undefined) continue;
          const text = String(value);
          const matches = this.analyzer(field, false).analyze(text).filter(t => wanted.has(t.term));
          if (!matches.length) continue;
          fragments.push(...buildFragments(text, matches, pre, post, fragmentSize, maxFragments));
        }
        if (fragments.length) out[field] = maxFragments === 0 ? fragments : fragments.slice(0, maxFragments);
      }
    }
    return out;
  }

  private async aggregate(ids: string[], specs: Record<string, Aggregation>, cache: ValueCache): Promise<Record<string, any>> {
    const out: Record<string, any> = {};
    for (const [name, spec] of Object.entries(specs)) {
      const subAggs = spec.aggs ?? spec.aggregations;
      const type = Object.keys(spec).find(k => k !== 'aggs' && k !== 'aggregations');
      if (!type) throw new Error(`Aggregation "${name}" has no type`);
      const body = spec[type];
      const withSubs = async (bucket: Record<string, any>, members: string[]) =>
        subAggs ? Object.assign(bucket, await this.aggregate(members, subAggs, cache)) : bucket;
      const field: string | undefined = typeof body?.field === 'string' ? body.field : undefined;
      const values = field ? await this.fieldValues(field, ids, cache) : () => [];
      const numberType = field && this.mappingFor(field)?.type === 'date' ? 'date' : 'number';
      const numbers = (id: string) => values(id).map(v => toNumber(v, numberType)).filter((n): n is number => n !== null);

      switch (type) {
        case 'terms': {
          const groups = new Map<string, { key: unknown; docs: string[] }>();
          for (const id of ids) {
            const seen = new Set<string>();
            for (const v of values(id)) {
              const k = typeof v + ':' + String(v);
              if (seen.has(k)) continue;
              seen.add(k);
              const g = groups.get(k) ?? { key: v, docs: [] };
              g.docs.push(id);
              groups.set(k, g);
            }
          }
          const sorted = [...groups.values()].sort((a, b) => b.docs.length - a.docs.length || (String(a.key) < String(b.key) ? -1 : 1));
          const size = body.size ?? 10;
          const buckets = [];
          for (const g of sorted.slice(0, size)) buckets.push(await withSubs({ key: g.key, doc_count: g.docs.length }, g.docs));
          out[name] = {
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: sorted.slice(size).reduce((s, g) => s + g.docs.length, 0),
            buckets,
          };
          break;
        }
        case 'range': {
          const buckets = [];
          for (const r of asArray<Record<string, any>>(body.ranges)) {
            const from = r.from === undefined ? undefined : toNumber(r.from, numberType) ?? undefined;
            const to = r.to === undefined ? undefined : toNumber(r.to, numberType) ?? undefined;
            const members = ids.filter(id => numbers(id).some(v => (from === undefined || v >= from) && (to === undefined || v < to)));
            const key = r.key ?? `${from ?? '*'}-${to ?? '*'}`;
            buckets.push(await withSubs({ key, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}), doc_count: members.length }, members));
          }
          out[name] = { buckets };
          break;
        }
        case 'histogram':
        case 'date_histogram': {
          const isDate = type === 'date_histogram';
          const interval = isDate ? null : Number(body.interval);
          if (!isDate && !(interval! > 0)) throw new Error(`histogram "${name}" needs a positive interval`);
          const bucketOf = (v: number) => (isDate ? dateBucket(v, body.calendar_interval ?? body.fixed_interval ?? body.interval ?? 'day') : Math.floor(v / interval!) * interval!);
          const groups = new Map<number, string[]>();
          for (const id of ids) {
            for (const k of new Set(numbers(id).map(bucketOf))) {
              const list = groups.get(k);
              if (list) list.push(id);
              else groups.set(k, [id]);
            }
          }
          let keys = [...groups.keys()].sort((a, b) => a - b);
          // Fill empty buckets between the first and last, like Elasticsearch (min_doc_count 0)
          if (!isDate && (body.min_doc_count ?? 0) === 0 && keys.length) {
            const filled: number[] = [];
            for (let k = keys[0]; k <= keys[keys.length - 1] + 1e-9; k += interval!) filled.push(round(k));
            keys = filled;
          }
          const buckets = [];
          for (const k of keys) {
            const members = groups.get(k) ?? [];
            if (members.length < (body.min_doc_count ?? 0)) continue;
            const bucket: Record<string, any> = { key: k, doc_count: members.length };
            if (isDate) bucket.key_as_string = new Date(k).toISOString();
            buckets.push(await withSubs(bucket, members));
          }
          out[name] = { buckets };
          break;
        }
        case 'filter': {
          const matches = await this.evaluate(body, newContext(), false);
          const members = ids.filter(id => matches.has(id));
          out[name] = await withSubs({ doc_count: members.length }, members);
          break;
        }
        case 'stats':
        case 'avg':
        case 'min':
        case 'max':
        case 'sum':
        case 'value_count': {
          let count = 0;
          let sum = 0;
          let min = Infinity;
          let max = -Infinity;
          for (const id of ids) {
            for (const v of numbers(id)) {
              count++;
              sum += v;
              if (v < min) min = v;
              if (v > max) max = v;
            }
          }
          const stats = { count, min: count ? min : null, max: count ? max : null, avg: count ? sum / count : null, sum };
          out[name] = type === 'stats' ? stats : type === 'value_count' ? { value: count } : { value: stats[type] };
          break;
        }
        case 'cardinality': {
          const distinct = new Set<string>();
          for (const id of ids) for (const v of values(id)) distinct.add(typeof v + ':' + String(v));
          out[name] = { value: distinct.size };
          break;
        }
        default:
          throw new Error(`Unsupported aggregation type "${type}"`);
      }
    }
    return out;
  }
}

/** Per-search cache of loaded documents and of field values read from the index */
interface ValueCache {
  sources: Map<string, any>;
  fromIndex: Map<string, Map<string, unknown[]>>;
}

/**
 * A full-text search index, modelled on an Elasticsearch index: an inverted index stored
 * in the database's own B+ Trees, BM25 relevance scoring, a JSON query DSL, highlighting
 * and aggregations.
 *
 * Handles are cheap and can be used right after opening the database: every method waits
 * for index definitions to load.
 */
export class SearchIndex {
  /** @internal */
  constructor(private engine: SearchEngine, public readonly name: string) {}

  private core(): Promise<IndexCore> {
    return this.engine.coreFor(this.name);
  }

  /** Number of documents (0 until the database has finished opening; use count() to wait) */
  get docCount(): number {
    return this.engine.peek(this.name)?.docCount ?? 0;
  }

  /** Field mappings, including fields added dynamically */
  get mappings(): Record<string, FieldMapping> {
    return this.engine.peek(this.name)?.mappings ?? {};
  }

  /** The SQL table or collection this index follows, if any */
  get source(): { table: string } | { collection: string } | undefined {
    return this.engine.peek(this.name)?.source;
  }

  /** Add or replace a document; returns its id (generated if not given) */
  async put(id: string | number | undefined, doc: Record<string, any>): Promise<string> {
    return (await this.core()).put(id, doc);
  }

  /** Add a document with a generated id */
  async add(doc: Record<string, any>): Promise<string> {
    return (await this.core()).add(doc);
  }

  /** Index many documents at once: [{ id?, doc }] */
  async bulk(items: { id?: string | number; doc: Record<string, any> }[]): Promise<string[]> {
    return (await this.core()).bulk(items);
  }

  async delete(id: string | number): Promise<boolean> {
    return (await this.core()).delete(id);
  }

  async get<T = any>(id: string | number): Promise<T | null> {
    return (await this.core()).get<T>(id);
  }

  /** Rebuild from the source table/collection (or re-analyze stored documents) */
  async reindex(): Promise<void> {
    return (await this.core()).reindex();
  }

  /**
   * Search with an Elasticsearch-style request, or a plain string (matched against all text
   * fields, supporting "quoted phrases", +required, -excluded and prefix*).
   */
  async search<T = any>(request: SearchRequest | string = {}): Promise<SearchResponse<T>> {
    return (await this.core()).search<T>(request);
  }

  /** Number of documents matching a query (all documents without one) */
  async count(query?: Query): Promise<number> {
    return (await this.core()).count(query);
  }

  /**
   * Autocomplete: indexed terms starting with a prefix, most common first.
   * On a keyword field (e.g. "title.keyword") this suggests whole values.
   */
  async suggest(field: string, prefix: string, options: { size?: number } = {}): Promise<Suggestion[]> {
    return (await this.core()).suggest(field, prefix, options);
  }

  /** Terms a field's analyzer produces for a text, e.g. to debug why something does (not) match */
  async analyze(text: string, field?: string): Promise<string[]> {
    return (await this.core()).analyze(text, field);
  }
}

// ---------- Helpers ----------

interface SortSpec {
  field: string;
  order: 'asc' | 'desc';
  geo?: { field: string; origin: GeoPoint; unit: number };
}

/** Hybrid search: add up each document's scores from every list */
function sumScores(lists: Scores[]): Scores {
  const out: Scores = new Map();
  for (const list of lists) for (const [id, s] of list) out.set(id, (out.get(id) ?? 0) + s);
  return out;
}

/**
 * Reciprocal rank fusion: score = sum of 1 / (rank_constant + rank) over the lists a document
 * appears in. Robust when the lists' scores are on different scales (BM25 vs similarity).
 * @internal Also used by the AI layer's hybrid search (BM25 + vectors).
 */
export function reciprocalRankFusion(lists: Map<string, number>[], opts: { rank_constant?: number; rank_window_size?: number }): Map<string, number> {
  const constant = opts.rank_constant ?? 60;
  const window = opts.rank_window_size ?? 100;
  const out: Scores = new Map();
  for (const list of lists) {
    const ranked = [...list].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, window);
    ranked.forEach(([id], i) => out.set(id, (out.get(id) ?? 0) + 1 / (constant + i + 1)));
  }
  return out;
}

/** A knn `similarity` threshold expressed as a score */
function similarityToScore(value: number, similarity: VectorSimilarity): number {
  if (similarity === 'cosine') return (1 + value) / 2;
  if (similarity === 'dot_product') return value < 0 ? 1 / (1 - value) : 1 + value;
  return 1 / (1 + value * value); // l2_norm: a maximum distance
}

function scriptOf(script: unknown): ScoreScript {
  const fn = typeof script === 'object' && script !== null && 'source' in script ? (script as { source: unknown }).source : script;
  if (typeof fn !== 'function') {
    throw new Error('Scripts must be JavaScript functions passed through the API (script text is not run, for safety)');
  }
  return fn as ScoreScript;
}

function applyModifier(x: number, modifier: string): number {
  switch (modifier) {
    case 'none': return x;
    case 'log': return Math.log10(x);
    case 'log1p': return Math.log10(1 + x);
    case 'log2p': return Math.log10(2 + x);
    case 'ln': return Math.log(x);
    case 'ln1p': return Math.log1p(x);
    case 'ln2p': return Math.log(2 + x);
    case 'square': return x * x;
    case 'sqrt': return Math.sqrt(x);
    case 'reciprocal': return 1 / x;
    default: throw new Error(`Unknown field_value_factor modifier "${modifier}"`);
  }
}

/** Repeatable score in [0, 1) per seed and document */
function randomScore(seed: string, id: string): number {
  return crypto.createHash('sha1').update(seed + SEP + id).digest().readUInt32BE(0) / 2 ** 32;
}

/** "7d", "12h", "30m", "1w" or milliseconds */
function parseDuration(value: unknown): number {
  if (typeof value === 'number') return value;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)\s*$/.exec(String(value));
  if (!m) throw new Error(`Invalid time span "${value}" (use e.g. 30m, 12h, 7d)`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as 'ms'];
}

/** What makes two definitions build the same index */
function definitionKey(def: IndexDefinition): string {
  return JSON.stringify([def.declared ?? def.mappings, def.dynamic, def.analyzer, def.source ?? null, def.fields ?? null, def.transform ?? null]);
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Split `{ field: value }` / `{ field: { query|value, ...options } }` */
function fieldAndOptions(body: Record<string, any>, valueKey: 'query' | 'value'): [string, Record<string, any>] {
  const field = Object.keys(body ?? {})[0];
  if (!field) throw new Error('Query is missing a field');
  const v = body[field];
  const opts = v !== null && typeof v === 'object' && !Array.isArray(v) ? { ...v } : { [valueKey]: v };
  if (valueKey === 'value' && opts.value === undefined && opts.query !== undefined) opts.value = opts.query;
  return [field, opts];
}

/** Elasticsearch minimum_should_match: a count, a negative count, or a percentage */
function minimumShouldMatch(spec: unknown, clauses: number, fallback: number): number {
  if (spec === undefined || spec === null) return Math.min(fallback, clauses);
  const s = String(spec).trim();
  let n: number;
  if (s.endsWith('%')) {
    const pct = Number(s.slice(0, -1));
    n = pct < 0 ? clauses - Math.floor((clauses * -pct) / 100) : Math.floor((clauses * pct) / 100);
  } else {
    const v = Number(s);
    n = v < 0 ? clauses + v : v;
  }
  return Math.max(0, Math.min(clauses, n));
}

/** Documents matching at least `required` of the inputs, with summed scores */
function combineCounting(inputs: Scores[], required: number): Scores {
  const counts = new Map<string, number>();
  const sums: Scores = new Map();
  for (const m of inputs) {
    for (const [id, score] of m) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      sums.set(id, (sums.get(id) ?? 0) + score);
    }
  }
  const out: Scores = new Map();
  for (const [id, n] of counts) if (n >= Math.max(1, required)) out.set(id, sums.get(id)!);
  return out;
}

function intersect(a: Scores, b: Scores, addScores: boolean): Scores {
  const out: Scores = new Map();
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const id of small.keys()) {
    if (large.has(id)) out.set(id, addScores ? a.get(id)! + b.get(id)! : a.get(id)!);
  }
  return out;
}

function compareSortValues(a: unknown, b: unknown, order: 'asc' | 'desc'): number {
  // Missing values sort last in either direction, like Elasticsearch
  const aMissing = a === null || a === undefined;
  const bMissing = b === null || b === undefined;
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
  const c = (a as any) < (b as any) ? -1 : (a as any) > (b as any) ? 1 : 0;
  return order === 'desc' ? -c : c;
}

function filterSource(source: any, spec: SearchRequest['_source']): any {
  if (!Array.isArray(spec) || source === null || typeof source !== 'object') return source;
  const out: Record<string, any> = {};
  for (const path of spec) {
    const value = getPath(source, path);
    if (value === undefined) continue;
    const parts = path.split('.');
    let target = out;
    for (let i = 0; i < parts.length - 1; i++) target = target[parts[i]] ??= {};
    target[parts[parts.length - 1]] = value;
  }
  return out;
}

function buildFragments(
  text: string,
  matches: { start: number; end: number }[],
  pre: string,
  post: string,
  size: number,
  max: number
): string[] {
  const mark = (from: number, to: number) => {
    let out = '';
    let cursor = from;
    for (const m of matches) {
      if (m.start < from || m.end > to) continue;
      out += text.slice(cursor, m.start) + pre + text.slice(m.start, m.end) + post;
      cursor = m.end;
    }
    return out + text.slice(cursor, to);
  };
  if (max === 0 || text.length <= size) return [mark(0, text.length)];

  const fragments: string[] = [];
  let coveredUntil = -1;
  for (const m of matches) {
    if (m.start < coveredUntil) continue;
    // Centre the fragment on the match, then snap to word boundaries
    let start = Math.max(0, m.start - Math.floor((size - (m.end - m.start)) / 2));
    let end = Math.min(text.length, start + size);
    start = Math.max(0, end - size);
    while (start > 0 && start < m.start && !/\s/.test(text[start - 1])) start++;
    while (end < text.length && end > m.end && !/\s/.test(text[end])) end--;
    fragments.push(mark(start, end).trim());
    coveredUntil = end;
    if (fragments.length >= max) break;
  }
  return fragments;
}

function dateBucket(ms: number, interval: string): number {
  const d = new Date(ms);
  const fixed = /^(\d+)(ms|s|m|h|d)$/.exec(interval);
  if (fixed) {
    const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[fixed[2] as 'ms']!;
    const step = Number(fixed[1]) * unit;
    return Math.floor(ms / step) * step;
  }
  switch (interval) {
    case 'minute': case '1m': return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
    case 'hour': case '1h': return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
    case 'day': case '1d': return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    case 'week': case '1w': {
      const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      return day - ((d.getUTCDay() + 6) % 7) * 86_400_000; // weeks start on Monday
    }
    case 'month': case '1M': return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    case 'quarter': case '1q': return Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3, 1);
    case 'year': case '1y': return Date.UTC(d.getUTCFullYear(), 0, 1);
    default: throw new Error(`Unsupported date_histogram interval "${interval}"`);
  }
}

/**
 * Manages search indexes: creation, persistence, and keeping source-backed indexes in sync
 * with their SQL table or collection.
 */
export class SearchEngine {
  private indexes = new Map<string, IndexCore>();
  private initPromise: Promise<void> | null = null;
  private loaded = false;
  private registryQueue: Promise<unknown> = Promise.resolve();
  /** transform functions given by the app, by index name (code cannot be stored in the file) */
  private transforms = new Map<string, NonNullable<CreateSearchIndexOptions['transform']>>();

  constructor(
    private catalog: Catalog,
    private executor: QueryExecutor,
    private dbReady: () => Promise<void>,
    private txm: TransactionManager
  ) {}

  /** @internal */
  get catalogRef(): Catalog {
    return this.catalog;
  }

  /** @internal */
  transact<T>(fn: () => Promise<T>): Promise<T> {
    return this.txm.transact(fn);
  }

  /** @internal */
  currentTx(): Transaction | null {
    return this.txm.current();
  }

  /** @internal */
  transformFor(name: string): CreateSearchIndexOptions['transform'] {
    return this.transforms.get(name);
  }

  /**
   * @internal Load index definitions and start syncing source-backed indexes (called at open).
   * Indexes made by older versions get their new tables, and an index whose document count no
   * longer matches its table (e.g. rows changed by a program that did not keep it in sync)
   * rebuilds itself.
   */
  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.catalog.init();
        for (const [def, stats] of await this.readRegistry()) this.register(def, stats);
        this.loaded = true;
        if (this.indexes.size === 0) return;
        await this.transact(async () => {
          for (const core of this.indexes.values()) {
            await this.ensureTables(core.def.name);
            if (!core.def.source || core.def.transform) continue;
            const source = this.catalog.getTable(this.sourceTableName(core.def));
            const rows = source ? await source.btree.count() : 0;
            if (rows !== core.stats.docCount) {
              console.warn(`Antopus search: index "${core.def.name}" was out of date (${core.stats.docCount} documents, ${rows} rows) and is being rebuilt.`);
              await core.reindex();
            }
          }
        });
      })();
    }
    return this.initPromise;
  }

  private async readRegistry(): Promise<[IndexDefinition, IndexStats][]> {
    const registry = this.catalog.getTable(REGISTRY_TABLE);
    if (!registry) return [];
    const out: [IndexDefinition, IndexStats][] = [];
    for await (const entry of registry.btree.scan()) {
      const [, definition, stats] = RecordCodec.decode(entry.value) as [string, IndexDefinition, IndexStats];
      out.push([definition, stats]);
    }
    return out;
  }

  /** @internal Re-read definitions after a rollback (indexes created, changed or dropped in it) */
  async reload(): Promise<void> {
    if (!this.loaded) return;
    const fresh = new Map((await this.readRegistry()).map(([def, stats]) => [def.name, { def, stats }]));
    for (const [name, core] of [...this.indexes]) {
      if (!fresh.has(name)) {
        core.unsubscribe();
        this.indexes.delete(name);
      }
    }
    for (const [name, { def, stats }] of fresh) {
      const core = this.indexes.get(name);
      if (core) core.restore(def, stats);
      else this.register(def, stats);
    }
  }

  /** @internal */
  async ready(): Promise<void> {
    await this.dbReady();
    await this.init();
  }

  /** Create a search index (fails if it exists; see defineIndex for startup code) */
  async createIndex(name: string, options: CreateSearchIndexOptions = {}): Promise<SearchIndex> {
    await this.ready();
    const def = this.buildDefinition(name, options);
    return this.transact(async () => {
      if (this.indexes.has(name)) throw new Error(`Search index "${name}" already exists`);
      this.setTransform(name, options.transform);
      await this.createTx(def);
      return new SearchIndex(this, name);
    });
  }

  /**
   * Create an index, or bring an existing one in line with these options: safe to call on
   * every start. Nothing happens when the definition is unchanged; when it changed (mappings,
   * analyzer, fields, source or the transform function's code), the index is rebuilt.
   */
  async defineIndex(name: string, options: CreateSearchIndexOptions = {}): Promise<SearchIndex> {
    await this.ready();
    const def = this.buildDefinition(name, options);
    return this.transact(async () => {
      this.setTransform(name, options.transform);
      const core = this.indexes.get(name);
      if (!core) {
        await this.createTx(def);
      } else if (definitionKey(core.def) !== definitionKey(def)) {
        await this.ensureTables(name);
        core.restore(def, { docCount: 0, fieldLengths: {} });
        await this.subscribe(core);
        await core.reindex();
      } else if (core.stats.stale) {
        await core.reindex();
      }
      return new SearchIndex(this, name);
    });
  }

  private setTransform(name: string, transform: CreateSearchIndexOptions['transform']): void {
    if (transform) this.transforms.set(name, transform);
    else this.transforms.delete(name);
  }

  private buildDefinition(name: string, options: CreateSearchIndexOptions): IndexDefinition {
    if (!INDEX_NAME.test(name)) {
      throw new Error(`Invalid index name "${name}": use 1-64 lowercase letters, digits, "_" or "-"`);
    }
    const mappings: Record<string, FieldMapping> = {};
    for (const [path, m] of Object.entries(options.mappings ?? {})) mappings[path] = normalizeMapping(m);
    const analyzer = options.analyzer ?? 'standard';
    new Analyzer(analyzer); // validate early

    let source: IndexDefinition['source'];
    if (options.source && 'table' in options.source) {
      if (!this.catalog.getTable(options.source.table)) throw new Error(`Table "${options.source.table}" does not exist`);
      source = { kind: 'table', name: options.source.table };
    } else if (options.source && 'collection' in options.source) {
      source = { kind: 'collection', name: options.source.collection };
    }
    if (options.transform && !source) throw new Error('transform only applies to an index with a source table or collection');
    const def: IndexDefinition = {
      name,
      mappings,
      declared: JSON.parse(JSON.stringify(mappings)),
      dynamic: options.dynamic ?? true,
      analyzer,
      source,
    };
    if (options.fields) def.fields = [...options.fields];
    if (options.transform) def.transform = crypto.createHash('sha1').update(String(options.transform)).digest('hex');
    return def;
  }

  private async createTx(def: IndexDefinition): Promise<void> {
    if (!this.catalog.getTable(REGISTRY_TABLE)) {
      await this.catalog.createTable(REGISTRY_TABLE, REGISTRY_COLUMNS.map(c => ({ ...c })));
    }
    for (const kind of DATA_KINDS) {
      const table = `${SEARCH_TABLE_PREFIX}${def.name}_${kind}`;
      if (this.catalog.getTable(table)) await this.catalog.dropTable(table);
    }
    await this.ensureTables(def.name);
    const stats: IndexStats = { docCount: 0, fieldLengths: {} };
    await this.saveRegistry(def, stats);
    const core = this.register(def, stats);
    if (def.source) await core.reindex();
  }

  /** Create any data table an index is missing (indexes made by older versions lack newer ones) */
  private async ensureTables(name: string): Promise<void> {
    for (const [kind, columns] of Object.entries(DATA_TABLES)) {
      const table = `${SEARCH_TABLE_PREFIX}${name}_${kind}`;
      if (!this.catalog.getTable(table)) await this.catalog.createTable(table, columns.map(c => ({ ...c })));
    }
  }

  /**
   * Handle for an index. Usable right away (even before the database has finished opening);
   * its methods fail if the index does not exist.
   */
  index(name: string): SearchIndex {
    return new SearchIndex(this, name);
  }

  /** Handle for an index, or null if it does not exist */
  async getIndex(name: string): Promise<SearchIndex | null> {
    await this.ready();
    return this.indexes.has(name) ? new SearchIndex(this, name) : null;
  }

  /** @internal */
  async coreFor(name: string): Promise<IndexCore> {
    await this.ready();
    const core = this.indexes.get(name);
    if (!core) throw new Error(`Search index "${name}" does not exist`);
    return core;
  }

  /** @internal Loaded index, if any (no waiting) */
  peek(name: string): IndexCore | undefined {
    return this.indexes.get(name);
  }

  async listIndexes(): Promise<{ name: string; docCount: number; source?: { table: string } | { collection: string }; mappings: Record<string, FieldMapping>; stale?: boolean }[]> {
    await this.ready();
    return [...this.indexes.values()].map(i => ({
      name: i.name,
      docCount: i.docCount,
      source: i.source,
      mappings: i.mappings,
      ...(i.stats.stale ? { stale: true } : {}),
    }));
  }

  async dropIndex(name: string): Promise<boolean> {
    await this.ready();
    return this.transact(async () => {
      const index = this.indexes.get(name);
      if (!index) return false;
      index.unsubscribe();
      this.indexes.delete(name);
      this.transforms.delete(name);
      for (const kind of DATA_KINDS) await this.catalog.dropTable(index.tableName(kind));
      await this.serializeRegistry(async () => {
        await this.catalog.getTable(REGISTRY_TABLE)?.btree.delete(name);
      });
      return true;
    });
  }

  /** @internal */
  async saveRegistry(def: IndexDefinition, stats: IndexStats): Promise<void> {
    await this.serializeRegistry(async () => {
      const registry = this.catalog.getTable(REGISTRY_TABLE)!;
      await registry.btree.insert(def.name, RecordCodec.encode([def.name, def as unknown as Value, stats as unknown as Value]), true);
    });
  }

  /** @internal Feed every row of an index's source to fn */
  async forEachSourceRow(def: IndexDefinition, fn: (row: Record<string, any>) => Promise<void>): Promise<void> {
    const table = this.catalog.getTable(this.sourceTableName(def));
    if (!table) return; // e.g. a collection with no documents yet
    // Read the table directly: the index must contain every row, whatever row-level security says
    for await (const entry of table.btree.scan()) {
      await fn(this.executor.deserializeRow(table, entry.value));
    }
  }

  private register(def: IndexDefinition, stats: IndexStats): IndexCore {
    const core = new IndexCore(this, def, stats);
    this.indexes.set(def.name, core);
    void this.subscribe(core);
    return core;
  }

  /**
   * Follow the source table. Runs inside the writing statement's transaction: if the index
   * cannot be updated, the statement fails and nothing is saved.
   */
  private async subscribe(core: IndexCore): Promise<void> {
    core.unsubscribe();
    core.unsubscribe = () => {};
    if (!core.def.source) return;
    core.unsubscribe = this.executor.addRowListener(this.sourceTableName(core.def), async (oldRow, newRow) => {
      if (this.indexes.get(core.def.name) !== core) return;
      await core.applySourceChange(oldRow, newRow);
    });
  }

  private sourceTableName(def: IndexDefinition): string {
    return def.source!.kind === 'collection' ? `_doc_${def.source!.name}` : def.source!.name;
  }

  private serializeRegistry<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.registryQueue.then(fn);
    this.registryQueue = run.catch(() => {});
    return run;
  }
}
