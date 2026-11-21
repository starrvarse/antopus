// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import type { Catalog, TableSchema } from '../engine/catalog.js';
import type { QueryExecutor } from '../engine/executor.js';
import type { ColumnDef, WhereClause, BinaryOp, ASTStatement } from '../parser/sql.js';
import type { BlobStorage, BlobFile } from '../blob/storage.js';
import type { SearchEngine, SearchRequest, FieldMapping } from '../search/engine.js';
import { SYSTEM_CONTEXT } from '../rls/rls.js';
import { DUMMY_PASSWORD_HASH, FieldKeys, blindIndex, decryptValue, encryptValue, hashPassword, verifyPassword } from '../crypto/fields.js';
import {
  Field, Relation, FieldConfig, FileRef, OnDelete, RelationKind, SchemaDef,
  AggregateArgs, AggregateResult, CreateData, FindManyArgs, FindUniqueArgs, GroupByArgs, GroupByResult,
  Include, Payload, Select, UpdateData, Where, WhereUnique,
} from './schema.js';

/** What went wrong, for callers that want to react to specific failures */
export type OrmErrorCode = 'NOT_FOUND' | 'UNIQUE' | 'VALIDATION' | 'FOREIGN_KEY' | 'RESTRICT' | 'SCHEMA';

export class OrmError extends Error {
  constructor(public readonly code: OrmErrorCode, message: string) {
    super(message);
    this.name = 'OrmError';
  }
}

/** @internal What the ORM needs from the database */
export interface OrmHost {
  catalog: Catalog;
  executor: QueryExecutor;
  storage: BlobStorage;
  search: SearchEngine;
  ready: () => Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  hasSelectPolicy(table: string): boolean;
  /** Keys for encrypted fields (found or made on first use) */
  fieldKeys(): Promise<FieldKeys>;
  /** The AI layer, for fields marked embed (loaded on demand) */
  ai?(): Promise<{ defineOrmIndex(spec: { table: string; field: string; pk: string; pkNumeric: boolean }): Promise<void> }>;
}

type RawRow = Record<string, any>;
type Ctx = unknown;

/** @internal */
export interface FieldMeta extends FieldConfig {
  name: string;
  /** Encrypted fields with lookup: the column that holds the keyed fingerprint of the value */
  bidx?: string;
}

export type HistoryAction = 'add' | 'set' | 'remove' | 'restore';

/** Suffix of the column holding the fingerprint (blind index) of an encrypted field */
const BLIND_INDEX_SUFFIX = '__bidx';

/** @internal */
export interface RelationMeta {
  name: string;
  kind: RelationKind;
  target: string;
  optional: boolean;
  onDelete: OnDelete;
  /** belongsTo: foreign key column on this model; hasMany/hasOne: on the target */
  fk?: string;
  /** manyToMany: link table and which of its columns holds this side and the other side */
  join?: { table: string; self: 'a' | 'b'; other: 'a' | 'b' };
}

/** @internal */
export interface ModelMeta {
  name: string;
  table: string;
  pk: string;
  pkKind: 'id' | 'uuid';
  fields: Map<string, FieldMeta>;
  relations: Map<string, RelationMeta>;
  /** Foreign key columns (belongsTo) by column name */
  fks: Map<string, RelationMeta>;
  /** belongsTo relations of other models that point at this one */
  incoming: { model: string; rel: RelationMeta }[];
  /** Columns that must be unique (fields and hasOne foreign keys) */
  uniqueColumns: Set<string>;
  searchIndex: string | null;
  /** Whether any field is stored encrypted (the field keys are then needed) */
  hasEncrypted: boolean;
  /** Soft delete: the date column set by a removal; such records are hidden from reads */
  softDelete: string | null;
  /** Every change is appended to the history table */
  history: boolean;
  /** Expiry column: records whose date has passed are hidden from reads */
  ttl: string | null;
}

/** @internal Per-model options beyond the fields (the simple API's $softDelete, $history, $ttl) */
export interface ModelOptions {
  softDelete?: boolean;
  history?: boolean;
  ttl?: string;
}

/** Column a soft delete sets */
export const SOFT_DELETE_COLUMN = 'deletedAt';
/** Table every change of a model with history is appended to */
export const HISTORY_TABLE = '_antopus_history';

/**
 * @internal Put on a where object (top level) to also see records reads normally hide:
 * 'deleted' shows soft-deleted ones (withDeleted), 'all' also expired ones (integrity work).
 */
export const SHOW_HIDDEN: unique symbol = Symbol('antopus.showHidden');

