// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The tools a model gets to work with the database: one set, shared by db.ask() and the MCP
 * server. Read tools always; write tools only when writes are allowed.
 *
 * What every tool guarantees, whatever the model sends:
 * - it runs with the caller's row-level security context (SQL policies and graph label
 *   policies apply, as they do for the app);
 * - encrypted fields and password hashes are never returned, filtered on or written (a filter
 *   on a hash would leak it one character at a time); internal tables are out of reach;
 * - sql_query is read-only: the statement is parsed and only SELECT, WITH ... SELECT and EXPLAIN
 *   pass (a write anywhere in it, including inside a WITH, is refused);
 * - graph tools stay inside the allowed labels when a scope is given;
 * - arguments with __proto__ / constructor / prototype keys, or too large or too deep, are refused;
 * - results are capped in rows and in bytes.
 */
import type { Antopus } from '../index.js';
import { SQLParser, type ASTStatement, type Expr, type FromSource, type QueryBody, type SelectQuery, type SelectStatement } from '../parser/sql.js';
import { isEncryptedValue, isPasswordHash } from '../crypto/fields.js';
import type { ToolSpec } from './chat.js';
import { AiError } from './errors.js';

/** A model of the simple API, as the tools see it */
export interface ModelInfo {
  name: string;
  table: string;
  pk: string;
  fields: { name: string; kind: string; optional: boolean; secret: boolean; embed: boolean; search: boolean }[];
  relations: { name: string; kind: string; target: string }[];
}

/** @internal Lets the tools use the simple API's models (validation, embedding, soft deletes) */
export interface SimpleBridge {
  models: ModelInfo[];
  /** The simple database object seen with a context */
  client(context: unknown): any;
}

export interface ToolOptions {
  /** Row-level security context the tools run with */
  context?: unknown;
  /** Allow the write tools (add, set, remove, graph_push, graph_link). Default false. */
  write?: boolean;
  /** Graph labels the tools may see and change (default: all) */
  labels?: string[] | null;
  /** Most rows (records) one tool result holds (default 50, at most 1 000) */
  maxRows?: number;
  /** Most bytes of JSON one tool result holds (default 64 KiB, at most 4 MiB) */
  maxBytes?: number;
}

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

export interface ToolSet {
  /** Tools for the model: name, description, JSON Schema of the arguments */
  specs(): ToolSpec[];
  /** Run a tool; never throws (errors come back as { ok: false, error }) */
  call(name: string, args: unknown): Promise<ToolResult>;
  /** The schema description (the describe_schema tool and the MCP schema resource) */
  describe(): Promise<unknown>;
}

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARG_BYTES = 256 * 1024;
const MAX_ARG_DEPTH = 32;
const SECRET_SAMPLE = 200;
const HIDDEN = '[hidden]';
const READ_TYPES = new Set<ASTStatement['type']>(['SELECT', 'QUERY', 'EXPLAIN']);
const OPS = new Set(['equals', 'not', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'contains', 'startsWith', 'endsWith']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Refuse prototype keys, deep nesting and huge arguments (before anything else looks at them) */
export function checkArguments(args: unknown, tool: string): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new AiError('VALIDATION', `${tool}: arguments must be a JSON object`);
  let size: number;
  try {
    size = JSON.stringify(args).length;
  } catch {
    throw new AiError('VALIDATION', `${tool}: arguments must be plain JSON`);
  }
  if (size > MAX_ARG_BYTES) throw new AiError('LIMIT', `${tool}: arguments are larger than ${MAX_ARG_BYTES} bytes`);
  const walk = (v: unknown, depth: number) => {
    if (depth > MAX_ARG_DEPTH) throw new AiError('LIMIT', `${tool}: arguments are nested deeper than ${MAX_ARG_DEPTH} levels`);
    if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (FORBIDDEN.has(k)) throw new AiError('REFUSED', `${tool}: "${k}" is not allowed as a key`);
        walk((v as Record<string, unknown>)[k], depth + 1);
      }
    }
  };
  walk(args, 0);
  return args as Record<string, unknown>;
}

function str(args: Record<string, unknown>, key: string, tool: string, required = true): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) {
    if (required) throw new AiError('VALIDATION', `${tool}: "${key}" is required`);
    return undefined;
  }
  if (typeof v !== 'string' || v.length === 0 || v.length > 100_000) throw new AiError('VALIDATION', `${tool}: "${key}" must be a non-empty string`);
  return v;
}

function int(args: Record<string, unknown>, key: string, tool: string, def: number, max: number, min = 0): number {
  const v = args[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new AiError('VALIDATION', `${tool}: "${key}" must be a whole number of at least ${min}`);
  return Math.min(v, max);
}

function obj(args: Record<string, unknown>, key: string, tool: string): Record<string, unknown> | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new AiError('VALIDATION', `${tool}: "${key}" must be an object`);
  return v as Record<string, unknown>;
}