const MODEL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const FILTER_KEYS = new Set(['equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'mode', 'has']);

/** Values a column must hold for a row to match (from an IN list or a relation filter) */
interface Hint {
  column: string;
  values: unknown[];
}

interface Pushdown {
  clauses: WhereClause[];
  params: unknown[];
  inLookup?: Hint;
  /** The clauses say everything the filter says */
  exact: boolean;
}

interface ReadPlan {
  /** The whole filter, plus what reads hide (soft-deleted, expired) */
  test: (row: RawRow) => boolean;
  hidden: boolean;
  pd: Pushdown;
  /** An equality on the primary key or an index narrows the rows */
  lookup: boolean;
  /** The shortest list of values an indexed column must hold, if any */
  best: Hint | null;
}

const SQL_TYPES: Record<string, string> = {
  id: 'INTEGER', uuid: 'TEXT', string: 'TEXT', text: 'TEXT', enum: 'TEXT', int: 'INTEGER', float: 'REAL',
  boolean: 'BOOLEAN', date: 'INTEGER', json: 'JSON', file: 'JSON', bytes: 'BLOB', password: 'TEXT',
};

// ---------- Schema analysis ----------

function analyze(schema: SchemaDef, options: Record<string, ModelOptions> = {}): Map<string, ModelMeta> {
  const models = new Map<string, ModelMeta>();
  for (const [name, def] of Object.entries(schema)) {
    if (!MODEL_NAME.test(name)) throw new OrmError('SCHEMA', `Invalid model name "${name}" (letters, digits and _; starting with a letter)`);
    const opts = Object.prototype.hasOwnProperty.call(options, name) ? options[name] : {};
    const meta: ModelMeta = {
      name, table: name, pk: '', pkKind: 'id', fields: new Map(), relations: new Map(), fks: new Map(),
      incoming: [], uniqueColumns: new Set(), searchIndex: null, hasEncrypted: false,
      softDelete: opts.softDelete ? SOFT_DELETE_COLUMN : null, history: opts.history === true, ttl: opts.ttl ?? null,
    };
    for (const [key, value] of Object.entries(def)) {
      if (!FIELD_NAME.test(key)) throw new OrmError('SCHEMA', `Invalid field name "${name}.${key}"`);
      if (value instanceof Field) {
        const f: FieldMeta = { ...value.config, name: key };
        if (f.kind === 'id' || f.kind === 'uuid') {
          if (meta.pk) throw new OrmError('SCHEMA', `Model ${name} has two primary keys (${meta.pk}, ${key})`);
          meta.pk = key;
          meta.pkKind = f.kind;
        }
        if (f.kind === 'password' && (f.unique || f.index || f.search || f.hasDefault || f.encrypted)) {
          throw new OrmError('SCHEMA', `${name}.${key} is a password: it cannot be unique, indexed, searchable, encrypted or have a default (only its hash is stored)`);
        }
        if (f.encrypted && f.embed) {
          throw new OrmError('SCHEMA', `${name}.${key} is encrypted and cannot be embedded: an embedding is a readable summary of the text, so it would leak what the encryption hides`);
        }
        if (f.encrypted) {
          // Ciphertext is different for every write: an index or a search index over it would
          // be useless, and one over the plain value would defeat the encryption
          if (f.search) throw new OrmError('SCHEMA', `${name}.${key} is encrypted and cannot be searchable: remove .search() or .encrypted()`);
          if (f.index) throw new OrmError('SCHEMA', `${name}.${key} is encrypted and cannot be indexed: use .encrypted({ lookup: true }) for exact-match lookups`);
          if (f.unique && !f.encrypted.lookup) throw new OrmError('SCHEMA', `${name}.${key} is encrypted: .unique() needs .encrypted({ lookup: true })`);
          if (f.encrypted.lookup) f.bidx = `${key}${BLIND_INDEX_SUFFIX}`;
          meta.hasEncrypted = true;
        }
        if (f.unique) meta.uniqueColumns.add(key);
        meta.fields.set(key, f);
      } else if (value instanceof Relation) {
        const c = value.config;
        meta.relations.set(key, {
          name: key,
          kind: c.kind,
          target: c.target,
          optional: c.optional,
          onDelete: c.onDelete ?? (c.optional ? 'setNull' : 'restrict'),
          fk: c.kind === 'belongsTo' ? `${key}Id` : undefined,
          ...(c.by ? { by: c.by } : {}),
        } as RelationMeta);
      } else {
        throw new OrmError('SCHEMA', `${name}.${key} is not a field or relation (use t.string(), t.belongsTo(...), ...)`);
      }
    }
    if (!meta.pk) throw new OrmError('SCHEMA', `Model ${name} needs a primary key: add id: t.id() or id: t.uuid()`);
    for (const column of [meta.softDelete, meta.ttl]) {
      if (column === null) continue;
      const f = meta.fields.get(column);
      if (!f || f.kind !== 'date') throw new OrmError('SCHEMA', `Model ${name} needs a date field "${column}" for ${column === meta.ttl ? '$ttl' : '$softDelete'}`);
      if (column === meta.softDelete && !f.optional) throw new OrmError('SCHEMA', `${name}.${column} must be optional ('date?'): it is empty until the record is removed`);
    }
    for (const f of meta.fields.values()) {
      if (f.bidx && (meta.fields.has(f.bidx) || meta.relations.has(f.bidx))) {
        throw new OrmError('SCHEMA', `${name}.${f.name} with lookup needs the column ${f.bidx}, which is already a field`);
      }
    }
    for (const rel of meta.relations.values()) {
      if (rel.fk && meta.fields.has(rel.fk)) throw new OrmError('SCHEMA', `${name}.${rel.name} adds the column ${rel.fk}, which is already a field`);
      if (rel.fk) meta.fks.set(rel.fk, rel);
    }
    models.set(name, meta);
  }

  for (const meta of models.values()) {
    for (const rel of meta.relations.values()) {
      const target = models.get(rel.target);
      if (!target) throw new OrmError('SCHEMA', `${meta.name}.${rel.name} points to unknown model "${rel.target}"`);
      const by = (rel as RelationMeta & { by?: string }).by;
      if (rel.kind === 'belongsTo') {
        target.incoming.push({ model: meta.name, rel });
      } else if (rel.kind === 'hasMany' || rel.kind === 'hasOne') {
        const candidates = [...target.relations.values()].filter(r => r.kind === 'belongsTo' && r.target === meta.name && (!by || r.name === by));
        if (candidates.length !== 1) {
          throw new OrmError('SCHEMA', candidates.length === 0
            ? `${meta.name}.${rel.name} needs a matching belongsTo on ${target.name}, e.g. ${lower(meta.name)}: t.belongsTo('${meta.name}')`
            : `${meta.name}.${rel.name}: ${target.name} has several belongsTo('${meta.name}'); pick one with { by: '${candidates[0].name}' }`);
        }
        rel.fk = candidates[0].fk;
        if (rel.kind === 'hasOne') target.uniqueColumns.add(rel.fk!);
      } else {
        const candidates = [...target.relations.values()].filter(r => r.kind === 'manyToMany' && r.target === meta.name && r !== rel && (!by || r.name === by));
        if (candidates.length > 1) throw new OrmError('SCHEMA', `${meta.name}.${rel.name}: pick the matching relation on ${target.name} with { by: ... }`);
        const self = `${meta.name}_${rel.name}`;
        if (candidates.length === 1) {
          const other = `${target.name}_${candidates[0].name}`;
          const [first, second] = [self, other].sort();
          rel.join = { table: `_link_${first}__${second}`, self: first === self ? 'a' : 'b', other: first === self ? 'b' : 'a' };
        } else {
          rel.join = { table: `_link_${self}`, self: 'a', other: 'b' };
        }
      }
    }
  }

  for (const meta of models.values()) {
    const searchable = [...meta.fields.values()].filter(f => f.search);
    if (searchable.length) meta.searchIndex = `orm_${meta.name.toLowerCase()}`;
  }
  return models;
}

function lower(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

// ---------- Values ----------

function isPlainObject(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A value as it is stored (dates as milliseconds), after the field's checks */
function toStorage(model: string, f: FieldMeta, value: unknown): unknown {
  const stored = convertValue(model, f, value);
  if (f.validate && stored !== null && stored !== undefined) validateValue(model, f, stored);
  return stored;
}

/** Longest value the email and url checks look at (longer ones fail without being scanned) */
const MAX_CHECKED_LENGTH = 2048;
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** The checks of a field (min, max, email, url, regex) */
function validateValue(model: string, f: FieldMeta, value: unknown): void {
  const v = f.validate!;
  const secret = f.encrypted || f.kind === 'password';
  const fail = (expected: string): never => {
    throw new OrmError('VALIDATION', `Invalid value for ${model}.${f.name}: expected ${expected}, got ${secret ? 'something else' : JSON.stringify(value)}`);
  };
  if (typeof value === 'string') {
    const length = value.length;
    if (v.min !== undefined && length < v.min) fail(`at least ${v.min} characters`);
    if (v.max !== undefined && length > v.max) fail(`at most ${v.max} characters`);
    if (v.email && (length > 254 || !EMAIL.test(value))) fail('an email address');
    if (v.url) {
      let ok = false;
      if (length <= MAX_CHECKED_LENGTH) {
        try {
          const url = new URL(value);
          ok = url.protocol === 'http:' || url.protocol === 'https:';
        } catch {}
      }
      if (!ok) fail('an http or https URL');
    }
    if (v.regex) {
      v.regex.lastIndex = 0;
      if (!v.regex.test(value)) fail(`text matching ${v.regex}`);
    }
  } else if (typeof value === 'number') {
    if (v.min !== undefined && value < v.min) fail(`at least ${v.min}`);
    if (v.max !== undefined && value > v.max) fail(`at most ${v.max}`);
  }
}

function convertValue(model: string, f: FieldMeta, value: unknown): unknown {
  const where = `${model}.${f.name}`;
  if (value === null || value === undefined) {
    if (!f.optional) throw new OrmError('VALIDATION', `${where} cannot be null`);
    return null;
  }
  const fail = (expected: string): never => {
    // A secret never goes into an error message, not even a wrong one
    const got = f.encrypted || f.kind === 'password' ? `a value of type ${typeof value}` : JSON.stringify(value);
    throw new OrmError('VALIDATION', `Invalid value for ${where}: expected ${expected}, got ${got}`);
  };
  switch (f.kind) {
    case 'string':
    case 'text':
    case 'uuid':
      return typeof value === 'string' ? value : fail('a string');
    case 'enum':
      return typeof value === 'string' && f.values!.includes(value) ? value : fail(`one of ${f.values!.map(v => JSON.stringify(v)).join(', ')}`);
    case 'id':
    case 'int':
      return Number.isSafeInteger(value) ? value : fail('an integer');
    case 'float':
      return typeof value === 'number' && Number.isFinite(value) ? value : fail('a number');
    case 'boolean':
      return typeof value === 'boolean' ? value : fail('true or false');
    case 'date': {
      const ms = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
      return Number.isFinite(ms) ? ms : fail('a date');
    }
    case 'bytes':
      return value instanceof Uint8Array ? new Uint8Array(value) : fail('a Uint8Array');
    case 'json':
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        return fail('JSON-serializable data');
      }
    case 'file':
      return value;
    case 'password':
      return typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : fail('a non-empty string of at most 1024 characters');
  }
}

/** A stored value as the app sees it */
function fromStorage(f: FieldMeta | undefined, raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  if (f?.kind === 'date' && typeof raw === 'number') return new Date(raw);
  return raw;
}

/** A filter value in storage terms (dates as milliseconds); arrays element-wise */
function comparable(f: FieldMeta | undefined, value: unknown): unknown {
  if (Array.isArray(value)) return value.map(v => comparable(f, v));
  if (f?.kind === 'date' && value !== null && value !== undefined) {
    const ms = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : value;
    if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new OrmError('VALIDATION', `Invalid date in filter on ${f.name}: ${JSON.stringify(value)}`);
    return ms;
  }
  return value;
}

function compareRaw(a: unknown, b: unknown): number {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an || bn) return an === bn ? 0 : an ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return (a as any) < (b as any) ? -1 : (a as any) > (b as any) ? 1 : 0;
}

function translateDbError(err: unknown, meta: ModelMeta, table: TableSchema | undefined): never {
  const message = err instanceof Error ? err.message : String(err);
  const unique = /Unique constraint violation: duplicate (?:value "(.*)" on index "([^"]*)"|key "(.*)")/.exec(message);
  if (unique) {
    const column = unique[2] ? [...(table?.indexes.values() ?? [])].find(i => i.name === unique[2])?.column ?? unique[2] : meta.pk;
    const encrypted = [...meta.fields.values()].find(f => f.bidx === column);
    // Soft-deleted records keep their values, unique ones included
    const hint = meta.softDelete ? '; a removed record may hold it: restore it, or remove it for good with { hard: true }' : '';
    if (encrypted) throw new OrmError('UNIQUE', `Unique constraint failed on ${meta.name}.${encrypted.name} (the value is taken${hint})`);
    throw new OrmError('UNIQUE', `Unique constraint failed on ${meta.name}.${column} (value ${JSON.stringify(unique[1] ?? unique[3])} is taken${hint})`);
  }
  throw err;
}

// ---------- The engine shared by all clients ----------

/** @internal */
export class OrmEngine {
  readonly models: Map<string, ModelMeta>;
  readonly ready: Promise<void>;

  constructor(private host: OrmHost, schema: SchemaDef, options: Record<string, ModelOptions> = {}) {
    this.models = analyze(schema, options);
    this.ready = (async () => {
      await host.ready();
      await host.transaction(() => this.sync());
    })();
    // Failures surface on the first query; do not crash the process meanwhile
    this.ready.catch(() => {});
  }

  model(name: string): ModelMeta {
    return this.models.get(name)!;
  }

  // ---------- Automatic migration ----------

  private columnsOf(meta: ModelMeta): ColumnDef[] {
    const columns: ColumnDef[] = [];
    for (const f of meta.fields.values()) {
      columns.push({
        name: f.name,
        type: SQL_TYPES[f.kind],
        ...(f.kind === 'id' || f.kind === 'uuid' ? { isPrimaryKey: true } : {}),
        ...(f.kind === 'id' ? { isAutoIncrement: true } : {}),
        // An encrypted value is stored as text whatever the field's type
        ...(f.encrypted ? { type: 'TEXT' } : {}),
        ...(!f.optional && f.kind !== 'file' && f.kind !== 'id' && f.kind !== 'uuid' ? { isNotNull: true } : {}),
        // Uniqueness of an encrypted field is enforced on its fingerprint column
        ...(meta.uniqueColumns.has(f.name) && !f.encrypted ? { isUnique: true } : {}),
      });
      if (f.bidx) columns.push({ name: f.bidx, type: 'TEXT', ...(meta.uniqueColumns.has(f.name) ? { isUnique: true } : {}) });
    }
    for (const rel of meta.fks.values()) {
      const target = this.model(rel.target);
      columns.push({
        name: rel.fk!,
        type: target.pkKind === 'id' ? 'INTEGER' : 'TEXT',
        ...(!rel.optional ? { isNotNull: true } : {}),
        ...(meta.uniqueColumns.has(rel.fk!) ? { isUnique: true } : {}),
      });
    }
    return columns;
  }

  /**
   * Bring the database in line with the schema: create tables, add new columns (filling in
   * defaults), add indexes, link tables, storage buckets and search indexes. Nothing is ever
   * dropped, so removing a field from the schema keeps its data.
   */
  private async sync(): Promise<void> {
    const { catalog, executor } = this.host;
    for (const meta of this.models.values()) {
      const columns = this.columnsOf(meta);
      let table = catalog.getTable(meta.table);
      if (!table) {
        table = await catalog.createTable(meta.table, columns.map(c => ({ ...c })));
      } else {
        const existing = table.columns.find(c => c.isPrimaryKey);
        if (existing && existing.name !== meta.pk) {
          throw new OrmError('SCHEMA', `Table ${meta.table} already exists with primary key "${existing.name}", but the model uses "${meta.pk}"`);
        }
        const missing = columns.filter(c => !table!.columns.some(e => e.name === c.name));
        if (missing.length) await this.addColumns(meta, table, missing);
      }
      // Indexes for unique fields, .index() fields and foreign keys
      const wanted: { column: string; unique: boolean }[] = [];
      for (const f of meta.fields.values()) {
        if (f.name === meta.pk) continue;
        if (f.encrypted) {
          if (f.bidx) wanted.push({ column: f.bidx, unique: meta.uniqueColumns.has(f.name) });
        } else if (meta.uniqueColumns.has(f.name)) wanted.push({ column: f.name, unique: true });
        else if (f.index) wanted.push({ column: f.name, unique: false });
      }
      for (const rel of meta.fks.values()) wanted.push({ column: rel.fk!, unique: meta.uniqueColumns.has(rel.fk!) });
      for (const w of wanted) {
        if (table.indexes.has(w.column)) continue;
        await executor.execute({ type: 'CREATE_INDEX', indexName: `idx_${meta.table}_${w.column}`, tableName: meta.table, column: w.column, isUnique: w.unique, ifNotExists: true } as ASTStatement);
      }
    }

    // Link tables of many-to-many relations
    const linkTables = new Map<string, { a: string; b: string }>();
    for (const meta of this.models.values()) {
      for (const rel of meta.relations.values()) {
        if (!rel.join) continue;
        const types = { [rel.join.self]: meta.pkKind, [rel.join.other]: this.model(rel.target).pkKind } as Record<'a' | 'b', 'id' | 'uuid'>;
        linkTables.set(rel.join.table, { a: types.a === 'id' ? 'INTEGER' : 'TEXT', b: types.b === 'id' ? 'INTEGER' : 'TEXT' });
      }
    }
    for (const [name, types] of linkTables) {
      if (catalog.getTable(name)) continue;
      await catalog.createTable(name, [
        { name: 'id', type: 'TEXT', isPrimaryKey: true },
        { name: 'a', type: types.a, isNotNull: true },
        { name: 'b', type: types.b, isNotNull: true },
      ]);
      for (const column of ['a', 'b']) {
        await executor.execute({ type: 'CREATE_INDEX', indexName: `idx_${name}_${column}`, tableName: name, column, isUnique: false, ifNotExists: true } as ASTStatement);
      }
    }

    // The history of models with $history
    if ([...this.models.values()].some(m => m.history) && !catalog.getTable(HISTORY_TABLE)) {
      await catalog.createTable(HISTORY_TABLE, [
        { name: 'id', type: 'INTEGER', isPrimaryKey: true, isAutoIncrement: true },
        { name: 'model', type: 'TEXT', isNotNull: true },
        { name: 'ref', type: 'TEXT', isNotNull: true },
        { name: 'action', type: 'TEXT', isNotNull: true },
        { name: 'data', type: 'JSON' },
        { name: 'changed', type: 'JSON' },
        { name: 'at', type: 'INTEGER', isNotNull: true },
      ]);
      await executor.execute({ type: 'CREATE_INDEX', indexName: `idx_${HISTORY_TABLE}_ref`, tableName: HISTORY_TABLE, column: 'ref', isUnique: false, ifNotExists: true } as ASTStatement);
    }

    // Buckets for file fields
    const buckets = new Set([...this.models.values()].flatMap(m => [...m.fields.values()].filter(f => f.kind === 'file').map(f => f.bucket!)));
    if (buckets.size) {
      const existing = new Set((await this.host.storage.listBuckets()).map(b => b.name));
      for (const bucket of buckets) if (!existing.has(bucket)) await this.host.storage.createBucket(bucket);
    }

    // Search indexes that follow the tables
    for (const meta of this.models.values()) {
      if (!meta.searchIndex) continue;
      const mappings: Record<string, FieldMapping> = {};
      for (const f of meta.fields.values()) {
        if (!f.search) continue;
        mappings[f.name] = f.search.type === 'keyword' ? { type: 'keyword' } : { type: 'text', keyword: true, ...(f.search.analyzer ? { analyzer: f.search.analyzer } : {}) };
      }
      await this.host.search.defineIndex(meta.searchIndex, { source: { table: meta.table }, fields: Object.keys(mappings), mappings, dynamic: false });
    }

    // Vector indexes of fields marked embed (the AI layer keeps them in step with the rows)
    const embedded = [...this.models.values()].flatMap(meta => [...meta.fields.values()].filter(f => f.embed).map(f => ({ meta, f })));
    if (embedded.length) {
      if (!this.host.ai) throw new OrmError('SCHEMA', `${embedded[0].meta.name}.${embedded[0].f.name} is marked embed, but this database has no AI layer`);
      const ai = await this.host.ai();
      for (const { meta, f } of embedded) await ai.defineOrmIndex({ table: meta.table, field: f.name, pk: meta.pk, pkNumeric: meta.pkKind === 'id' });
    }
  }

  private async addColumns(meta: ModelMeta, table: TableSchema, missing: ColumnDef[]): Promise<void> {
    table.columns.push(...missing.map(c => ({ ...c, isNotNull: false, isUnique: false })));
    await this.host.catalog.saveTableState(table);
    // Existing rows get the default of each new field that has one
    const fills = missing.map(c => meta.fields.get(c.name)).filter((f): f is FieldMeta => !!f && f.hasDefault && f.kind !== 'id' && f.kind !== 'uuid');
    // An encrypted field that only now gets lookup: existing values need their fingerprint
    const lookups = [...meta.fields.values()].filter(f => f.bidx && missing.some(c => c.name === f.bidx) && !missing.some(c => c.name === f.name));
    if ((!fills.length && !lookups.length) || (await table.btree.count()) === 0) return;
    const rows: RawRow[] = [];
    for await (const entry of table.btree.scan()) rows.push(this.host.executor.deserializeRow(table, entry.value));
    for (const row of rows) {
      const set: Record<string, unknown> = {};
      for (const f of fills) await this.seal(meta, f, this.defaultValue(meta, f), set);
      for (const f of lookups) await this.seal(meta, f, await this.unseal(meta, f, row[f.name]), set);
      await this.updateRow(meta, row[meta.pk], set, SYSTEM_CONTEXT);
    }
  }

  // ---------- Encrypted fields and passwords ----------

  /**
   * Put a value (already validated, in storage form) into a row that is about to be written:
   * encrypted fields as ciphertext plus their fingerprint, passwords as a hash, the rest as is.
   */
  private async seal(meta: ModelMeta, f: FieldMeta, value: unknown, out: RawRow): Promise<void> {
    if (f.kind === 'password') {
      out[f.name] = value === null || value === undefined ? null : await hashPassword(value as string);
      return;
    }
    if (!f.encrypted) {
      out[f.name] = value;
      return;
    }
    if (value === null || value === undefined) {
      out[f.name] = null;
      if (f.bidx) out[f.bidx] = null;
      return;
    }
    const keys = await this.host.fieldKeys();
    const text = f.kind === 'json' ? JSON.stringify(value) : (value as string);
    out[f.name] = encryptValue(keys, text, { table: meta.table, column: f.name });
    if (f.bidx) out[f.bidx] = blindIndex(keys, text, { table: meta.table, column: f.name });
  }

  /** The plain value (in storage form) of an encrypted field read from a row */
  private async unseal(meta: ModelMeta, f: FieldMeta, stored: unknown): Promise<unknown> {
    if (stored === null || stored === undefined) return null;
    const text = decryptValue(await this.host.fieldKeys(), stored as string, { table: meta.table, column: f.name });
    return f.kind === 'json' ? JSON.parse(text) : text;
  }

  /** Field keys if this model needs them (so the synchronous parts of a query can use them) */
  private async keysFor(meta: ModelMeta): Promise<FieldKeys | null> {
    return meta.hasEncrypted ? this.host.fieldKeys() : null;
  }

  /**
   * What a filter on an encrypted field looks for: the fingerprint of the value, or null for
   * "is empty". Everything but an exact match is refused: the database cannot compare, sort or
   * search what it cannot read.
   */
  private encryptedMatch(meta: ModelMeta, f: FieldMeta, cond: unknown, keys: FieldKeys): string | null {
    const where = `${meta.name}.${f.name}`;
    let value = cond;
    if (isPlainObject(cond) && Object.keys(cond).length > 0 && Object.keys(cond).every(k => FILTER_KEYS.has(k))) {
      if (Object.keys(cond).some(k => k !== 'equals')) {
        throw new OrmError('VALIDATION', `${where} is encrypted: it can only be filtered by exact match ({ ${f.name}: value } or { equals: value }), not with ${Object.keys(cond).filter(k => k !== 'equals').join(', ')}`);
      }
      value = cond.equals;
    }
    if (value === null) return null;
    if (!f.bidx) throw new OrmError('VALIDATION', `${where} is encrypted without lookup, so it cannot be filtered on. Declare it with .encrypted({ lookup: true }) to allow exact-match filters`);
    const stored = toStorage(meta.name, f, value);
    return blindIndex(keys, f.kind === 'json' ? JSON.stringify(stored) : (stored as string), { table: meta.table, column: f.name });
  }

  /** A where object with the values of secret fields left out, for error messages */
  describe(meta: ModelMeta, where: unknown): string {
    const redact = (m: ModelMeta, w: unknown): unknown => {
      if (Array.isArray(w)) return w.map(x => redact(m, x));
      if (!isPlainObject(w)) return w;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(w)) {
        const f = m.fields.get(k);
        const rel = m.relations.get(k);
        if (f?.encrypted || f?.kind === 'password') out[k] = '[hidden]';
        else if (rel && this.models.has(rel.target)) out[k] = redact(this.model(rel.target), v);
        else if (k === 'AND' || k === 'OR' || k === 'NOT' || k === 'is' || k === 'isNot' || k === 'some' || k === 'every' || k === 'none') out[k] = redact(m, v);
        else out[k] = v;
      }
      return out;
    };
    return JSON.stringify(redact(meta, where));
  }

  /** The name of a model's password field (the only one, unless `field` names one) */
  passwordField(meta: ModelMeta, field?: string): FieldMeta {
    const all = [...meta.fields.values()].filter(f => f.kind === 'password');
    if (field !== undefined) {
      const f = all.find(x => x.name === field);
      if (!f) throw new OrmError('VALIDATION', `${meta.name}.${field} is not a password field`);
      return f;
    }
    if (all.length === 1) return all[0];
    throw new OrmError('VALIDATION', all.length === 0 ? `${meta.name} has no password field (declare one with t.password())` : `${meta.name} has several password fields; name the one to check`);
  }

  defaultValue(meta: ModelMeta, f: FieldMeta): unknown {
    if (f.kind === 'uuid') return crypto.randomUUID();
    const d = f.default;
    if (d === 'now' && f.kind === 'date') return Date.now();
    const value = typeof d === 'function' ? (d as () => unknown)() : d;
    return toStorage(meta.name, f, typeof value === 'object' && value !== null && !(value instanceof Date) ? structuredClone(value) : value);
  }

  // ---------- Low-level reads and writes (through the executor: RLS, indexes, search sync) ----------

  async select(meta: ModelMeta | string, where: WhereClause[], params: unknown[], ctx: Ctx, opts: { orderBy?: { column: string; direction: 'ASC' | 'DESC' }; limit?: number; offset?: number } = {}): Promise<RawRow[]> {
    const table = typeof meta === 'string' ? meta : meta.table;
    const result = await this.host.executor.execute({ type: 'SELECT', columns: ['*'], tableName: table, where, ...opts } as ASTStatement, params, ctx);
    return result.rows;
  }

  async insertRow(meta: ModelMeta, row: RawRow, ctx: Ctx): Promise<unknown> {
    const columns = Object.keys(row);
    try {
      const result = await this.host.executor.execute({ type: 'INSERT', tableName: meta.table, columns, values: [columns.map(() => '?')] } as ASTStatement, columns.map(c => row[c]), ctx);
      return meta.pkKind === 'id' ? row[meta.pk] ?? result.insertId : row[meta.pk];
    } catch (err) {
      translateDbError(err, meta, this.host.catalog.getTable(meta.table));
    }
  }

  async updateRow(meta: ModelMeta, pk: unknown, set: Record<string, unknown>, ctx: Ctx): Promise<void> {
    const columns = Object.keys(set);
    if (!columns.length) return;
    try {
      await this.host.executor.execute(
        { type: 'UPDATE', tableName: meta.table, set: Object.fromEntries(columns.map(c => [c, '?'])), where: [{ column: meta.pk, operator: '=', value: '?' }] } as ASTStatement,
        [...columns.map(c => set[c]), pk],
        ctx
      );
    } catch (err) {
      translateDbError(err, meta, this.host.catalog.getTable(meta.table));
    }
  }

  async deleteRow(table: string, pkColumn: string, pk: unknown, ctx: Ctx): Promise<void> {
    await this.host.executor.execute({ type: 'DELETE', tableName: table, where: [{ column: pkColumn, operator: '=', value: '?' }] } as ASTStatement, [pk], ctx);
  }

  /** One record by primary key, whatever row-level security says (integrity checks) */
  async rawByPk(meta: ModelMeta, pk: unknown): Promise<RawRow | null> {
    if (pk === null || pk === undefined) return null;
    return (await this.select(meta, [{ column: meta.pk, operator: '=', value: '?' }], [pk], SYSTEM_CONTEXT))[0] ?? null;
  }

  // ---------- Filtering ----------

  /**
   * Turn a where object into a row test. Relation filters are resolved first (one query per
   * relation filter), so testing rows afterwards needs no I/O.
   */
  async compileWhere(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx): Promise<(row: RawRow) => boolean> {
    return this.compileFilter(meta, where, ctx, null);
  }

  /**
   * compileWhere that also notes, in `hints`, values a column must hold for a row to match,
   * learnt while resolving relation filters that every match must pass (top level and AND, not
   * OR/NOT): a belongsTo filter leaves the foreign keys it matched, a list filter (some) the
   * primary keys of the records that have such related records. Reads use them to look rows up
   * through the foreign-key index or the primary key instead of reading the whole table.
   */
  private async compileFilter(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx, hints: Hint[] | null): Promise<(row: RawRow) => boolean> {
    if (!where) return () => true;
    if (!isPlainObject(where)) throw new OrmError('VALIDATION', `where must be an object`);
    const keys = await this.keysFor(meta);
    const tests: ((row: RawRow) => boolean)[] = [];
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === 'AND') {
        const parts = await Promise.all((Array.isArray(cond) ? cond : [cond]).map(w => this.compileFilter(meta, w, ctx, hints)));
        tests.push(row => parts.every(p => p(row)));
      } else if (key === 'OR') {
        const parts = await Promise.all((cond as any[]).map(w => this.compileFilter(meta, w, ctx, null)));
        tests.push(row => parts.some(p => p(row)));
      } else if (key === 'NOT') {
        const parts = await Promise.all((Array.isArray(cond) ? cond : [cond]).map(w => this.compileFilter(meta, w, ctx, null)));
        tests.push(row => !parts.some(p => p(row)));
      } else if (meta.relations.has(key)) {
        tests.push(await this.relationTest(meta, meta.relations.get(key)!, cond, ctx, hints));
      } else if (meta.fields.get(key)?.kind === 'password') {
        throw new OrmError('VALIDATION', `${meta.name}.${key} is a password and cannot be used in a filter; check it with verifyPassword()`);
      } else if (meta.fields.get(key)?.encrypted) {
        const f = meta.fields.get(key)!;
        const match = this.encryptedMatch(meta, f, cond, keys!);
        tests.push(match === null ? row => row[f.name] === null || row[f.name] === undefined : row => row[f.bidx!] === match);
      } else if (meta.fields.has(key) || meta.fks.has(key)) {
        tests.push(this.scalarTest(meta.fields.get(key), key, cond));
      } else {
        throw new OrmError('VALIDATION', `Unknown field "${key}" in where for ${meta.name}`);
      }
    }
    if (tests.length === 0) return () => true;
    if (tests.length === 1) return tests[0];
    return row => tests.every(t => t(row));
  }

  private scalarTest(f: FieldMeta | undefined, column: string, cond: unknown): (row: RawRow) => boolean {
    const isFilter = isPlainObject(cond) && Object.keys(cond).length > 0 && Object.keys(cond).every(k => FILTER_KEYS.has(k)) && f?.kind !== 'json'
      || (isPlainObject(cond) && f?.kind === 'json' && Object.keys(cond).some(k => FILTER_KEYS.has(k)) && Object.keys(cond).every(k => FILTER_KEYS.has(k)));
    if (!isFilter) {
      const expected = comparable(f, cond);
      return row => (expected === null ? row[column] === null || row[column] === undefined : deepEqual(row[column], expected));
    }
    const c = cond as Record<string, any>;
    const insensitive = c.mode === 'insensitive';
    const norm = (v: unknown) => (insensitive && typeof v === 'string' ? v.toLowerCase() : v);
    const tests: ((v: any) => boolean)[] = [];
    if ('equals' in c) {
      const e = comparable(f, c.equals);
      tests.push(v => (e === null ? v === null || v === undefined : insensitive ? norm(v) === norm(e) : deepEqual(v, e)));
    }
    if ('not' in c) {
      const inner = this.scalarTest(f, column, isPlainObject(c.not) && f?.kind !== 'json' ? { ...c.not, ...(insensitive ? { mode: 'insensitive' } : {}) } : c.not);
      tests.push(v => !inner({ [column]: v }));
    }
    // A list of plain values is a set: one lookup per row instead of a walk through the list
    const member = (values: unknown): ((v: unknown) => boolean) => {
      const list = (comparable(f, values) as unknown[]).map(norm);
      if (list.every(x => typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && !Number.isNaN(x)))) {
        const set = new Set(list);
        return v => set.has(norm(v));
      }
      return v => list.some(x => deepEqual(norm(v), x));
    };
    if (c.in !== undefined) tests.push(member(c.in));
    if (c.notIn !== undefined) {
      const has = member(c.notIn);
      tests.push(v => !has(v));
    }
    for (const op of ['lt', 'lte', 'gt', 'gte'] as const) {
      if (c[op] === undefined) continue;
      const bound = norm(comparable(f, c[op]));
      tests.push(v => {
        if (v === null || v === undefined) return false;
        const cmp = compareRaw(norm(v), bound);
        return op === 'lt' ? cmp < 0 : op === 'lte' ? cmp <= 0 : op === 'gt' ? cmp > 0 : cmp >= 0;
      });
    }
    for (const op of ['contains', 'startsWith', 'endsWith'] as const) {
      if (c[op] === undefined) continue;
      const needle = norm(String(c[op])) as string;
      tests.push(v => {
        if (typeof v !== 'string') return false;
        const s = norm(v) as string;
        return op === 'contains' ? s.includes(needle) : op === 'startsWith' ? s.startsWith(needle) : s.endsWith(needle);
      });
    }
    if (c.has !== undefined) tests.push(v => Array.isArray(v) && v.some(x => deepEqual(x, c.has)));
    return row => tests.every(t => t(row[column]));
  }


  private async relationTest(meta: ModelMeta, rel: RelationMeta, cond: any, ctx: Ctx, hints: Hint[] | null): Promise<(row: RawRow) => boolean> {
    const target = this.model(rel.target);
    // Matching records of the target, by primary key (key() form -> the key itself)
    const pkMap = async (where: any) => new Map((await this.queryRows(target, where, ctx)).map(r => [key(r[target.pk]), r[target.pk]] as const));

    if (rel.kind === 'belongsTo') {
      const { is, isNot } = toOneFilter(cond);
      const tests: ((row: RawRow) => boolean)[] = [];
      if (is !== undefined) {
        if (is === null) tests.push(row => row[rel.fk!] === null || row[rel.fk!] === undefined);
        else {
          const ids = await pkMap(is);
          hints?.push({ column: rel.fk!, values: [...ids.values()] });
          tests.push(row => ids.has(key(row[rel.fk!])));
        }
      }
      if (isNot !== undefined) {
        if (isNot === null) tests.push(row => row[rel.fk!] !== null && row[rel.fk!] !== undefined);
        else {
          const ids = await pkMap(isNot);
          tests.push(row => !ids.has(key(row[rel.fk!])));
        }
      }
      return row => tests.every(t => t(row));
    }

    // Parents (by primary key) that have at least one related record matching `where`
    const parentsWith = async (where: any): Promise<Map<string, unknown>> => {
      if (rel.join) {
        const ids = (await this.queryRows(target, where, ctx)).map(r => r[target.pk]);
        const links = await this.linksFor(rel, 'other', ids);
        return new Map(links.map(l => [key(l[rel.join!.self]), l[rel.join!.self]] as const));
      }
      const rows = await this.queryRows(target, where, ctx);
      return new Map(rows.filter(r => r[rel.fk!] !== null && r[rel.fk!] !== undefined).map(r => [key(r[rel.fk!]), r[rel.fk!]] as const));
    };

    if (rel.kind === 'hasOne') {
      const { is, isNot } = toOneFilter(cond);
      const tests: ((row: RawRow) => boolean)[] = [];
      if (is !== undefined) {
        const set = await parentsWith(is ?? {});
        if (is !== null) hints?.push({ column: meta.pk, values: [...set.values()] });
        tests.push(is === null ? row => !set.has(key(row[meta.pk])) : row => set.has(key(row[meta.pk])));
      }
      if (isNot !== undefined) {
        const set = await parentsWith(isNot ?? {});
        tests.push(isNot === null ? row => set.has(key(row[meta.pk])) : row => !set.has(key(row[meta.pk])));
      }
      return row => tests.every(t => t(row));
    }

    if (!isPlainObject(cond)) throw new OrmError('VALIDATION', `Filter on ${meta.name}.${rel.name} needs some, every or none`);
    const tests: ((row: RawRow) => boolean)[] = [];
    if (cond.some !== undefined) {
      const set = await parentsWith(cond.some);
      hints?.push({ column: meta.pk, values: [...set.values()] });
      tests.push(row => set.has(key(row[meta.pk])));
    }
    if (cond.none !== undefined) {
      const set = await parentsWith(cond.none);
      tests.push(row => !set.has(key(row[meta.pk])));
    }
    if (cond.every !== undefined) {
      const violators = await parentsWith({ NOT: cond.every });
      tests.push(row => !violators.has(key(row[meta.pk])));
    }
    return row => tests.every(t => t(row));
  }

  /**
   * Conditions the executor can use to narrow its scan (primary key / index lookups and
   * ranges). Rows are still tested against the full filter afterwards.
   */
  private pushdown(meta: ModelMeta, where: Record<string, any> | undefined, keys: FieldKeys | null): Pushdown {
    const clauses: WhereClause[] = [];
    const params: unknown[] = [];
    let inLookup: Hint | undefined;
    let exact = true;
    const table = this.host.catalog.getTable(meta.table);
    const visit = (w: Record<string, any> | undefined) => {
      if (!w) return;
      for (const [k, cond] of Object.entries(w)) {
        if (cond === undefined) continue;
        if (k === 'AND') {
          for (const sub of Array.isArray(cond) ? cond : [cond]) visit(sub);
          continue;
        }
        const f = meta.fields.get(k);
        const isColumn = !!f || meta.fks.has(k);
        if (f?.encrypted && f.bidx && keys && f.kind !== 'password') {
          // Exact match through the fingerprint index. Anything else was refused (or is
          // tested) by compileWhere; a filter that would throw there is simply not used here
          let match: string | null = null;
          try {
            match = this.encryptedMatch(meta, f, cond, keys);
          } catch {}
          if (match !== null) {
            clauses.push({ column: f.bidx, operator: '=', value: '?' });
            params.push(match);
          } else exact = false;
          continue;
        }
        if (!isColumn || f?.kind === 'json' || f?.kind === 'bytes' || f?.kind === 'file' || f?.kind === 'password' || f?.encrypted) {
          exact = false;
          continue;
        }
        const primitive = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v instanceof Date;
        const add = (op: BinaryOp, v: unknown) => {
          clauses.push({ column: k, operator: op, value: '?' });
          params.push(comparable(f, v));
        };
        if (primitive(cond)) {
          add('=', cond);
          continue;
        }
        if (!isPlainObject(cond) || cond.mode === 'insensitive') {
          exact = false;
          continue;
        }
        let used = false;
        for (const [op, sym] of [['equals', '='], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']] as const) {
          if (primitive(cond[op])) {
            add(sym, cond[op]);
            used = true;
          }
        }
        const indexed = k === meta.pk || table?.indexes.has(k);
        if (Array.isArray(cond.in) && indexed && (!inLookup || cond.in.length < inLookup.values.length) && cond.in.every(primitive)) {
          inLookup = { column: k, values: comparable(f, cond.in) as unknown[] };
          used = true;
        }
        if (!used || Object.keys(cond).some(op => !['equals', 'lt', 'lte', 'gt', 'gte', 'in'].includes(op))) exact = false;
      }
    };
    visit(where);
    if (where && Object.keys(where).some(k => k === 'OR' || k === 'NOT' || meta.relations.has(k))) exact = false;
    return { clauses, params, inLookup, exact: exact && !inLookup };
  }

  /**
   * What reads of a model normally leave out: soft-deleted records and records whose expiry
   * date has passed. SHOW_HIDDEN on the where object shows them ('deleted': soft-deleted ones;
   * 'all': both, for integrity work that must see every record).
   */
  private hiding(meta: ModelMeta, where: Record<string, any> | undefined): { deleted: boolean; expired: boolean } {
    const show = where?.[SHOW_HIDDEN as any];
    return {
      deleted: meta.softDelete !== null && show !== 'deleted' && show !== 'all',
      expired: meta.ttl !== null && show !== 'all',
    };
  }

  private hiddenTest(meta: ModelMeta, where: Record<string, any> | undefined): ((row: RawRow) => boolean) | null {
    const { deleted, expired } = this.hiding(meta, where);
    const removed = meta.softDelete!;
    const expiry = meta.ttl!;
    const now = Date.now();
    const notRemoved = (row: RawRow) => row[removed] === null || row[removed] === undefined;
    // Expired: the date is now or earlier
    const notExpired = (row: RawRow) => row[expiry] === null || row[expiry] === undefined || row[expiry] > now;
    if (deleted && expired) return row => notRemoved(row) && notExpired(row);
    if (deleted) return notRemoved;
    if (expired) return notExpired;
    return null;
  }

  /** How a read will find its rows (see readRows) */
  private async plan(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx): Promise<ReadPlan> {
    const hints: Hint[] = [];
    const base = await this.compileFilter(meta, where, ctx, hints);
    const hide = this.hiddenTest(meta, where);
    const test = hide ? (row: RawRow) => hide(row) && base(row) : base;
    const pd = this.pushdown(meta, where, await this.keysFor(meta));
    const table = this.host.catalog.getTable(meta.table);
    const indexed = (column: string) => column === meta.pk || !!table?.indexes.has(column);
    // An equality on the key or an index finds few rows; the executor does that lookup itself
    const lookup = pd.clauses.some(c => c.operator === '=' && indexed(c.column));
    let best: Hint | null = null;
    for (const h of pd.inLookup ? [...hints, pd.inLookup] : hints) {
      if (indexed(h.column) && (!best || h.values.length < best.values.length)) best = h;
    }
    return { test, hidden: hide !== null, pd, lookup, best };
  }

  /**
   * The rows a plan matches. With `page` (rows in primary-key order, skip, take) the result may
   * already be that page (`paged`); otherwise it holds every match, unsorted.
   */
  private async readRows(meta: ModelMeta, plan: ReadPlan, ctx: Ctx, page?: { take?: number; skip: number; direction: 'ASC' | 'DESC'; unordered?: boolean }): Promise<{ rows: RawRow[]; paged: boolean }> {
    const { test, pd } = plan;
    if (!plan.lookup && plan.best) {
      // IN lists and relation filters: the listed keys, looked up in one pass
      const rows = await this.host.executor.rowsByValues(meta.table, plan.best.column, plan.best.values, ctx);
      if (rows) return { rows: rows.filter(test), paged: false };
    }
    if (page) {
      if (pd.exact && !plan.hidden) {
        // Fully handled by the executor: it can stop early
        const rows = await this.select(meta, pd.clauses, pd.params, ctx, {
          // Any order will do: the executor stops at the first rows it finds, even through an index
          ...(page.unordered ? {} : { orderBy: { column: meta.pk, direction: page.direction } }),
          ...(page.take !== undefined ? { limit: page.take } : {}),
          ...(page.skip ? { offset: page.skip } : {}),
        });
        return { rows: rows.filter(test), paged: true };
      }
      if (!plan.lookup && !pd.clauses.some(c => c.column === meta.pk)) {
        // Walk the table in key order, testing each row, and stop once the page is full
        const limit = page.take === undefined ? undefined : page.skip + page.take;
        const rows = await this.host.executor.scanRows(meta.table, test, { limit, direction: page.direction }, ctx);
        return { rows: rows.slice(page.skip), paged: true };
      }
    }
    return { rows: (await this.select(meta, pd.clauses, pd.params, ctx)).filter(test), paged: false };
  }

  /** Records matching a filter (row-level security applied with ctx), unsorted */
  async queryRows(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx): Promise<RawRow[]> {
    return (await this.readRows(meta, await this.plan(meta, where, ctx), ctx)).rows;
  }

  /** findMany semantics: filter, order, cursor, skip, take, distinct */
  async findRows(meta: ModelMeta, args: Record<string, any>, ctx: Ctx): Promise<RawRow[]> {
    const orderBy = normalizeOrderBy(args.orderBy);
    for (const o of orderBy) {
      if (!meta.fields.has(o.field) && !meta.fks.has(o.field)) throw new OrmError('VALIDATION', `Cannot order ${meta.name} by "${o.field}"`);
      this.refuseSecret(meta, o.field, 'ordered by');
    }
    for (const field of (args.distinct as string[] | undefined) ?? []) this.refuseSecret(meta, field, 'used in distinct');
    for (const field of Object.keys(isPlainObject(args.cursor) ? args.cursor : {})) this.refuseSecret(meta, field, 'used as a cursor');
    const take: number | undefined = args.take;
    const skip: number = args.skip ?? 0;
    const plan = await this.plan(meta, args.where, ctx);
    const plain = !args.cursor && !args.distinct && (take === undefined || take >= 0);
    if (plain && (orderBy.length === 0 || (orderBy.length === 1 && orderBy[0].field === meta.pk))) {
      // Primary-key order: the executor (or a scan in key order) can stop after `take` records
      const read = await this.readRows(meta, plan, ctx, { take, skip, direction: orderBy[0]?.dir === 'desc' ? 'DESC' : 'ASC' });
      if (read.paged) return read.rows;
      return paginate(meta, read.rows, { ...args, orderBy }, false);
    }
    if (plain && take !== undefined && orderBy.length === 1 && !plan.lookup && !plan.best) {
      // One indexed field: walk its index in order and stop after skip + take records (plus any
      // tying with the last, so ties are broken by primary key as usual)
      const o = orderBy[0];
      const rows = await this.host.executor.rowsInIndexOrder(meta.table, o.field, o.dir === 'desc' ? 'DESC' : 'ASC', skip + take, plan.test, ctx);
      if (rows) return paginate(meta, rows, { orderBy, skip, take }, false);
    }
    return paginate(meta, (await this.readRows(meta, plan, ctx)).rows, { ...args, orderBy }, false);
  }

  /**
   * The number of records matching a filter. Without one it is the stored row count; a filter
   * that is one equality on an indexed field is counted from the index; otherwise the matches
   * are read and counted.
   */
  async countRecords(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx): Promise<number> {
    const filtered = !!where && Object.values(where).some(v => v !== undefined);
    const hiding = this.hiding(meta, where);
    if (!filtered && !hiding.deleted && !hiding.expired) return this.host.executor.countRows(meta.table, ctx);
    const restricted = ctx !== SYSTEM_CONTEXT && this.host.hasSelectPolicy(meta.table);
    if (!restricted && !hiding.expired) {
      if (!filtered) {
        // Soft-deleted records are exactly the entries of the index on deletedAt
        const total = await this.host.executor.countMatching(meta.table, [], ctx);
        const removed = await this.host.executor.countIndexEntries(meta.table, meta.softDelete!);
        if (total !== null && removed !== null) return total - removed;
      } else if (!hiding.deleted) {
        const pd = this.pushdown(meta, where, await this.keysFor(meta));
        if (pd.exact && pd.clauses.length && pd.clauses.every((c, i) => this.sameKind(meta, c.column, pd.params[i]))) {
          const n = await this.host.executor.countMatching(meta.table, pd.clauses.map((c, i) => ({ ...c, value: pd.params[i] })), ctx);
          if (n !== null) return n;
        }
      }
    }
    return (await this.queryRows(meta, where, ctx)).length;
  }

  /** Whether any record matches a filter (stops at the first one found) */
  async existsRecord(meta: ModelMeta, where: Record<string, any> | undefined, ctx: Ctx): Promise<boolean> {
    const plan = await this.plan(meta, where, ctx);
    return (await this.readRows(meta, plan, ctx, { take: 1, skip: 0, direction: 'ASC', unordered: true })).rows.length > 0;
  }

  /** Whether a filter value has the type the column stores (an index then compares it exactly as the filter does) */
  private sameKind(meta: ModelMeta, column: string, value: unknown): boolean {
    const f = meta.fields.get(column);
    const rel = meta.fks.get(column);
    const kind = f ? f.kind : rel ? (this.model(rel.target).pkKind === 'id' ? 'int' : 'string') : 'string';
    if (kind === 'string' || kind === 'text' || kind === 'enum' || kind === 'uuid') return typeof value === 'string';
    if (kind === 'id' || kind === 'int' || kind === 'float' || kind === 'date') return typeof value === 'number' && Number.isFinite(value);
    return false;
  }

  /** Encrypted fields and passwords cannot be sorted, grouped or aggregated: the database cannot read them */
  refuseSecret(meta: ModelMeta, field: string, what: string): void {
    const f = meta.fields.get(field);
    if (f?.encrypted) throw new OrmError('VALIDATION', `${meta.name}.${field} is encrypted and cannot be ${what}`);
    if (f?.kind === 'password') throw new OrmError('VALIDATION', `${meta.name}.${field} is a password and cannot be ${what}`);
  }

  async findUniqueRow(meta: ModelMeta, where: Record<string, any>, ctx: Ctx): Promise<RawRow | null> {
    if (!isPlainObject(where)) throw new OrmError('VALIDATION', `${meta.name}: where must identify one record`);
    const uniqueKeys = [meta.pk, ...meta.uniqueColumns];
    if (!uniqueKeys.some(k => where[k] !== undefined && !isPlainObject(where[k]))) {
      throw new OrmError('VALIDATION', `${meta.name}: findUnique needs ${uniqueKeys.join(' or ')} in where`);
    }
    return (await this.queryRows(meta, where, ctx))[0] ?? null;
  }

  // ---------- Links (many-to-many) ----------

  async linksFor(rel: RelationMeta, side: 'self' | 'other', ids: unknown[]): Promise<RawRow[]> {
    const column = side === 'self' ? rel.join!.self : rel.join!.other;
    if (!ids.length) return [];
    // Both columns of a link table are indexed: every id in one pass
    const rows = await this.host.executor.rowsByValues(rel.join!.table, column, ids, SYSTEM_CONTEXT);
    if (rows) return rows;
    const set = new Set(ids.map(key));
    return (await this.select(rel.join!.table, [], [], SYSTEM_CONTEXT)).filter(r => set.has(key(r[column])));
  }

  async link(rel: RelationMeta, selfId: unknown, otherId: unknown): Promise<void> {
    const values = { [rel.join!.self]: selfId, [rel.join!.other]: otherId } as Record<'a' | 'b', unknown>;
    const id = JSON.stringify([values.a, values.b]);
    if ((await this.select(rel.join!.table, [{ column: 'id', operator: '=', value: '?' }], [id], SYSTEM_CONTEXT)).length) return;
    await this.host.executor.execute({ type: 'INSERT', tableName: rel.join!.table, columns: ['id', 'a', 'b'], values: [['?', '?', '?']] } as ASTStatement, [id, values.a, values.b], SYSTEM_CONTEXT);
  }

  async unlink(rel: RelationMeta, selfId: unknown, otherId: unknown): Promise<void> {
    const values = { [rel.join!.self]: selfId, [rel.join!.other]: otherId } as Record<'a' | 'b', unknown>;
    await this.deleteRow(rel.join!.table, 'id', JSON.stringify([values.a, values.b]), SYSTEM_CONTEXT);
  }

  // ---------- Shaping results (select / include) ----------

  async shape(meta: ModelMeta, rows: RawRow[], args: { select?: Record<string, any>; include?: Record<string, any> }, ctx: Ctx): Promise<any[]> {
    const { select, include } = args;
    if (select && include) throw new OrmError('VALIDATION', 'Use select or include, not both');
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      const obj: Record<string, unknown> = {};
      for (const f of meta.fields.values()) {
        if (f.kind === 'password') {
          // Write-only: not even the hash leaves the database through the ORM
          if (select?.[f.name]) throw new OrmError('VALIDATION', `${meta.name}.${f.name} is a password and is never returned; check it with verifyPassword()`);
          continue;
        }
        if (select && !select[f.name]) continue;
        obj[f.name] = f.encrypted ? await this.unseal(meta, f, row[f.name]) : fromStorage(f, row[f.name]);
      }
      for (const fk of meta.fks.keys()) if (!select || select[fk]) obj[fk] = fromStorage(undefined, row[fk]);
      out.push(obj);
    }
    const spec = select ?? include;
    if (!spec) return out;
    for (const [name, value] of Object.entries(spec)) {
      if (!value) continue;
      if (name === '_count') {
        await this.addCounts(meta, rows, out, value, ctx);
        continue;
      }
      const rel = meta.relations.get(name);
      if (!rel) {
        if (select && (meta.fields.has(name) || meta.fks.has(name))) continue;
        throw new OrmError('VALIDATION', `Unknown relation "${name}" on ${meta.name}`);
      }
      const nested = value === true ? {} : (value as Record<string, any>);
      const related = await this.loadRelation(meta, rel, rows, nested, ctx);
      const target = this.model(rel.target);
      // Shape every related record once, then hand them out
      const all = new Map<string, RawRow>();
      for (const list of related.values()) for (const r of list) all.set(key(r[target.pk]), r);
      const shapedRows = await this.shape(target, [...all.values()], nested, ctx);
      const byPk = new Map([...all.keys()].map((k, i) => [k, shapedRows[i]]));
      rows.forEach((row, i) => {
        const list = (related.get(key(row[meta.pk])) ?? []).map(r => byPk.get(key(r[target.pk])));
        out[i][name] = rel.kind === 'hasMany' || rel.kind === 'manyToMany' ? list : list[0] ?? null;
      });
    }
    return out;
  }

  /** Related records per parent primary key */
  private async loadRelation(meta: ModelMeta, rel: RelationMeta, rows: RawRow[], args: Record<string, any>, ctx: Ctx): Promise<Map<string, RawRow[]>> {
    const target = this.model(rel.target);
    const result = new Map<string, RawRow[]>();
    const parentIds = rows.map(r => r[meta.pk]);
    if (rel.kind === 'belongsTo') {
      const fks = [...new Set(rows.map(r => r[rel.fk!]).filter(v => v !== null && v !== undefined))];
      const targets = new Map((await this.queryRows(target, { [target.pk]: { in: fks } }, ctx)).map(t => [key(t[target.pk]), t]));
      for (const row of rows) {
        const t = targets.get(key(row[rel.fk!]));
        result.set(key(row[meta.pk]), t ? [t] : []);
      }
      return result;
    }
    let pairs: { parent: string; row: RawRow }[];
    if (rel.join) {
      const links = await this.linksFor(rel, 'self', parentIds);
      const targetIds = [...new Set(links.map(l => l[rel.join!.other]))];
      const targets = new Map((await this.queryRows(target, { AND: [{ [target.pk]: { in: targetIds } }, args.where ?? {}] }, ctx)).map(t => [key(t[target.pk]), t]));
      pairs = links.filter(l => targets.has(key(l[rel.join!.other]))).map(l => ({ parent: key(l[rel.join!.self]), row: targets.get(key(l[rel.join!.other]))! }));
    } else {
      const children = await this.queryRows(target, { AND: [{ [rel.fk!]: { in: parentIds } }, args.where ?? {}] }, ctx);
      pairs = children.map(c => ({ parent: key(c[rel.fk!]), row: c }));
    }
    for (const { parent, row } of pairs) {
      const list = result.get(parent);
      if (list) list.push(row);
      else result.set(parent, [row]);
    }
    if (rel.kind === 'hasMany' || rel.kind === 'manyToMany') {
      const orderBy = normalizeOrderBy(args.orderBy);
      for (const [parent, list] of result) result.set(parent, paginate(target, list, { ...args, orderBy }, false));
    }
    return result;
  }

  private async addCounts(meta: ModelMeta, rows: RawRow[], out: Record<string, unknown>[], spec: unknown, ctx: Ctx): Promise<void> {
    const wanted = spec === true
      ? [...meta.relations.values()].filter(r => r.kind === 'hasMany' || r.kind === 'manyToMany').map(r => r.name)
      : Object.entries((spec as { select?: Record<string, boolean> }).select ?? {}).filter(([, v]) => v).map(([k]) => k);
    const counts = rows.map(() => ({} as Record<string, number>));
    for (const name of wanted) {
      const rel = meta.relations.get(name);
      if (!rel || (rel.kind !== 'hasMany' && rel.kind !== 'manyToMany')) throw new OrmError('VALIDATION', `_count: "${name}" is not a list relation of ${meta.name}`);
      const related = await this.loadRelation(meta, rel, rows, {}, ctx);
      rows.forEach((row, i) => (counts[i][name] = related.get(key(row[meta.pk]))?.length ?? 0));
    }
    out.forEach((o, i) => (o._count = counts[i]));
  }

  // ---------- Writes ----------

  async createRecord(meta: ModelMeta, data: Record<string, any>, ctx: Ctx): Promise<unknown> {
    if (!isPlainObject(data)) throw new OrmError('VALIDATION', `${meta.name}: data must be an object`);
    for (const k of Object.keys(data)) {
      if (!meta.fields.has(k) && !meta.relations.has(k) && !meta.fks.has(k)) throw new OrmError('VALIDATION', `Unknown field "${k}" for ${meta.name}`);
    }
    const row: RawRow = {};
    const files: [FieldMeta, unknown][] = [];
    for (const f of meta.fields.values()) {
      const value = data[f.name];
      if (f.kind === 'file') {
        if (value !== undefined && value !== null) files.push([f, value]);
        else if (!f.optional) throw new OrmError('VALIDATION', `Missing required file ${meta.name}.${f.name}`);
        continue;
      }
      if (value !== undefined && !f.updatedAt) await this.seal(meta, f, toStorage(meta.name, f, value), row);
      else if (f.kind === 'id') continue;
      else if (f.hasDefault) await this.seal(meta, f, this.defaultValue(meta, f), row);
      else if (f.optional) await this.seal(meta, f, null, row);
      else throw new OrmError('VALIDATION', `Missing required field ${meta.name}.${f.name}`);
    }
    for (const rel of meta.fks.values()) {
      row[rel.fk!] = await this.resolveBelongsTo(meta, rel, data[rel.name], data[rel.fk!], ctx, true);
    }
    const pk = await this.insertRow(meta, row, ctx);
    if (files.length) {
      const set: Record<string, unknown> = {};
      for (const [f, input] of files) set[f.name] = await this.uploadFile(meta, f, pk, input);
      await this.updateRow(meta, pk, set, SYSTEM_CONTEXT);
    }
    for (const rel of meta.relations.values()) {
      if (rel.kind !== 'belongsTo' && data[rel.name] !== undefined) await this.writeToMany(meta, rel, pk, data[rel.name], ctx, true);
    }
    await this.recordHistory(meta, 'add', pk, Object.keys(data));
    return pk;
  }

  /** The foreign key a belongsTo gets from { connect | create | connectOrCreate } or a direct id */
  private async resolveBelongsTo(meta: ModelMeta, rel: RelationMeta, nested: any, direct: unknown, ctx: Ctx, creating: boolean): Promise<unknown> {
    const target = this.model(rel.target);
    if (nested !== undefined) {
      if (!isPlainObject(nested)) throw new OrmError('VALIDATION', `${meta.name}.${rel.name} needs connect, create or connectOrCreate`);
      if (nested.connect) {
        const found = await this.findUniqueRow(target, nested.connect, ctx);
        if (!found) throw new OrmError('NOT_FOUND', `${meta.name}.${rel.name}: no ${target.name} matches ${this.describe(target, nested.connect)}`);
        return found[target.pk];
      }
      if (nested.connectOrCreate) {
        const found = await this.findUniqueRow(target, nested.connectOrCreate.where, ctx);
        return found ? found[target.pk] : this.createRecord(target, nested.connectOrCreate.create, ctx);
      }
      if (nested.create) return this.createRecord(target, nested.create, ctx);
      if (nested.disconnect && !creating) {
        if (!rel.optional) throw new OrmError('VALIDATION', `${meta.name}.${rel.name} is required and cannot be disconnected`);
        return null;
      }
      throw new OrmError('VALIDATION', `${meta.name}.${rel.name} needs connect, create or connectOrCreate`);
    }
    if (direct !== undefined && direct !== null) {
      const found = await this.rawByPk(target, direct);
      if (!found) throw new OrmError('FOREIGN_KEY', `${meta.name}.${rel.fk}: ${target.name} ${JSON.stringify(direct)} does not exist`);
      if (target.softDelete && found[target.softDelete] !== null && found[target.softDelete] !== undefined) {
        throw new OrmError('FOREIGN_KEY', `${meta.name}.${rel.fk}: ${target.name} ${JSON.stringify(direct)} was removed (restore it first)`);
      }
      return direct;
    }
    if (direct === null || creating) {
      if (!rel.optional) throw new OrmError('VALIDATION', `Missing required relation ${meta.name}.${rel.name} (give ${rel.fk} or ${rel.name}: { connect | create })`);
      return null;
    }
    return undefined;
  }

  /** Nested writes on hasMany / hasOne / manyToMany */
  private async writeToMany(meta: ModelMeta, rel: RelationMeta, pk: unknown, ops: any, ctx: Ctx, creating: boolean): Promise<void> {
    const target = this.model(rel.target);
    const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
    const find = async (where: any) => {
      const row = await this.findUniqueRow(target, where, ctx);
      if (!row) throw new OrmError('NOT_FOUND', `${meta.name}.${rel.name}: no ${target.name} matches ${this.describe(target, where)}`);
      return row;
    };
    if (!isPlainObject(ops)) throw new OrmError('VALIDATION', `${meta.name}.${rel.name} needs create, connect, ...`);
    const allowed = creating ? ['create', 'connect', 'connectOrCreate'] : ['create', 'connect', 'connectOrCreate', 'disconnect', 'set', 'delete'];
    for (const op of Object.keys(ops)) if (!allowed.includes(op)) throw new OrmError('VALIDATION', `${meta.name}.${rel.name}: unsupported operation "${op}"`);

    const attach = async (childPk: unknown) => {
      if (rel.join) await this.link(rel, pk, childPk);
      else await this.updateTracked(target, childPk, { [rel.fk!]: pk }, ctx);
    };
    const detach = async (child: RawRow) => {
      if (rel.join) return this.unlink(rel, pk, child[target.pk]);
      if (key(child[rel.fk!]) !== key(pk)) return;
      const backRel = target.fks.get(rel.fk!)!;
      if (!backRel.optional) throw new OrmError('VALIDATION', `Cannot disconnect ${target.name} ${child[target.pk]}: ${target.name}.${backRel.name} is required`);
      await this.updateTracked(target, child[target.pk], { [rel.fk!]: null }, ctx);
    };
    const current = async () => {
      if (rel.join) {
        const ids = (await this.linksFor(rel, 'self', [pk])).map(l => l[rel.join!.other]);
        return this.queryRows(target, { [target.pk]: { in: ids } }, ctx);
      }
      return this.queryRows(target, { [rel.fk!]: pk }, ctx);
    };

    if (ops.set !== undefined) {
      const keep = new Map<string, unknown>();
      for (const w of list(ops.set)) {
        const child = await find(w);
        keep.set(key(child[target.pk]), child[target.pk]);
      }
      for (const child of await current()) if (!keep.has(key(child[target.pk]))) await detach(child);
      for (const id of keep.values()) await attach(id);
    }
    for (const w of list(ops.disconnect)) await detach(await find(w));
    for (const w of list(ops.delete)) {
      const child = await find(w);
      const linked = rel.join ? (await this.linksFor(rel, 'self', [pk])).some(l => key(l[rel.join!.other]) === key(child[target.pk])) : key(child[rel.fk!]) === key(pk);
      if (!linked) throw new OrmError('NOT_FOUND', `${target.name} ${child[target.pk]} is not linked to ${meta.name} ${pk}`);
      await this.deleteRecord(target, child, ctx);
    }
    for (const w of list(ops.connect)) await attach((await find(w))[target.pk]);
    for (const c of list(ops.connectOrCreate as any)) {
      const found = await this.findUniqueRow(target, c.where, ctx);
      await attach(found ? found[target.pk] : await this.createChild(target, rel, pk, c.create, ctx));
    }
    for (const data of list(ops.create)) {
      const childPk = await this.createChild(target, rel, pk, data, ctx);
      if (rel.join) await this.link(rel, pk, childPk);
    }
  }

  private createChild(target: ModelMeta, rel: RelationMeta, parentPk: unknown, data: any, ctx: Ctx): Promise<unknown> {
    if (rel.join) return this.createRecord(target, data, ctx);
    const backRel = target.fks.get(rel.fk!)!;
    const { [backRel.name]: _, ...rest } = data ?? {};
    return this.createRecord(target, { ...rest, [rel.fk!]: parentPk }, ctx);
  }

  async updateRecord(meta: ModelMeta, row: RawRow, data: Record<string, any>, ctx: Ctx): Promise<void> {
    if (!isPlainObject(data)) throw new OrmError('VALIDATION', `${meta.name}: data must be an object`);
    const pk = row[meta.pk];
    const set: Record<string, unknown> = {};
    const removedFiles: FileRef[] = [];
    for (const [k, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const f = meta.fields.get(k);
      if (f) {
        if (k === meta.pk) {
          if (key(toStorage(meta.name, f, value)) !== key(pk)) throw new OrmError('VALIDATION', `${meta.name}.${k} is the primary key and cannot change`);
          continue;
        }
        if (f.kind === 'file') {
          if (value === null) {
            set[k] = toStorage(meta.name, f, null);
            if (row[k]) removedFiles.push(row[k]);
          } else {
            // Same storage key: the upload replaces the old file
            set[k] = await this.uploadFile(meta, f, pk, value);
          }
          continue;
        }
        if ((f.kind === 'int' || f.kind === 'float') && isPlainObject(value)) {
          set[k] = toStorage(meta.name, f, numberOp(meta, f, row[k], value));
          continue;
        }
        await this.seal(meta, f, toStorage(meta.name, f, value), set);
        continue;
      }
      if (meta.fks.has(k)) {
        const rel = meta.fks.get(k)!;
        set[k] = await this.resolveBelongsTo(meta, rel, undefined, value, ctx, false);
        continue;
      }
      const rel = meta.relations.get(k);
      if (!rel) throw new OrmError('VALIDATION', `Unknown field "${k}" for ${meta.name}`);
      if (rel.kind === 'belongsTo') {
        if (isPlainObject(value) && value.delete) {
          throw new OrmError('VALIDATION', `${meta.name}.${k}: delete the ${rel.target} record directly`);
        }
        set[rel.fk!] = await this.resolveBelongsTo(meta, rel, value, undefined, ctx, false);
      } else if (rel.kind === 'hasOne' && isPlainObject(value) && (value.disconnect === true || value.delete === true)) {
        const target = this.model(rel.target);
        const child = (await this.queryRows(target, { [rel.fk!]: pk }, ctx))[0];
        if (child && value.delete) await this.deleteRecord(target, child, ctx);
        else if (child) await this.writeToMany(meta, rel, pk, { disconnect: { [target.pk]: child[target.pk] } }, ctx, false);
      } else {
        await this.writeToMany(meta, rel, pk, value, ctx, false);
      }
    }
    for (const f of meta.fields.values()) if (f.updatedAt && data[f.name] === undefined) set[f.name] = Date.now();
    await this.updateRow(meta, pk, set, ctx);
    await this.recordHistory(meta, 'set', pk, Object.keys(data).filter(k => data[k] !== undefined));
    for (const ref of removedFiles) await this.host.storage.bucket(ref.bucket).delete(ref.key);
  }

  /** updateRow, noted in the model's history (foreign keys changed by linking and unlinking) */
  private async updateTracked(meta: ModelMeta, pk: unknown, set: Record<string, unknown>, ctx: Ctx): Promise<void> {
    await this.updateRow(meta, pk, set, ctx);
    await this.recordHistory(meta, 'set', pk, Object.keys(set));
  }

  /**
   * Soft delete: mark the record removed (its deletedAt is set). Nothing else changes: records
   * pointing at it keep pointing at it (reads hide it), and restore() brings it back as it was.
   */
  async softDeleteRecord(meta: ModelMeta, row: RawRow, ctx: Ctx): Promise<void> {
    await this.updateRow(meta, row[meta.pk], { [meta.softDelete!]: Date.now() }, ctx);
    await this.recordHistory(meta, 'remove', row[meta.pk], [meta.softDelete!]);
  }

  /** Undo a soft delete */
  async restoreRecord(meta: ModelMeta, row: RawRow, ctx: Ctx): Promise<void> {
    await this.updateRow(meta, row[meta.pk], { [meta.softDelete!]: null }, ctx);
    await this.recordHistory(meta, 'restore', row[meta.pk], [meta.softDelete!]);
  }

  // ---------- History ----------

  /**
   * Append a change of a record to the history table, in the transaction making the change.
   * The record is stored as it is in its table (encrypted fields stay encrypted) without its
   * password hashes and lookup fingerprints.
   */
  private async recordHistory(meta: ModelMeta, action: HistoryAction, pk: unknown, changed: string[], before?: RawRow): Promise<void> {
    if (!meta.history) return;
    const row = before ?? (await this.rawByPk(meta, pk));
    const data: RawRow = {};
    if (row) {
      for (const [k, v] of Object.entries(row)) {
        const f = meta.fields.get(k);
        if (f?.kind === 'password' || (!f && !meta.fks.has(k))) continue;
        data[k] = v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v;
      }
    }
    await this.host.executor.execute(
      { type: 'INSERT', tableName: HISTORY_TABLE, columns: ['model', 'ref', 'action', 'data', 'changed', 'at'], values: [['?', '?', '?', '?', '?', '?']] } as ASTStatement,
      [meta.name, `${meta.name}:${key(pk)}`, action, data, changed, Date.now()],
      SYSTEM_CONTEXT
    );
  }

  /** The history of one record, oldest first, each entry with the record as it was stored then */
  async historyOf(meta: ModelMeta, pk: unknown): Promise<{ id: number; action: HistoryAction; at: Date; changed: string[]; data: RawRow }[]> {
    if (!meta.history) throw new OrmError('VALIDATION', `${meta.name} keeps no history: add $history: true to the model`);
    const rows = await this.select(HISTORY_TABLE, [{ column: 'ref', operator: '=', value: '?' }], [`${meta.name}:${key(pk)}`], SYSTEM_CONTEXT);
    rows.sort((a, b) => a.id - b.id);
    return rows.map(r => {
      const data: RawRow = { ...(r.data ?? {}) };
      for (const f of meta.fields.values()) {
        if (f.kind === 'bytes' && typeof data[f.name] === 'string') data[f.name] = new Uint8Array(Buffer.from(data[f.name], 'base64'));
      }
      return { id: r.id, action: r.action, at: new Date(r.at), changed: r.changed ?? [], data };
    });
  }

  /** Delete a record, applying each relation's onDelete rule to the records pointing at it */
  async deleteRecord(meta: ModelMeta, row: RawRow, ctx: Ctx, seen = new Set<string>()): Promise<void> {
    const pk = row[meta.pk];
    const id = `${meta.name}:${key(pk)}`;
    if (seen.has(id)) return;
    seen.add(id);
    // Integrity rules see every record, whatever row-level security says
    for (const { model, rel } of meta.incoming) {
      const child = this.model(model);
      const children = (await this.queryRows(child, { [rel.fk!]: pk, [SHOW_HIDDEN]: 'all' }, SYSTEM_CONTEXT)).filter(c => !seen.has(`${child.name}:${key(c[child.pk])}`));
      if (!children.length) continue;
      if (rel.onDelete === 'restrict') {
        throw new OrmError('RESTRICT', `Cannot delete ${meta.name} ${JSON.stringify(pk)}: ${children.length} ${child.name} record(s) still point to it through ${child.name}.${rel.name}. Delete them first, or use t.belongsTo('${meta.name}', { onDelete: 'cascade' }) or .optional()`);
      }
      for (const c of children) {
        if (rel.onDelete === 'cascade') await this.deleteRecord(child, c, SYSTEM_CONTEXT, seen);
        else await this.updateTracked(child, c[child.pk], { [rel.fk!]: null }, SYSTEM_CONTEXT);
      }
    }
    for (const m of this.models.values()) {
      for (const rel of m.relations.values()) {
        if (!rel.join) continue;
        if (m.name === meta.name) for (const l of await this.linksFor(rel, 'self', [pk])) await this.deleteRow(rel.join.table, 'id', l.id, SYSTEM_CONTEXT);
        if (rel.target === meta.name) for (const l of await this.linksFor(rel, 'other', [pk])) await this.deleteRow(rel.join.table, 'id', l.id, SYSTEM_CONTEXT);
      }
    }
    await this.recordHistory(meta, 'remove', pk, [], row);
    await this.deleteRow(meta.table, meta.pk, pk, ctx);
    for (const f of meta.fields.values()) {
      const ref = row[f.name] as FileRef | null;
      if (f.kind === 'file' && ref) await this.host.storage.bucket(ref.bucket).delete(ref.key);
    }
  }

  private async uploadFile(meta: ModelMeta, f: FieldMeta, pk: unknown, input: any): Promise<FileRef> {
    let data = input;
    let contentType: string | undefined;
    if (isPlainObject(input) && 'data' in input) {
      data = input.data;
      contentType = input.contentType;
    }
    if (!(data instanceof Uint8Array) && typeof data !== 'string' && !(typeof Blob !== 'undefined' && data instanceof Blob)) {
      throw new OrmError('VALIDATION', `${meta.name}.${f.name} takes a Uint8Array, string, Blob or { data, contentType }`);
    }
    const fileKey = `${meta.name}/${String(pk)}/${f.name}`;
    const info = await this.host.storage.bucket(f.bucket!).upload(fileKey, data, contentType ? { contentType } : {});
    return { bucket: f.bucket!, key: fileKey, size: info.size, contentType: info.contentType, etag: info.etag };
  }

  // ---------- Aggregation ----------

  aggregate(meta: ModelMeta, rows: RawRow[], args: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    const numeric = (field: string) => {
      const f = meta.fields.get(field);
      if (!f || (f.kind !== 'int' && f.kind !== 'float' && f.kind !== 'id')) throw new OrmError('VALIDATION', `${meta.name}.${field} is not a number field`);
      return rows.map(r => r[field]).filter((v): v is number => typeof v === 'number');
    };
    if (args._count === true) out._count = rows.length;
    else if (args._count) {
      out._count = {};
      for (const field of Object.keys(args._count)) out._count[field] = field === '_all' ? rows.length : rows.filter(r => r[field] !== null && r[field] !== undefined).length;
    }
    if (args._sum) {
      out._sum = {};
      for (const field of Object.keys(args._sum)) {
        const values = numeric(field);
        out._sum[field] = values.length ? values.reduce((a, b) => a + b, 0) : null;
      }
    }
    if (args._avg) {
      out._avg = {};
      for (const field of Object.keys(args._avg)) {
        const values = numeric(field);
        out._avg[field] = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      }
    }
    for (const op of ['_min', '_max'] as const) {
      if (!args[op]) continue;
      out[op] = {};
      for (const field of Object.keys(args[op])) {
        this.refuseSecret(meta, field, 'aggregated');
        const values = rows.map(r => r[field]).filter(v => v !== null && v !== undefined);
        const best = values.reduce((acc, v) => (acc === undefined || (op === '_min' ? compareRaw(v, acc) < 0 : compareRaw(v, acc) > 0) ? v : acc), undefined as unknown);
        out[op][field] = best === undefined ? null : fromStorage(meta.fields.get(field), best);
      }
    }
    return out;
  }
}