function isScalar(v: unknown): boolean {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

/** A table the tools may reach: user tables, collections and many-to-many link tables (not internal ones) */
export function userTable(name: string): boolean {
  return !name.startsWith('_') || name.startsWith('_doc_') || name.startsWith('_link_');
}

/** Replace hidden values; drop secret columns */
function clean(value: unknown, secret: Set<string> | null, depth = 0): unknown {
  if (typeof value === 'string') return isEncryptedValue(value) || isPasswordHash(value) ? HIDDEN : value;
  if (value === null || typeof value !== 'object' || depth > 32) return value;
  if (value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(v => clean(v, null, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (secret?.has(k) || k.endsWith('__bidx')) continue;
    out[k] = clean(v, null, depth + 1);
  }
  return out;
}

/** Columns a statement refers to, and the tables it reads */
interface SqlRefs {
  tables: Set<string>;
  columns: Set<string>;
  star: boolean;
}

function collectQuery(q: SelectQuery, refs: SqlRefs, ctes: Set<string>, depth: number): void {
  if (depth > 64) throw new AiError('LIMIT', 'sql_query: the statement is nested too deeply');
  const local = new Set(ctes);
  for (const t of q.with?.tables ?? []) local.add(t.name.toLowerCase());
  for (const t of q.with?.tables ?? []) collectQuery(t.query, refs, local, depth + 1);
  const body = (b: QueryBody): void => {
    if (b.kind === 'compound') {
      body(b.left);
      body(b.right);
      return;
    }
    const source = (s: FromSource) => {
      if (s.kind === 'table') {
        if (!local.has(s.name.toLowerCase())) refs.tables.add(s.name);
      } else collectQuery(s.query, refs, local, depth + 1);
    };
    if (b.from) source(b.from);
    for (const j of b.joins) {
      source(j.source);
      if (j.on) collectExpr(j.on, refs, local, depth + 1);
    }
    for (const item of b.items) collectExpr(item.expr, refs, local, depth + 1);
    if (b.where) collectExpr(b.where, refs, local, depth + 1);
    for (const g of b.groupBy ?? []) collectExpr(g, refs, local, depth + 1);
    if (b.having) collectExpr(b.having, refs, local, depth + 1);
  };
  body(q.body);
  for (const o of q.orderBy ?? []) collectExpr(o.expr, refs, local, depth + 1);
  if (q.limit) collectExpr(q.limit, refs, local, depth + 1);
  if (q.offset) collectExpr(q.offset, refs, local, depth + 1);
}

function collectExpr(e: Expr, refs: SqlRefs, ctes: Set<string>, depth: number): void {
  if (depth > 256) throw new AiError('LIMIT', 'sql_query: the statement is nested too deeply');
  switch (e.kind) {
    case 'column':
      refs.columns.add(e.name.slice(e.name.lastIndexOf('.') + 1).toLowerCase());
      return;
    case 'star':
      refs.star = true;
      return;
    case 'in':
      collectExpr(e.operand, refs, ctes, depth + 1);
      for (const x of e.list ?? []) collectExpr(x, refs, ctes, depth + 1);
      if (e.query) collectQuery(e.query, refs, ctes, depth + 1);
      return;
    case 'exists':
    case 'subquery':
      collectQuery(e.query, refs, ctes, depth + 1);
      return;
    case 'call':
      for (const a of e.args) collectExpr(a, refs, ctes, depth + 1);
      return;
    case 'unary':
    case 'isnull':
      collectExpr(e.operand, refs, ctes, depth + 1);
      return;
    case 'binary':
      collectExpr(e.left, refs, ctes, depth + 1);
      collectExpr(e.right, refs, ctes, depth + 1);
      return;
    case 'between':
      collectExpr(e.operand, refs, ctes, depth + 1);
      collectExpr(e.low, refs, ctes, depth + 1);
      collectExpr(e.high, refs, ctes, depth + 1);
      return;
    case 'case':
      if (e.operand) collectExpr(e.operand, refs, ctes, depth + 1);
      for (const b of e.branches) {
        collectExpr(b.when, refs, ctes, depth + 1);
        collectExpr(b.then, refs, ctes, depth + 1);
      }
      if (e.otherwise) collectExpr(e.otherwise, refs, ctes, depth + 1);
      return;
    default:
      return;
  }
}

/**
 * Parse a statement and make sure it only reads: SELECT, WITH ... SELECT or EXPLAIN SELECT.
 * Returns what it refers to. Anything else (INSERT, UPDATE, DELETE, DDL, BEGIN, ...) is refused.
 */
export function readOnlyStatement(sql: string): { ast: ASTStatement; refs: SqlRefs } {
  if (typeof sql !== 'string' || !sql.trim()) throw new AiError('VALIDATION', 'sql_query: "sql" is required');
  if (sql.length > 100_000) throw new AiError('LIMIT', 'sql_query: the statement is longer than 100 000 characters');
  let ast: ASTStatement;
  try {
    ast = new SQLParser().parse(sql);
  } catch (err) {
    throw new AiError('VALIDATION', `sql_query: ${(err as Error).message}`);
  }
  if (!READ_TYPES.has(ast.type)) throw new AiError('REFUSED', `sql_query is read-only: ${ast.type.replace('_', ' ')} statements are refused (only SELECT, WITH ... SELECT and EXPLAIN)`);
  const refs: SqlRefs = { tables: new Set(), columns: new Set(), star: false };
  const statement = ast.type === 'EXPLAIN' ? ast.statement : (ast as SelectStatement | SelectQuery);
  if (statement.type === 'QUERY') collectQuery(statement, refs, new Set(), 0);
  else {
    const general = (statement as SelectStatement).query;
    if (general) collectQuery(general, refs, new Set(), 0);
    else {
      refs.tables.add(statement.tableName);
      for (const c of statement.columns) c === '*' ? (refs.star = true) : refs.columns.add(c.toLowerCase());
      for (const w of statement.where ?? []) refs.columns.add(w.column.toLowerCase());
    }
  }
  return { ast, refs };
}

const TOOL_SPECS: (ToolSpec & { write: boolean })[] = [
  {
    name: 'describe_schema',
    write: false,
    description: 'The structure of the database: tables and their columns, views, models (with relations), graph labels, properties and relations, search and vector indexes. Call this first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'find',
    write: false,
    description:
      'Rows of a table matching a filter. where: { column: value } or { column: { equals | not | in | notIn | gt | gte | lt | lte | contains | startsWith | endsWith: value } }, all must match. orderBy: "column" or "-column" (descending).',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'Table (or model) name' },
        where: { type: 'object', description: 'Filter' },
        orderBy: { type: 'string' },
        limit: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['table'],
      additionalProperties: false,
    },
  },
  {
    name: 'get',
    write: false,
    description: 'One row of a table by its primary key.',
    inputSchema: { type: 'object', properties: { table: { type: 'string' }, id: { type: ['string', 'number'] } }, required: ['table', 'id'], additionalProperties: false },
  },
  {
    name: 'search',
    write: false,
    description:
      'Search by text. For a table whose model has search/embed fields: mode "hybrid" (words and meaning, default), "semantic" (meaning) or "text" (words). With graph: true, searches indexed graph properties (labels optional). With index: a search index by name.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        table: { type: 'string' },
        index: { type: 'string' },
        graph: { type: 'boolean' },
        labels: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['hybrid', 'semantic', 'text'] },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'sql_query',
    write: false,
    description: 'Run one read-only SQL statement (SELECT, WITH ... SELECT, or EXPLAIN). Use ? placeholders with params. Writes are refused.',
    inputSchema: { type: 'object', properties: { sql: { type: 'string' }, params: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } } }, required: ['sql'], additionalProperties: false },
  },
  {
    name: 'graph_find',
    write: false,
    description:
      'Records of the property graph. labels: which labels. where: { property: value | { gt, gte, lt, lte, in, contains, startsWith, ... } }, nested label keys follow relationships ({ Company: { name: "Acme" } }), $or/$and/$not. orderBy: "prop" or "-prop".',
    inputSchema: {
      type: 'object',
      properties: { labels: { type: 'array', items: { type: 'string' } }, where: { type: 'object' }, orderBy: { type: 'string' }, limit: { type: 'integer', minimum: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: 'graph_neighbours',
    write: false,
    description: 'Records related to a graph record: type (relationship type), direction ("out" | "in" | "both"), depth (1 to 5).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer' }, type: { type: 'string' }, direction: { type: 'string', enum: ['out', 'in', 'both'] }, depth: { type: 'integer', minimum: 1, maximum: 5 }, limit: { type: 'integer', minimum: 1 } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'add',
    write: true,
    description: 'Add a row to a table (or model): data is { column: value }. Returns the new row.',
    inputSchema: { type: 'object', properties: { table: { type: 'string' }, data: { type: 'object' } }, required: ['table', 'data'], additionalProperties: false },
  },
  {
    name: 'set',
    write: true,
    description: 'Change one row by primary key: data is { column: newValue }. Returns the row.',
    inputSchema: { type: 'object', properties: { table: { type: 'string' }, id: { type: ['string', 'number'] }, data: { type: 'object' } }, required: ['table', 'id', 'data'], additionalProperties: false },
  },
  {
    name: 'remove',
    write: true,
    description: 'Remove one row by primary key.',
    inputSchema: { type: 'object', properties: { table: { type: 'string' }, id: { type: ['string', 'number'] } }, required: ['table', 'id'], additionalProperties: false },
  },
  {
    name: 'graph_push',
    write: true,
    description: 'Store JSON in the graph: nested objects become related records labelled by their key. Returns the records with their $id.',
    inputSchema: { type: 'object', properties: { label: { type: 'string' }, data: { type: 'object' } }, required: ['label', 'data'], additionalProperties: false },
  },
  {
    name: 'graph_link',
    write: true,
    description: 'Relate two graph records: from -[type]-> to, with optional properties on the relationship.',
    inputSchema: { type: 'object', properties: { from: { type: 'integer' }, to: { type: 'integer' }, type: { type: 'string' }, data: { type: 'object' } }, required: ['from', 'to', 'type'], additionalProperties: false },
  },
];

/** Names of the tools, read-only ones first */
export const TOOL_NAMES = TOOL_SPECS.map(t => t.name);

/** @internal Build the tool set for a database, a context and a scope */
export function createTools(db: Antopus, opts: ToolOptions = {}, bridge: SimpleBridge | null = null): ToolSet {
  const context = opts.context;
  const write = opts.write === true;
  const labels = opts.labels && opts.labels.length ? [...opts.labels] : null;
  const maxRows = Math.max(1, Math.min(1000, opts.maxRows ?? 50));
  const maxBytes = Math.max(1024, Math.min(4 * 1024 * 1024, opts.maxBytes ?? 64 * 1024));
  const graph = context === undefined ? db.graph : db.graph.as(context);
  const client = bridge ? bridge.client(context) : null;
  const secretCache = new Map<string, { at: number; cols: Set<string> }>();

  const modelOf = (table: string): ModelInfo | undefined => bridge?.models.find(m => m.table === table || m.name.toLowerCase() === table.toLowerCase());

  /** The table a name refers to, checked to be one the tools may use */
  const tableOf = async (name: string, tool: string): Promise<string> => {
    const model = modelOf(name);
    const table = model?.table ?? name;
    if (!NAME.test(table) || !userTable(table)) throw new AiError('REFUSED', `${tool}: "${name}" is not a table the tools can use`);
    const tables = await db.getTables();
    const views = (await db.getViews()).map(v => v.name);
    if (!tables.includes(table) && !views.includes(table)) throw new AiError('VALIDATION', `${tool}: there is no table "${name}" (see describe_schema)`);
    return table;
  };

  /** Columns holding encrypted values or password hashes: from the models, and from a sample of the values */
  const secretColumns = async (table: string): Promise<Set<string>> => {
    const cached = secretCache.get(table);
    if (cached && Date.now() - cached.at < 30_000) return cached.cols;
    const cols = new Set<string>();
    for (const f of modelOf(table)?.fields ?? []) if (f.secret) cols.add(f.name);
    const schema = await db.getTableSchema(table);
    if (schema) {
      for (const c of schema.columns) if (c.name.endsWith('__bidx')) cols.add(c.name);
      let n = 0;
      for await (const entry of schema.btree.scan()) {
        const row = (db as any).ormHost().executor.deserializeRow(schema, entry.value) as Record<string, unknown>;
        for (const [k, v] of Object.entries(row)) if (isEncryptedValue(v) || isPasswordHash(v)) cols.add(k);
        if (++n >= SECRET_SAMPLE) break;
      }
    }
    secretCache.set(table, { at: Date.now(), cols });
    return cols;
  };

  const cap = (rows: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => {
    let list = rows.slice(0, maxRows);
    let truncated = rows.length > list.length;
    const size = (l: unknown[]) => JSON.stringify({ rows: l, ...extra }).length;
    while (list.length > 1 && size(list) > maxBytes) {
      list = list.slice(0, Math.max(1, Math.floor(list.length / 2)));
      truncated = true;
    }
    if (list.length === 1 && size(list) > maxBytes) {
      const shorten = (v: unknown, d = 0): unknown =>
        typeof v === 'string' ? (v.length > 500 ? v.slice(0, 500) + '...' : v) : Array.isArray(v) ? v.slice(0, 50).map(x => shorten(x, d + 1)) : v && typeof v === 'object' && d < 8 ? Object.fromEntries(Object.entries(v).slice(0, 100).map(([k, x]) => [k, shorten(x, d + 1)])) : v;
      list = [shorten(list[0])];
      truncated = true;
      if (size(list) > maxBytes) list = [];
    }
    return { rows: list, count: list.length, ...(truncated ? { truncated: true } : {}), ...extra };
  };

  const inScope = (label: string, tool: string) => {
    if (labels && !labels.includes(label)) throw new AiError('REFUSED', `${tool}: label "${label}" is outside the allowed labels (${labels.join(', ')})`);
  };

  /** Labels a graph filter walks to (nested label keys) must be in scope too */
  const checkFilterLabels = async (where: unknown, tool: string) => {
    if (!labels || where === undefined) return;
    const known = new Set((await graph.labels()).map(l => l.label));
    const walk = (v: unknown, depth: number) => {
      if (!v || typeof v !== 'object' || depth > 32) return;
      if (Array.isArray(v)) return v.forEach(x => walk(x, depth + 1));
      for (const [k, x] of Object.entries(v)) {
        if (known.has(k) || (/^[A-Z]/.test(k) && x && typeof x === 'object' && !Array.isArray(x))) inScope(k, tool);
        walk(x, depth + 1);
      }
    };
    walk(where, 0);
  };

  const sqlWhere = async (table: string, where: Record<string, unknown> | undefined, secret: Set<string>, tool: string): Promise<{ sql: string; params: unknown[] }> => {
    if (!where || Object.keys(where).length === 0) return { sql: '', params: [] };
    const schema = await db.getTableSchema(table);
    const columns = new Set(schema?.columns.map(c => c.name) ?? []);
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const [col, cond] of Object.entries(where)) {
      if (!columns.has(col)) throw new AiError('VALIDATION', `${tool}: ${table} has no column ${col}`);
      if (secret.has(col)) throw new AiError('REFUSED', `${tool}: ${table}.${col} is encrypted or a password and cannot be filtered on`);
      const c = `${col}`;
      if (isScalar(cond)) {
        if (cond === null) parts.push(`${c} IS NULL`);
        else (parts.push(`${c} = ?`), params.push(cond));
        continue;
      }
      if (Array.isArray(cond)) {
        if (!cond.length || !cond.every(isScalar)) throw new AiError('VALIDATION', `${tool}: ${col}: a list must hold plain values`);
        parts.push(`${c} IN (${cond.map(() => '?').join(', ')})`);
        params.push(...cond);
        continue;
      }
      for (const [op, v] of Object.entries(cond as Record<string, unknown>)) {
        if (!OPS.has(op)) throw new AiError('VALIDATION', `${tool}: unknown operator "${op}" (use ${[...OPS].join(', ')})`);
        if (op === 'in' || op === 'notIn') {
          if (!Array.isArray(v) || !v.length || !v.every(isScalar)) throw new AiError('VALIDATION', `${tool}: ${col}.${op} takes a list of plain values`);
          parts.push(`${op === 'notIn' ? 'NOT ' : ''}${c} IN (${v.map(() => '?').join(', ')})`);
          params.push(...v);
          continue;
        }
        if (!isScalar(v)) throw new AiError('VALIDATION', `${tool}: ${col}.${op} takes a plain value`);
        if (op === 'equals') v === null ? parts.push(`${c} IS NULL`) : (parts.push(`${c} = ?`), params.push(v));
        else if (op === 'not') v === null ? parts.push(`${c} IS NOT NULL`) : (parts.push(`${c} != ?`), params.push(v));
        else if (op === 'contains' || op === 'startsWith' || op === 'endsWith') {
          parts.push(`${c} LIKE ?`);
          params.push(`${op === 'startsWith' ? '' : '%'}${String(v)}${op === 'endsWith' ? '' : '%'}`);
        } else {
          parts.push(`${c} ${{ gt: '>', gte: '>=', lt: '<', lte: '<=' }[op]} ?`);
          params.push(v);
        }
      }
    }
    return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
  };

  const pkOf = async (table: string): Promise<string> => {
    const schema = await db.getTableSchema(table);
    if (!schema) throw new AiError('VALIDATION', `There is no table ${table}`);
    return schema.primaryKeyCol;
  };

  const idValue = (id: unknown, tool: string): string | number => {
    if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
    if (typeof id === 'string' && id.length > 0 && id.length <= 512) return /^\d{1,15}$/.test(id) ? Number(id) : id;
    throw new AiError('VALIDATION', `${tool}: "id" must be a whole number or a string`);
  };

  const refuseSecretWrite = async (table: string, data: Record<string, unknown>, tool: string) => {
    const secret = await secretColumns(table);
    for (const k of Object.keys(data)) {
      if (secret.has(k) || k.endsWith('__bidx')) throw new AiError('REFUSED', `${tool}: ${table}.${k} is encrypted or a password and cannot be written through tools`);
    }
  };

  const describe = async (): Promise<unknown> => {
    const tables: unknown[] = [];
    for (const name of await db.getTables()) {
      if (!userTable(name)) continue;
      const schema = await db.getTableSchema(name);
      if (!schema) continue;
      const secret = await secretColumns(name);
      tables.push({
        name,
        primaryKey: schema.primaryKeyCol,
        columns: schema.columns.filter(c => !c.name.endsWith('__bidx')).map(c => ({ name: c.name, type: c.type, ...(secret.has(c.name) ? { hidden: true } : {}) })),
      });
    }
    const views = (await db.getViews()).map(v => ({ name: v.name, sql: v.sql }));
    const models = bridge?.models.map(m => ({
      name: m.name,
      table: m.table,
      fields: m.fields.map(f => ({ name: f.name, kind: f.kind, ...(f.optional ? { optional: true } : {}), ...(f.secret ? { hidden: true } : {}), ...(f.search ? { search: true } : {}), ...(f.embed ? { embed: true } : {}) })),
      relations: m.relations,
    }));
    let graphInfo: unknown = null;
    if ((await db.getTables()).includes('_antopus_graph_records')) {
      const keep = (l: string) => !labels || labels.includes(l);
      graphInfo = {
        labels: (await graph.labels()).filter(l => keep(l.label)),
        properties: (await graph.properties()).filter(p => keep(p.label)),
        relations: (await graph.relations()).filter(r => keep(r.from) && keep(r.to)),
        ...(labels ? { scope: labels } : {}),
      };
    }
    const searchIndexes = (await db.search.listIndexes()).filter(i => !i.name.startsWith('antopus-g-')).map(i => ({ name: i.name, source: i.source, fields: Object.keys(i.mappings) }));
    let vectorIndexes: unknown[] = [];
    if ((await db.getTables()).includes('_antopus_vectors')) vectorIndexes = (await db.ai.status()).indexes.map(i => ({ name: i.name, model: i.model, vectors: i.vectors, pending: i.pending, ...(i.blocked ? { blocked: true } : {}) }));
    return { tables, views, ...(models ? { models } : {}), graph: graphInfo, searchIndexes, vectorIndexes, writable: write };
  };

  const run = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (name) {
      case 'describe_schema':
        return describe();

      case 'find': {
        const table = await tableOf(str(args, 'table', name)!, name);
        const where = obj(args, 'where', name);
        const limit = int(args, 'limit', name, maxRows, maxRows, 1);
        const offset = int(args, 'offset', name, 0, 1_000_000);
        const orderBy = str(args, 'orderBy', name, false);
        const secret = await secretColumns(table);
        const model = modelOf(table);
        if (orderBy !== undefined) {
          const col = orderBy.replace(/^-/, '');
          if (!NAME.test(col)) throw new AiError('VALIDATION', `${name}: orderBy must be a column name`);
          if (secret.has(col)) throw new AiError('REFUSED', `${name}: ${table}.${col} is encrypted or a password and cannot be sorted on`);
        }
        if (where) for (const k of Object.keys(where)) if (secret.has(k) || k.endsWith('__bidx')) throw new AiError('REFUSED', `${name}: ${table}.${k} is encrypted or a password and cannot be filtered on`);
        if (model && client) {
          const rows = await client[lowerFirst(model.name)].find(where ?? {}, { limit: limit + 1, skip: offset, ...(orderBy ? { sort: [orderBy] } : {}) });
          return cap(rows.map((r: unknown) => clean(r, secret)), rows.length > limit ? { more: true } : {});
        }
        const w = await sqlWhere(table, where, secret, name);
        let sql = `SELECT * FROM ${table}${w.sql}`;
        if (orderBy) sql += ` ORDER BY ${orderBy.replace(/^-/, '')} ${orderBy.startsWith('-') ? 'DESC' : 'ASC'}`;
        sql += ` LIMIT ${limit + 1}${offset ? ` OFFSET ${offset}` : ''}`;
        const rows = (await db.query(sql, w.params as any[], context)).rows;
        return cap(rows.slice(0, limit).map(r => clean(r, secret)), rows.length > limit ? { more: true } : {});
      }

      case 'get': {
        const table = await tableOf(str(args, 'table', name)!, name);
        const id = idValue(args.id, name);
        const secret = await secretColumns(table);
        const model = modelOf(table);
        if (model && client) {
          const row = await client[lowerFirst(model.name)].first({ [model.pk]: id });
          return { row: row ? clean(row, secret) : null };
        }
        const pk = await pkOf(table);
        const row = (await db.query(`SELECT * FROM ${table} WHERE ${pk} = ?`, [id], context)).rows[0];
        return { row: row ? clean(row, secret) : null };
      }

      case 'search': {
        const query = str(args, 'query', name)!;
        const limit = int(args, 'limit', name, 10, maxRows, 1);
        const mode = args.mode === undefined ? undefined : String(args.mode);
        if (mode !== undefined && !['hybrid', 'semantic', 'text'].includes(mode)) throw new AiError('VALIDATION', `${name}: mode must be hybrid, semantic or text`);
        if (args.graph === true) {
          const wanted = Array.isArray(args.labels) ? args.labels.map(String) : null;
          if (wanted) wanted.forEach(l => inScope(l, name));
          const scope = wanted ?? labels ?? undefined;
          const hits = await graph.search({ query, limit, ...(scope ? { labels: scope } : {}), ...(mode ? { mode: mode as any } : {}) });
          return cap(hits.map(h => clean(h, null)));
        }
        const indexName = str(args, 'index', name, false);
        if (indexName !== undefined) {
          if (indexName.startsWith('antopus-g-')) throw new AiError('REFUSED', `${name}: index "${indexName}" is internal; use graph: true`);
          const index = await db.search.getIndex(indexName);
          if (!index) throw new AiError('VALIDATION', `${name}: there is no search index "${indexName}"`);
          const source = index.source;
          const res = await index.search({ query: { simple_query_string: { query } }, size: limit, _source: !source });
          if (source && 'table' in source) {
            const table = await tableOf(source.table, name);
            const secret = await secretColumns(table);
            const pk = await pkOf(table);
            const ids = res.hits.hits.map(h => idValue(h._id, name));
            if (!ids.length) return cap([]);
            const rows = (await db.query(`SELECT * FROM ${table} WHERE ${pk} IN (${ids.map(() => '?').join(', ')})`, ids, context)).rows;
            const byId = new Map(rows.map(r => [String(r[pk]), r]));
            return cap(res.hits.hits.filter(h => byId.has(h._id)).map(h => ({ ...(clean(byId.get(h._id), secret) as object), _score: h._score })));
          }
          if (source) throw new AiError('REFUSED', `${name}: index "${indexName}" follows a collection; use find on "_doc_${(source as { collection: string }).collection}"`);
          return cap(res.hits.hits.map(h => ({ _id: h._id, _score: h._score, ...(clean(h._source, null) as object) })));
        }
        const tableName = str(args, 'table', name, false);
        if (tableName === undefined) throw new AiError('VALIDATION', `${name}: give table, index, or graph: true`);
        const table = await tableOf(tableName, name);
        const model = modelOf(table);
        if (!model || !client) throw new AiError('VALIDATION', `${name}: "${tableName}" is not a model with search fields; use index or find`);
        const secret = await secretColumns(table);
        const hits = await client[lowerFirst(model.name)].search(query, { limit, ...(mode ? { mode } : {}) });
        return cap(hits.map((h: unknown) => clean(h, secret)));
      }

      case 'sql_query': {
        const sql = str(args, 'sql', name)!;
        const params = args.params === undefined ? [] : args.params;
        if (!Array.isArray(params) || params.length > 1000 || !params.every(isScalar)) throw new AiError('VALIDATION', `${name}: params must be a list of plain values`);
        const { refs } = readOnlyStatement(sql);
        const views = new Set((await db.getViews()).map(v => v.name.toLowerCase()));
        const tables = new Map((await db.getTables()).map(t => [t.toLowerCase(), t]));
        const secret = new Set<string>();
        for (const t of refs.tables) {
          const real = tables.get(t.toLowerCase());
          if (!real && views.has(t.toLowerCase())) continue;
          if (!userTable(t) || (real && !userTable(real))) throw new AiError('REFUSED', `${name}: table "${t}" is internal and cannot be read with SQL`);
          if (real) for (const c of await secretColumns(real)) secret.add(c.toLowerCase());
        }
        for (const c of refs.columns) {
          if (secret.has(c) || c.endsWith('__bidx')) throw new AiError('REFUSED', `${name}: column "${c}" is encrypted or a password and cannot be used in a query`);
        }
        const res = await db.query(sql, params as any[], context);
        const rows = res.rows.map(r => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(r)) if (!secret.has(k.toLowerCase()) && !k.endsWith('__bidx')) out[k] = clean(v, null);
          return out;
        });
        return cap(rows);
      }

      case 'graph_find': {
        const wanted = Array.isArray(args.labels) ? args.labels.map(String) : args.labels === undefined ? null : (() => {
          throw new AiError('VALIDATION', `${name}: labels must be a list of strings`);
        })();
        if (wanted) wanted.forEach(l => inScope(l, name));
        const where = obj(args, 'where', name);
        await checkFilterLabels(where, name);
        const limit = int(args, 'limit', name, maxRows, maxRows, 1);
        const orderBy = str(args, 'orderBy', name, false);
        const scope = wanted ?? labels;
        const rows = await graph.find({ ...(scope ? { labels: scope } : {}), ...(where ? { where: where as any } : {}), ...(orderBy ? { orderBy } : {}), limit: limit + 1 });
        return cap(rows.slice(0, limit).map(r => clean(r, null)), rows.length > limit ? { more: true } : {});
      }

      case 'graph_neighbours': {
        const id = int(args, 'id', name, -1, Number.MAX_SAFE_INTEGER, 1);
        const root = await graph.get(id);
        if (!root) throw new AiError('VALIDATION', `${name}: no record with id ${id}`);
        inScope(root.$label, name);
        const depth = int(args, 'depth', name, 1, 5, 1);
        const limit = int(args, 'limit', name, maxRows, maxRows, 1);
        const type = str(args, 'type', name, false);
        const direction = args.direction === undefined ? undefined : String(args.direction);
        if (direction !== undefined && !['out', 'in', 'both'].includes(direction)) throw new AiError('VALIDATION', `${name}: direction must be out, in or both`);
        const found = await graph.neighbours(id, { depth, ...(type ? { type } : {}), ...(direction ? { direction: direction as any } : {}), ...(labels ? { labels } : {}), limit });
        return cap(found.map(n => clean({ ...n.record, $depth: n.depth, $via: n.edge.type }, null)));
      }

      case 'add': {
        const table = await tableOf(str(args, 'table', name)!, name);
        const data = obj(args, 'data', name);
        if (!data || Object.keys(data).length === 0) throw new AiError('VALIDATION', `${name}: "data" must be a non-empty object`);
        await refuseSecretWrite(table, data, name);
        const model = modelOf(table);
        const secret = await secretColumns(table);
        if (model && client) return { row: clean(await client[lowerFirst(model.name)].add(data), secret) };
        const schema = await db.getTableSchema(table);
        const cols = Object.keys(data);
        for (const c of cols) {
          if (!schema?.columns.some(x => x.name === c)) throw new AiError('VALIDATION', `${name}: ${table} has no column ${c}`);
          if (!isScalar(data[c]) && (typeof data[c] !== 'object' || data[c] === null)) throw new AiError('VALIDATION', `${name}: ${c} must be a plain value or JSON`);
        }
        const pk = schema!.primaryKeyCol;
        const res = await db.query(`INSERT INTO ${table} (${cols.map(c => `${c}`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`, cols.map(c => data[c]) as any[], context);
        const row = res.rows[0] ?? (res.insertId !== undefined ? (await db.query(`SELECT * FROM ${table} WHERE ${pk} = ?`, [res.insertId], context)).rows[0] : null);
        return { row: row ? clean(row, secret) : null };
      }

      case 'set': {
        const table = await tableOf(str(args, 'table', name)!, name);
        const id = idValue(args.id, name);
        const data = obj(args, 'data', name);
        if (!data || Object.keys(data).length === 0) throw new AiError('VALIDATION', `${name}: "data" must be a non-empty object`);
        await refuseSecretWrite(table, data, name);
        const model = modelOf(table);
        const secret = await secretColumns(table);
        if (model && client) return { row: clean(await client[lowerFirst(model.name)].set(id, data), secret) };
        const schema = await db.getTableSchema(table);
        const pk = schema!.primaryKeyCol;
        const cols = Object.keys(data);
        for (const c of cols) {
          if (!schema?.columns.some(x => x.name === c)) throw new AiError('VALIDATION', `${name}: ${table} has no column ${c}`);
          if (c === pk) throw new AiError('VALIDATION', `${name}: the primary key cannot change`);
        }
        const res = await db.query(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE ${pk} = ?`, [...cols.map(c => data[c]), id] as any[], context);
        if (!res.rowCount) throw new AiError('VALIDATION', `${name}: no row of ${table} with ${pk} ${JSON.stringify(id)} (or it is not visible)`);
        const row = (await db.query(`SELECT * FROM ${table} WHERE ${pk} = ?`, [id], context)).rows[0];
        return { row: row ? clean(row, secret) : null };
      }

      case 'remove': {
        const table = await tableOf(str(args, 'table', name)!, name);
        const id = idValue(args.id, name);
        const model = modelOf(table);
        if (model && client) {
          await client[lowerFirst(model.name)].remove(id);
          return { removed: 1 };
        }
        const pk = await pkOf(table);
        const res = await db.query(`DELETE FROM ${table} WHERE ${pk} = ?`, [id], context);
        return { removed: res.rowCount ?? 0 };
      }

      case 'graph_push': {
        const label = str(args, 'label', name)!;
        inScope(label, name);
        const data = obj(args, 'data', name);
        if (!data) throw new AiError('VALIDATION', `${name}: "data" must be an object`);
        // Nested objects become records labelled by their key: those labels must be in scope too
        const walk = (v: Record<string, unknown>, depth: number) => {
          if (depth > 64) return;
          for (const [k, x] of Object.entries(v)) {
            if (x && typeof x === 'object' && !Array.isArray(x)) {
              inScope(k, name);
              walk(x as Record<string, unknown>, depth + 1);
            } else if (Array.isArray(x) && x.some(e => e && typeof e === 'object' && !Array.isArray(e))) {
              inScope(k, name);
              for (const e of x) if (e && typeof e === 'object' && !Array.isArray(e)) walk(e as Record<string, unknown>, depth + 1);
            }
          }
        };
        walk(data, 0);
        return { record: clean(await graph.push(label, data), null) };
      }

      case 'graph_link': {
        const from = int(args, 'from', name, -1, Number.MAX_SAFE_INTEGER, 1);
        const to = int(args, 'to', name, -1, Number.MAX_SAFE_INTEGER, 1);
        const type = str(args, 'type', name)!;
        const data = obj(args, 'data', name);
        for (const id of [from, to]) {
          const r = await graph.get(id);
          if (!r) throw new AiError('VALIDATION', `${name}: no record with id ${id}`);
          inScope(r.$label, name);
        }
        return { edge: await graph.link(from, to, type, data) };
      }
    }
    throw new AiError('VALIDATION', `Unknown tool "${name}"`);
  };

  return {
    specs: () => TOOL_SPECS.filter(t => write || !t.write).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    describe,
    async call(name: string, rawArgs: unknown): Promise<ToolResult> {
      try {
        if (typeof name !== 'string' || !TOOL_NAMES.includes(name)) throw new AiError('VALIDATION', `Unknown tool "${String(name).slice(0, 80)}" (tools: ${TOOL_SPECS.filter(t => write || !t.write).map(t => t.name).join(', ')})`);
        const spec = TOOL_SPECS.find(t => t.name === name)!;
        if (spec.write && !write) throw new AiError('REFUSED', `${name} changes data, and this session is read-only`);
        const args = checkArguments(rawArgs, name);
        const allowed = Object.keys((spec.inputSchema as { properties: object }).properties);
        for (const k of Object.keys(args)) if (!allowed.includes(k)) throw new AiError('VALIDATION', `${name}: unknown argument "${k}" (use ${allowed.join(', ') || 'none'})`);
        return { ok: true, result: await run(name, args) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message.length > 2000 ? message.slice(0, 2000) + '...' : message };
      }
    },
  };
}

function lowerFirst(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}