function key(v: unknown): string {
  return typeof v === 'string' ? 's' + v : 'n' + String(v);
}

function toOneFilter(cond: any): { is?: any; isNot?: any } {
  if (cond === null) return { is: null };
  if (isPlainObject(cond) && ('is' in cond || 'isNot' in cond)) return { is: cond.is, isNot: cond.isNot };
  return { is: cond };
}

function numberOp(meta: ModelMeta, f: FieldMeta, current: unknown, op: Record<string, number>): number {
  const base = typeof current === 'number' ? current : 0;
  if (op.set !== undefined) return op.set;
  if (op.increment !== undefined) return base + op.increment;
  if (op.decrement !== undefined) return base - op.decrement;
  if (op.multiply !== undefined) return base * op.multiply;
  if (op.divide !== undefined) {
    const result = base / op.divide;
    return f.kind === 'int' ? Math.trunc(result) : result;
  }
  throw new OrmError('VALIDATION', `${meta.name}.${f.name}: use set, increment, decrement, multiply or divide`);
}

function normalizeOrderBy(orderBy: unknown): { field: string; dir: 'asc' | 'desc' }[] {
  if (!orderBy) return [];
  return (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap(o =>
    Object.entries(o as Record<string, string>).map(([field, dir]) => {
      if (dir !== 'asc' && dir !== 'desc') throw new OrmError('VALIDATION', `orderBy ${field}: use 'asc' or 'desc'`);
      return { field, dir: dir as 'asc' | 'desc' };
    })
  );
}

/** Sort (stable, by primary key last), then cursor, skip, take and distinct */
function paginate(meta: ModelMeta, rows: RawRow[], args: Record<string, any>, presorted: boolean): RawRow[] {
  const orderBy: { field: string; dir: 'asc' | 'desc' }[] = args.orderBy ?? [];
  let list = rows;
  if (!presorted || orderBy.length) {
    list = [...rows].sort((a, b) => {
      for (const o of orderBy) {
        const c = compareRaw(a[o.field], b[o.field]);
        if (c !== 0) return o.dir === 'desc' ? -c : c;
      }
      return compareRaw(a[meta.pk], b[meta.pk]);
    });
  }
  if (args.distinct) {
    const seen = new Set<string>();
    list = list.filter(r => {
      const k = JSON.stringify((args.distinct as string[]).map(f => r[f] ?? null));
      return seen.has(k) ? false : (seen.add(k), true);
    });
  }
  if (args.cursor) {
    const entries = Object.entries(args.cursor as Record<string, unknown>);
    const at = list.findIndex(r => entries.every(([k, v]) => deepEqual(r[k], comparable(meta.fields.get(k), v))));
    list = at < 0 ? [] : list.slice(at);
  }
  const skip = args.skip ?? 0;
  const take = args.take as number | undefined;
  if (take !== undefined && take < 0) {
    const end = Math.max(0, list.length - skip);
    return list.slice(Math.max(0, end + take), end);
  }
  return list.slice(skip, take === undefined ? undefined : skip + take);
}

// ---------- Public client ----------

/** Operations on one model, Prisma-style */
export class ModelClient<S extends SchemaDef, N extends keyof S & string> {
  /** @internal */
  constructor(private engine: OrmEngine, private host: OrmHost, private name: N, private ctx: Ctx) {}

  private get meta(): ModelMeta {
    return this.engine.model(this.name);
  }

  private async read<T>(fn: () => Promise<T>): Promise<T> {
    await this.engine.ready;
    return fn();
  }

  private async write<T>(fn: () => Promise<T>): Promise<T> {
    await this.engine.ready;
    return this.host.transaction(fn);
  }

  private async one(pk: unknown, args: { select?: any; include?: any }): Promise<any> {
    const row = await this.engine.rawByPk(this.meta, pk);
    if (!row) return null;
    return (await this.engine.shape(this.meta, [row], args, this.ctx))[0];
  }

  /** Create a record (with nested creates/connects); returns it */
  create<A extends { data: CreateData<S, N>; select?: Select<S, N>; include?: Include<S, N> }>(args: A): Promise<Payload<S, N, A>> {
    return this.write(async () => this.one(await this.engine.createRecord(this.meta, args.data as any, this.ctx), args));
  }

  /** Create many records at once (all or nothing) */
  createMany(args: { data: CreateData<S, N>[] }): Promise<{ count: number }> {
    return this.write(async () => {
      for (const data of args.data) await this.engine.createRecord(this.meta, data as any, this.ctx);
      return { count: args.data.length };
    });
  }

  findUnique<A extends FindUniqueArgs<S, N>>(args: A): Promise<Payload<S, N, A> | null> {
    return this.read(async () => {
      const row = await this.engine.findUniqueRow(this.meta, args.where as any, this.ctx);
      return row ? (await this.engine.shape(this.meta, [row], args as any, this.ctx))[0] : null;
    });
  }

  async findUniqueOrThrow<A extends FindUniqueArgs<S, N>>(args: A): Promise<Payload<S, N, A>> {
    const found = await this.findUnique(args);
    if (!found) throw new OrmError('NOT_FOUND', `No ${this.name} found for ${this.engine.describe(this.meta, args.where)}`);
    return found;
  }

  findFirst<A extends FindManyArgs<S, N>>(args?: A): Promise<Payload<S, N, A> | null> {
    return this.read(async () => (await this.findMany({ ...(args ?? {}), take: args?.take === undefined ? 1 : Math.sign(args.take) || 1 } as A))[0] ?? null);
  }

  async findFirstOrThrow<A extends FindManyArgs<S, N>>(args?: A): Promise<Payload<S, N, A>> {
    const found = await this.findFirst(args);
    if (!found) throw new OrmError('NOT_FOUND', `No ${this.name} found${args?.where ? ` for ${this.engine.describe(this.meta, args.where)}` : ''}`);
    return found;
  }

  findMany<A extends FindManyArgs<S, N>>(args?: A): Promise<Payload<S, N, A>[]> {
    return this.read(async () => {
      const rows = await this.engine.findRows(this.meta, (args ?? {}) as any, this.ctx);
      return this.engine.shape(this.meta, rows, (args ?? {}) as any, this.ctx);
    });
  }

  /** Update one record; fails with NOT_FOUND if it does not exist */
  update<A extends { where: WhereUnique<S, N>; data: UpdateData<S, N>; select?: Select<S, N>; include?: Include<S, N> }>(args: A): Promise<Payload<S, N, A>> {
    return this.write(async () => {
      const row = await this.engine.findUniqueRow(this.meta, args.where as any, this.ctx);
      if (!row) throw new OrmError('NOT_FOUND', `No ${this.name} found for ${this.engine.describe(this.meta, args.where)}`);
      await this.engine.updateRecord(this.meta, row, args.data as any, this.ctx);
      return this.one(row[this.meta.pk], args);
    });
  }

  updateMany(args: { where?: Where<S, N>; data: UpdateData<S, N> }): Promise<{ count: number }> {
    return this.write(async () => {
      const rows = await this.engine.queryRows(this.meta, args.where as any, this.ctx);
      for (const row of rows) await this.engine.updateRecord(this.meta, row, args.data as any, this.ctx);
      return { count: rows.length };
    });
  }

  upsert<A extends { where: WhereUnique<S, N>; create: CreateData<S, N>; update: UpdateData<S, N>; select?: Select<S, N>; include?: Include<S, N> }>(args: A): Promise<Payload<S, N, A>> {
    return this.write(async () => {
      const row = await this.engine.findUniqueRow(this.meta, args.where as any, this.ctx);
      if (row) {
        await this.engine.updateRecord(this.meta, row, args.update as any, this.ctx);
        return this.one(row[this.meta.pk], args);
      }
      return this.one(await this.engine.createRecord(this.meta, args.create as any, this.ctx), args);
    });
  }

  /** Delete one record (applying onDelete rules); returns it */
  delete<A extends FindUniqueArgs<S, N>>(args: A): Promise<Payload<S, N, A>> {
    return this.write(async () => {
      const row = await this.engine.findUniqueRow(this.meta, args.where as any, this.ctx);
      if (!row) throw new OrmError('NOT_FOUND', `No ${this.name} found for ${this.engine.describe(this.meta, args.where)}`);
      const result = (await this.engine.shape(this.meta, [row], args as any, this.ctx))[0];
      await this.engine.deleteRecord(this.meta, row, this.ctx);
      return result;
    });
  }

  deleteMany(args: { where?: Where<S, N> } = {}): Promise<{ count: number }> {
    return this.write(async () => {
      const rows = await this.engine.queryRows(this.meta, args.where as any, this.ctx);
      const seen = new Set<string>();
      for (const row of rows) await this.engine.deleteRecord(this.meta, row, this.ctx, seen);
      return { count: rows.length };
    });
  }

  count(args: { where?: Where<S, N> } = {}): Promise<number> {
    return this.read(async () => this.engine.countRecords(this.meta, args.where as any, this.ctx));
  }

  aggregate<A extends AggregateArgs<S, N>>(args: A): Promise<AggregateResult<S, N, A>> {
    return this.read(async () => this.engine.aggregate(this.meta, await this.engine.queryRows(this.meta, args.where as any, this.ctx), args) as any);
  }

  groupBy<A extends GroupByArgs<S, N>>(args: A): Promise<GroupByResult<S, N, A>[]> {
    return this.read(async () => {
      const by = args.by as string[];
      for (const field of by) this.engine.refuseSecret(this.meta, field, 'grouped by');
      const groups = new Map<string, RawRow[]>();
      for (const row of await this.engine.queryRows(this.meta, args.where as any, this.ctx)) {
        const k = JSON.stringify(by.map(f => row[f] ?? null));
        const list = groups.get(k);
        if (list) list.push(row);
        else groups.set(k, [row]);
      }
      const out = [...groups.values()].map(rows => {
        const result: Record<string, any> = {};
        for (const f of by) result[f] = fromStorage(this.meta.fields.get(f), rows[0][f]);
        return Object.assign(result, this.engine.aggregate(this.meta, rows, args));
      });
      const orderBy = normalizeOrderBy(args.orderBy);
      out.sort((a, b) => {
        for (const o of orderBy) {
          const c = compareRaw(a[o.field] instanceof Date ? a[o.field].getTime() : a[o.field], b[o.field] instanceof Date ? b[o.field].getTime() : b[o.field]);
          if (c !== 0) return o.dir === 'desc' ? -c : c;
        }
        return 0;
      });
      return out as any;
    });
  }

  /**
   * Check a password against the hash stored in the model's password field (t.password()).
   * `where` identifies the record like findUnique. False when the password is wrong, when the
   * record does not exist or has no password; the answer takes as long either way, so the
   * time does not tell which. With several password fields, name the one to check.
   */
  verifyPassword(where: WhereUnique<S, N>, password: string, field?: string): Promise<boolean> {
    return this.read(async () => {
      const f = this.engine.passwordField(this.meta, field);
      const row = await this.engine.findUniqueRow(this.meta, where as any, this.ctx);
      const stored = row?.[f.name];
      if (typeof stored !== 'string') {
        await verifyPassword(DUMMY_PASSWORD_HASH, typeof password === 'string' && password ? password : 'x');
        return false;
      }
      return verifyPassword(stored, password);
    });
  }

  /**
   * Full-text search over the fields marked .search(), best matches first. A string supports
   * "phrases", +required, -excluded and prefix*; or pass a search request with the query DSL.
   */
  search<A extends { where?: Where<S, N>; take?: number; skip?: number; select?: Select<S, N>; include?: Include<S, N> }>(
    query: string | SearchRequest,
    args?: A
  ): Promise<(Payload<S, N, A> & { _score: number })[]> {
    return this.read(async () => {
      const meta = this.meta;
      if (!meta.searchIndex) throw new OrmError('VALIDATION', `${meta.name} has no searchable fields: add .search() to the fields to search`);
      const index = this.host.search.index(meta.searchIndex);
      const request: SearchRequest = typeof query === 'string' ? { query: { simple_query_string: { query } } } : { ...query };
      const take = args?.take ?? 10;
      const skip = args?.skip ?? 0;
      const filtered = !!args?.where || this.host.hasSelectPolicy(meta.table);
      // With a filter, rank everything first, then filter and page
      const res = await index.search({ ...request, _source: false, from: filtered ? 0 : skip, size: filtered ? Math.max(await index.count(request.query), 1) : take });
      const scores = new Map(res.hits.hits.map(h => [h._id, h._score ?? 0]));
      const ids = res.hits.hits.map(h => (meta.pkKind === 'id' ? Number(h._id) : h._id));
      const rows = await this.engine.queryRows(meta, { AND: [{ [meta.pk]: { in: ids } }, args?.where ?? {}] }, this.ctx);
      const byId = new Map(rows.map(r => [String(r[meta.pk]), r]));
      let ordered = res.hits.hits.map(h => byId.get(h._id)).filter((r): r is RawRow => !!r);
      if (filtered) ordered = ordered.slice(skip, skip + take);
      const shaped = await this.engine.shape(meta, ordered, (args ?? {}) as any, this.ctx);
      return shaped.map((s, i) => Object.assign(s, { _score: scores.get(String(ordered[i][meta.pk])) ?? 0 }));
    });
  }
}

/** Download a file stored in a file field */
export type OrmFileReader = (ref: FileRef) => Promise<BlobFile | null>;

export type OrmClient<S extends SchemaDef> = {
  [N in keyof S & string as Uncapitalize<N>]: ModelClient<S, N>;
} & {
  /** Resolves once the database matches the schema (queries wait for it automatically) */
  readonly $ready: Promise<void>;
  /** Run fn in one transaction: every query inside it is saved together, or not at all */
  $transaction<T>(fn: (tx: OrmClient<S>) => Promise<T>): Promise<T>;
  /** A client whose queries run with this row-level security context */
  $as(context: unknown): OrmClient<S>;
  /** The content of a file field */
  $download: OrmFileReader;
};

/** @internal */
export function createClient<S extends SchemaDef>(engine: OrmEngine, host: OrmHost, ctx: Ctx): OrmClient<S> {
  const client: Record<string, unknown> = {};
  for (const name of engine.models.keys()) client[lower(name)] = new ModelClient<S, any>(engine, host, name, ctx);
  Object.defineProperties(client, {
    $ready: { value: engine.ready },
    $transaction: { value: <T>(fn: (tx: OrmClient<S>) => Promise<T>) => engine.ready.then(() => host.transaction(() => fn(client as OrmClient<S>))) },
    $as: { value: (context: unknown) => createClient<S>(engine, host, context) },
    $download: { value: (ref: FileRef) => host.storage.bucket(ref.bucket).download(ref.key) },
  });
  return client as OrmClient<S>;
}
