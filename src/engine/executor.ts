import * as crypto from 'node:crypto';
import { Catalog, TableIndex, TableSchema } from './catalog.js';
import { RecordCodec, Value } from '../storage/record.js';
import { BTreeKey } from '../btree/btree.js';
import {
  ASTStatement,
  CreateIndexStatement,
  CreateTableStatement,
  InsertStatement,
  SelectStatement,
  UpdateStatement,
  DeleteStatement,
  WhereClause,
  Expr,
  SelectItem,
  AGGREGATE_FUNCTIONS,
  containsAggregate,
} from '../parser/sql.js';
import { RLSEngine } from '../rls/rls.js';
import type { TransactionManager } from '../storage/transactions.js';

export interface QueryResult<T = Record<string, any>> {
  rows: T[];
  rowCount: number;
  insertId?: number | string;
}

type Row = Record<string, any>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const NUMERIC_TYPES = new Set(['INTEGER', 'INT', 'REAL', 'FLOAT', 'DOUBLE', 'NUMERIC', 'BIGINT']);

function extractJsonPath(obj: any, path: string): any {
  if (!obj || typeof obj !== 'object') return null;
  // e.g. "$.user.name" or "$.role"
  const clean = path.replace(/^\$\.?/, '');
  const parts = clean.split('.');
  let curr = obj;
  for (const p of parts) {
    if (curr === null || typeof curr !== 'object') return null;
    // Never traverse the prototype chain: $.__proto__, $.constructor, $.prototype and any
    // non-own key resolve to null (correct JSON-path semantics; blocks prototype traversal).
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') return null;
    if (!Object.prototype.hasOwnProperty.call(curr, p)) return null;
    curr = (curr as any)[p];
  }
  return curr;
}

const nullish = (v: unknown) => v === null || v === undefined;
const str = (v: unknown) => (v instanceof Uint8Array ? textDecoder.decode(v) : String(v));

/** Scalar SQL functions (NULL in, NULL out unless noted) */
const SCALAR_FUNCTIONS: Record<string, (...args: any[]) => any> = {
  LOWER: s => (nullish(s) ? null : str(s).toLowerCase()),
  UPPER: s => (nullish(s) ? null : str(s).toUpperCase()),
  LENGTH: s => (nullish(s) ? null : s instanceof Uint8Array ? s.byteLength : str(s).length),
  TRIM: s => (nullish(s) ? null : str(s).trim()),
  LTRIM: s => (nullish(s) ? null : str(s).trimStart()),
  RTRIM: s => (nullish(s) ? null : str(s).trimEnd()),
  ABS: x => (nullish(x) ? null : Math.abs(Number(x))),
  ROUND: (x, digits = 0) => {
    if (nullish(x)) return null;
    const f = 10 ** Number(digits);
    return Math.round(Number(x) * f) / f;
  },
  COALESCE: (...args) => args.find(v => !nullish(v)) ?? null,
  IFNULL: (a, b) => (nullish(a) ? b ?? null : a),
  NULLIF: (a, b) => (a == b ? null : a),
  SUBSTR: (s, start, length) => {
    if (nullish(s) || nullish(start)) return null;
    const text = str(s);
    // 1-based like SQL; a negative start counts from the end
    const n = Number(start);
    const from = n > 0 ? n - 1 : n < 0 ? Math.max(text.length + n, 0) : 0;
    return length === undefined ? text.slice(from) : text.slice(from, from + Math.max(Number(length), 0));
  },
  REPLACE: (s, find, replacement) => (nullish(s) || nullish(find) ? null : str(s).split(str(find)).join(nullish(replacement) ? '' : str(replacement))),
  INSTR: (s, find) => (nullish(s) || nullish(find) ? null : str(s).indexOf(str(find)) + 1),
  JSON_EXTRACT: (value, path) => {
    if (nullish(value) || nullish(path)) return null;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return null;
      }
    }
    return extractJsonPath(value, String(path)) ?? null;
  },
};
SCALAR_FUNCTIONS.SUBSTRING = SCALAR_FUNCTIONS.SUBSTR;

function callScalar(name: string, args: any[]): any {
  const fn = SCALAR_FUNCTIONS[name];
  if (!fn) {
    if (AGGREGATE_FUNCTIONS.has(name)) throw new Error(`Aggregate function ${name}() is not allowed here`);
    throw new Error(`Unknown function ${name}()`);
  }
  return fn(...args);
}

/** Value of an expression for one row (no aggregates) */
function evalExpr(expr: Expr, row: Row): any {
  switch (expr.kind) {
    case 'column':
      return row[expr.name];
    case 'literal':
      return expr.value;
    case 'star':
      throw new Error('* is only allowed in COUNT(*)');
    case 'call':
      return callScalar(expr.name, expr.args.map(a => evalExpr(a, row)));
  }
}

/** Replace '?' placeholders in an expression with parameters, in reading order */
function bindExpr(expr: Expr, params: any[], start: number): { expr: Expr; next: number } {
  if (expr.kind === 'literal' && expr.value === '?') return { expr: { kind: 'literal', value: params[start] }, next: start + 1 };
  if (expr.kind !== 'call') return { expr, next: start };
  let next = start;
  const args = expr.args.map(a => {
    const bound = bindExpr(a, params, next);
    next = bound.next;
    return bound.expr;
  });
  return { expr: { ...expr, args }, next };
}

/**
 * SQL LIKE matching, case-insensitive: `%` matches any sequence, `_` any single
 * character, everything else literal. A linear greedy matcher (not a regex), so a
 * pattern full of `%` wildcards can never cause catastrophic backtracking (ReDoS) —
 * the previous `%`→`.*` regex went exponential (8 wildcards ≈ 4 s, freezing the engine).
 */
function likeMatch(value: string, pattern: string): boolean {
  const s = value.toLowerCase();
  const p = pattern.toLowerCase();
  const n = s.length, m = p.length;
  let i = 0, j = 0, star = -1, mark = 0;
  while (i < n) {
    if (j < m && (p[j] === '_' || p[j] === s[i])) { i++; j++; }
    else if (j < m && p[j] === '%') { star = j++; mark = i; }
    else if (star !== -1) { j = star + 1; i = ++mark; }
    else return false;
  }
  while (j < m && p[j] === '%') j++;
  return j === m;
}

function matchesWhere(row: Row, whereClauses: WhereClause[]): boolean {
  for (const clause of whereClauses) {
    let val = clause.expr ? evalExpr(clause.expr, row) : row[clause.column];
    if (clause.isJsonExtract && clause.jsonPath) {
      val = extractJsonPath(val, clause.jsonPath);
    }

    const expected = clause.valueExpr ? evalExpr(clause.valueExpr, row) : clause.value;

    switch (clause.operator) {
      case '=':
        if (val != expected) return false;
        break;
      case '!=':
        if (val == expected) return false;
        break;
      case '<':
        if (!(val < expected)) return false;
        break;
      case '<=':
        if (!(val <= expected)) return false;
        break;
      case '>':
        if (!(val > expected)) return false;
        break;
      case '>=':
        if (!(val >= expected)) return false;
        break;
      case 'LIKE': {
        if (nullish(val) || nullish(expected)) return false;
        if (!likeMatch(str(val), str(expected))) return false;
        break;
      }
      default:
        return false;
    }
  }
  return true;
}

/** SQL sort order: NULL first, then numbers, then text, then everything else */
function compareValues(a: any, b: any): number {
  const rank = (v: any) => (nullish(v) ? 0 : typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean' ? 1 : typeof v === 'string' ? 2 : 3);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return Number(a) - Number(b);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------- Aggregates ----------

type Call = Expr & { kind: 'call' };

interface Accumulator {
  count: number;
  sum: number;
  best: any;
  parts: string[];
  seen?: Set<string>;
}

function accumulate(call: Call, acc: Accumulator, row: Row): void {
  const arg = call.args[0];
  if (!arg) throw new Error(`${call.name}() needs an argument`);
  if (arg.kind === 'star') {
    acc.count++;
    return;
  }
  const v = evalExpr(arg, row);
  if (nullish(v)) return;
  if (acc.seen) {
    const key = typeof v === 'string' ? 's' + v : JSON.stringify(v);
    if (acc.seen.has(key)) return;
    acc.seen.add(key);
  }
  acc.count++;
  switch (call.name) {
    case 'SUM':
    case 'AVG':
    case 'TOTAL': {
      const n = Number(v);
      if (Number.isFinite(n)) acc.sum += n;
      break;
    }
    case 'MIN':
      if (acc.best === undefined || compareValues(v, acc.best) < 0) acc.best = v;
      break;
    case 'MAX':
      if (acc.best === undefined || compareValues(v, acc.best) > 0) acc.best = v;
      break;
    case 'GROUP_CONCAT':
      acc.parts.push(str(v));
      break;
  }
}

function finishAggregate(call: Call, acc: Accumulator): any {
  switch (call.name) {
    case 'COUNT':
      return acc.count;
    case 'SUM':
      return acc.count ? acc.sum : null;
    case 'TOTAL':
      return acc.sum;
    case 'AVG':
      return acc.count ? acc.sum / acc.count : null;
    case 'MIN':
    case 'MAX':
      return acc.best ?? null;
    case 'GROUP_CONCAT': {
      const sep = call.args[1]?.kind === 'literal' ? String(call.args[1].value) : ',';
      return acc.parts.length ? acc.parts.join(sep) : null;
    }
  }
  throw new Error(`Unknown aggregate ${call.name}()`);
}

function collectAggregates(expr: Expr, out: Call[]): void {
  if (expr.kind !== 'call') return;
  if (AGGREGATE_FUNCTIONS.has(expr.name)) {
    if (expr.args.some(containsAggregate)) throw new Error('Aggregate functions cannot be nested');
    out.push(expr);
  } else {
    for (const a of expr.args) collectAggregates(a, out);
  }
}

interface Group {
  first: Row;
  accs: Map<Expr, Accumulator>;
}

function evalGroupExpr(expr: Expr, group: Group): any {
  switch (expr.kind) {
    case 'column':
      return group.first[expr.name] ?? null;
    case 'literal':
      return expr.value;
    case 'star':
      throw new Error('* is only allowed in COUNT(*)');
    case 'call': {
      const acc = group.accs.get(expr);
      if (acc) return finishAggregate(expr, acc);
      return callScalar(expr.name, expr.args.map(a => evalGroupExpr(a, group)));
    }
  }
}

/**
 * Keep the `wanted` best rows by cmp. Memory stays bounded: once the buffer is twice as big as
 * needed it is sorted and cut back.
 */
async function topRows(rows: AsyncIterable<Row> | Iterable<Row>, cmp: (a: Row, b: Row) => number, wanted: number): Promise<Row[]> {
  const out: Row[] = [];
  if (wanted <= 0) return out;
  for await (const row of rows) {
    out.push(row);
    if (out.length > wanted * 2 + 64) {
      out.sort(cmp);
      out.length = wanted;
    }
  }
  out.sort(cmp);
  if (out.length > wanted) out.length = wanted;
  return out;
}

const INTEGER_TYPES = new Set(['INTEGER', 'INT', 'BIGINT']);

/** Order-preserving text for a number, so comparing the strings sorts the numbers */
function sortableNumber(n: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, n === 0 ? 0 : n);
  let hi = view.getUint32(0);
  let lo = view.getUint32(4);
  if (hi & 0x80000000) {
    hi = ~hi >>> 0;
    lo = ~lo >>> 0;
  } else {
    hi = (hi | 0x80000000) >>> 0;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Thrown when an index turns out not to hold its values in order (hashed long values) */
const UNORDERED = Symbol('unordered');

/**
 * Non-unique index entries are keyed "<value>\0<primary key>" so many rows can share a value;
 * an equality lookup scans the "<value>\0" prefix. Values are tagged by type and escaped so
 * they never contain the separator. Very long values are hashed (lookups re-check the row).
 */
function indexValuePart(value: unknown, sortable = false): string {
  let s: string;
  if (sortable && typeof value === 'number') s = 'N' + sortableNumber(value);
  else if (sortable && typeof value === 'bigint' && Number.isSafeInteger(Number(value))) s = 'N' + sortableNumber(Number(value));
  else if (typeof value === 'number') s = 'n' + String(value);
  else if (typeof value === 'boolean') s = 'b' + (value ? '1' : '0');
  else if (typeof value === 'bigint') s = 'n' + value.toString();
  else if (typeof value === 'string') s = 's' + value;
  else s = 'j' + JSON.stringify(value);
  s = s.replace(/\u0001/g, '\u0001\u0002').replace(/\u0000/g, '\u0001\u0001');
  return s.length > 400 ? 'h' + crypto.createHash('sha256').update(s).digest('hex') : s;
}

/**
 * Indexes created by this version store numbers order-preserving ("sortable"), so ORDER BY can
 * walk them; older indexes keep their original encoding.
 */
function nonUniqueEntryKey(value: unknown, pk: unknown, sortable = false): string {
  return indexValuePart(value, sortable) + '\u0000' + indexValuePart(pk, sortable);
}

/** Planned way of finding the rows a WHERE clause can match */
interface RowSource {
  rows: AsyncIterable<Row>;
  /** Rows arrive in primary-key order of the requested direction */
  pkOrdered: boolean;
}

/** Called after a row is written: (null, row) insert, (old, new) update, (old, null) delete */
export type RowListener = (oldRow: Row | null, newRow: Row | null) => Promise<void>;

export class QueryExecutor {
  private catalog: Catalog;
  private rls: RLSEngine;
  private listeners = new Map<string, Set<RowListener>>();

  /**
   * @param ready resolves once the database (including anything listening for row changes)
   *        is initialized; every statement waits for it so no change goes unnoticed
   */
  constructor(
    catalog: Catalog,
    rls: RLSEngine,
    private ready: () => Promise<void> = async () => {},
    private txm: TransactionManager | null = null,
    /** Runs a read so it sees one consistent state even if another process writes meanwhile */
    private consistentRead: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()
  ) {
    this.catalog = catalog;
    this.rls = rls;
  }

  /** Run a write all-or-nothing: in the caller's transaction, or in its own */
  transact<T>(fn: () => Promise<T>): Promise<T> {
    return this.txm ? this.txm.transact(fn) : fn();
  }

  /** Get notified of every row change in a table (used to keep search indexes in sync) */
  addRowListener(tableName: string, listener: RowListener): () => void {
    const set = this.listeners.get(tableName) ?? new Set<RowListener>();
    set.add(listener);
    this.listeners.set(tableName, set);
    return () => set.delete(listener);
  }

  private async notify(table: TableSchema, oldRow: Row | null, newRow: Row | null): Promise<void> {
    const set = this.listeners.get(table.name);
    if (!set || set.size === 0) return;
    const full = (row: Row | null) => (row ? Object.fromEntries(table.columns.map(c => [c.name, row[c.name] ?? null])) : null);
    for (const listener of set) await listener(full(oldRow), full(newRow));
  }

  async execute(stmt: ASTStatement, params: any[] = [], securityContext?: any): Promise<QueryResult> {
    await this.ready();
    await this.catalog.init();
    const empty: QueryResult = { rows: [], rowCount: 0 };
    switch (stmt.type) {
      case 'SELECT':
        return this.consistentRead(() => this.executeSelect(stmt, params, securityContext));
      case 'BEGIN':
        await this.requireTxm().begin();
        return empty;
      case 'COMMIT':
        await this.requireTxm().commit();
        return empty;
      case 'ROLLBACK':
        await this.requireTxm().rollback();
        return empty;
    }
    // Every write statement is all-or-nothing, including index and search index updates
    return this.transact(async () => {
      switch (stmt.type) {
        case 'CREATE_TABLE':
          return this.executeCreateTable(stmt);
        case 'CREATE_INDEX':
          return this.executeCreateIndex(stmt);
        case 'INSERT':
          return this.executeInsert(stmt, params, securityContext);
        case 'UPDATE':
          return this.executeUpdate(stmt, params, securityContext);
        case 'DELETE':
          return this.executeDelete(stmt, params, securityContext);
        case 'DROP_TABLE':
          return this.executeDropTable(stmt);
        default:
          throw new Error(`Unsupported statement type: ${(stmt as any).type}`);
      }
    });
  }

  private requireTxm(): TransactionManager {
    if (!this.txm) throw new Error('Transactions are not available');
    return this.txm;
  }

  private async executeCreateTable(stmt: CreateTableStatement): Promise<QueryResult> {
    const existing = this.catalog.getTable(stmt.tableName);
    if (existing) {
      if (stmt.ifNotExists) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Table ${stmt.tableName} already exists`);
    }

    await this.catalog.createTable(stmt.tableName, stmt.columns);
    return { rows: [], rowCount: 0 };
  }

  private async executeCreateIndex(stmt: CreateIndexStatement): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);
    const existing = table.indexes.get(stmt.column);
    if (existing && stmt.ifNotExists && existing.name === stmt.indexName) {
      return { rows: [], rowCount: 0 };
    }
    if (stmt.column === table.primaryKeyCol) {
      throw new Error(`"${stmt.column}" is the primary key and is already indexed`);
    }

    const index = await this.catalog.addIndex(table.name, stmt.indexName, stmt.column, !!stmt.isUnique);
    try {
      // Fill the new index from the existing rows
      for await (const entry of table.btree.scan()) {
        const row = this.deserializeRow(table, entry.value);
        const pk = row[table.primaryKeyCol];
        if (index.isUnique) {
          const val = row[stmt.column];
          if (val !== null && val !== undefined && (await index.btree.get(this.indexKey(table, stmt.column, val) as BTreeKey)) !== null) {
            throw new Error(`Cannot create unique index "${stmt.indexName}": duplicate value "${val}" in ${table.name}.${stmt.column}`);
          }
        }
        await this.indexInsert(table, index, row, pk);
      }
    } catch (err) {
      await this.catalog.removeIndex(table.name, stmt.column);
      throw err;
    }
    await this.catalog.saveTableState(table);
    return { rows: [], rowCount: 0 };
  }

  private async executeInsert(stmt: InsertStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);

    let paramIdx = 0;
    let lastInsertId: any;
    const autoCol = this.autoKeyColumn(table);
    const allCols = table.columns.map(c => c.name);

    for (const rawValues of stmt.values) {
      const boundValues = rawValues.map(v => (v === '?' ? params[paramIdx++] : v));
      const rowObject: Row = {};

      // Without a column list, values are for every column, or every column but the generated key
      const cols = stmt.columns ?? (boundValues.length === allCols.length ? allCols : allCols.filter(n => n !== autoCol));
      if (cols.length !== boundValues.length) {
        throw new Error(`Table "${table.name}" has ${allCols.length} columns but ${boundValues.length} values were supplied`);
      }
      for (const col of cols) {
        if (!allCols.includes(col)) throw new Error(`Column "${col}" does not exist in "${table.name}"`);
      }

      for (let i = 0; i < cols.length; i++) {
        rowObject[cols[i]] = boundValues[i];
      }

      // Generate the key when it is left out. The counter only advances once the row is written,
      // so a failed insert (constraint violation) does not burn an id.
      let nextAutoIncId = table.nextAutoIncId;
      if (autoCol && nullish(rowObject[autoCol])) {
        nextAutoIncId = await this.freeKey(table, nextAutoIncId);
        rowObject[autoCol] = nextAutoIncId++;
      } else if (autoCol && typeof rowObject[autoCol] === 'number') {
        // Explicit id supplied: keep the counter ahead of it to avoid future collisions
        nextAutoIncId = Math.max(nextAutoIncId, Math.floor(rowObject[autoCol]) + 1);
      }

      if (nullish(rowObject[table.primaryKeyCol])) {
        throw new Error(`NOT NULL constraint failed for ${table.name}.${table.primaryKeyCol} (primary key)`);
      }

      // Check NOT NULL
      for (const col of table.columns) {
        if (col.isNotNull && (rowObject[col.name] === null || rowObject[col.name] === undefined)) {
          throw new Error(`NOT NULL constraint failed for ${table.name}.${col.name}`);
        }
      }

      // Check RLS
      if (!this.rls.authorize(table.name, 'INSERT', securityContext, rowObject)) {
        throw new Error(`RLS violation: Unauthorized to INSERT into table "${table.name}"`);
      }

      const pkVal = rowObject[table.primaryKeyCol];
      lastInsertId = pkVal;

      // Encode values in column definition order
      const orderedValues: Value[] = table.columns.map(c => rowObject[c.name] ?? null);
      const encodedRow = RecordCodec.encode(orderedValues);

      // Validate every constraint BEFORE writing anything, so a failed insert
      // never leaves orphaned index entries behind.
      if ((await table.btree.get(pkVal)) !== null) {
        throw new Error(`Unique constraint violation: duplicate key "${pkVal}"`);
      }
      await this.assertUniqueIndexes(table, rowObject, pkVal);

      // Insert into primary table B+ Tree, then secondary indexes
      await table.btree.insert(pkVal, encodedRow);
      table.nextAutoIncId = nextAutoIncId;
      for (const index of table.indexes.values()) {
        await this.indexInsert(table, index, rowObject, pkVal);
      }
      await this.notify(table, null, rowObject);
    }

    return { rows: [], rowCount: stmt.values.length, insertId: lastInsertId };
  }

  private async executeSelect(stmt: SelectStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);
    let paramIdx = 0;
    const items = stmt.items?.map(item => {
      const bound = bindExpr(item.expr, params, paramIdx);
      paramIdx = bound.next;
      return { ...item, expr: bound.expr };
    });
    const where = this.bindWhere(stmt.where, params, paramIdx).where;

    if (stmt.groupBy || items?.some(i => containsAggregate(i.expr))) {
      return this.executeAggregate(table, stmt, items, where, securityContext);
    }

    const offset = stmt.offset ?? 0;
    const limit = stmt.limit;
    const wanted = limit === undefined ? Infinity : offset + limit;
    const order = stmt.orderBy;
    const visible = (row: Row) => matchesWhere(row, where) && this.rls.authorize(table.name, 'SELECT', securityContext, row);
    const project = (row: Row) => (items ? this.projectItems(row, items) : this.projectRow(row, stmt.columns));
    const page = (rows: Row[]) => rows.slice(offset, limit === undefined ? undefined : offset + limit);

    // ORDER BY a result column (alias or expression) rather than a table column: sort after projecting
    if (order && !table.columns.some(c => c.name === order.column)) {
      const name = this.outputColumn(stmt, items, order.column);
      const source = this.rowSource(table, where, 'ASC');
      const rows = await topRows(this.projected(source.rows, visible, project), this.comparator(name, order.direction), wanted);
      const out = page(rows);
      return { rows: out, rowCount: out.length };
    }

    const direction = order && order.column === table.primaryKeyCol ? order.direction : 'ASC';
    const source = this.rowSource(table, where, direction);
    // Rows already arrive sorted when there is no ORDER BY, or it is on the primary key and the
    // plan walks the primary key in that direction. Then we can stop as soon as we have enough.
    const streamable = !order || (order.column === table.primaryKeyCol && source.pkOrdered);

    let rows: Row[] = [];
    if (streamable) {
      if (wanted > 0) {
        for await (const row of source.rows) {
          if (!visible(row)) continue;
          rows.push(row);
          if (rows.length >= wanted) break;
        }
      }
    } else {
      // ORDER BY an indexed column with LIMIT: walk the index in order and stop early.
      // Otherwise sort in memory, keeping only the best rows seen so far (bounded memory).
      const viaIndex = await this.orderedByIndex(table, where, order!, wanted, visible);
      rows = viaIndex ?? (await topRows(this.filtered(source.rows, visible), this.comparator(order!.column, order!.direction), wanted));
    }

    const projected = page(rows).map(project);
    return { rows: projected, rowCount: projected.length };
  }

  /** SELECT with aggregate functions and/or GROUP BY */
  private async executeAggregate(table: TableSchema, stmt: SelectStatement, items: SelectItem[] | undefined, where: WhereClause[], securityContext?: any): Promise<QueryResult> {
    const selected: SelectItem[] = items ?? (stmt.columns[0] === '*' ? table.columns.map(c => c.name) : stmt.columns).map(name => ({ expr: { kind: 'column', name }, name, key: name }));
    const groupBy = stmt.groupBy ?? [];
    for (const col of groupBy) {
      if (!table.columns.some(c => c.name === col)) throw new Error(`GROUP BY: column "${col}" does not exist in "${table.name}"`);
    }
    const calls: Call[] = [];
    for (const item of selected) collectAggregates(item.expr, calls);

    let groups: Group[];
    const only = selected[0]?.expr;
    if (selected.length === 1 && groupBy.length === 0 && where.length === 0 && only.kind === 'call' && only.name === 'COUNT' && only.args[0]?.kind === 'star') {
      // COUNT(*) of a whole table: O(1) from the stored row count
      const acc: Accumulator = { count: await this.countRows(table.name, securityContext), sum: 0, best: undefined, parts: [] };
      groups = [{ first: {}, accs: new Map([[only, acc]]) }];
    } else {
      const byKey = new Map<string, Group>();
      for await (const row of this.rowSource(table, where, 'ASC').rows) {
        if (!matchesWhere(row, where) || !this.rls.authorize(table.name, 'SELECT', securityContext, row)) continue;
        const key = groupBy.length === 0 ? '' : JSON.stringify(groupBy.map(c => row[c] ?? null), (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
        let group = byKey.get(key);
        if (!group) {
          group = { first: row, accs: new Map(calls.map(c => [c, { count: 0, sum: 0, best: undefined, parts: [], seen: c.distinct ? new Set<string>() : undefined }])) };
          byKey.set(key, group);
        }
        for (const call of calls) accumulate(call, group.accs.get(call)!, row);
      }
      groups = [...byKey.values()];
      // Aggregates over no rows still produce one row (COUNT = 0), unless grouped
      if (groups.length === 0 && groupBy.length === 0) {
        groups = [{ first: {}, accs: new Map(calls.map(c => [c, { count: 0, sum: 0, best: undefined, parts: [] }])) }];
      }
    }

    let rows = groups.map(group => {
      const out: Row = {};
      for (const item of selected) out[item.name] = evalGroupExpr(item.expr, group);
      return out;
    });
    if (stmt.orderBy) {
      const name = this.outputColumn(stmt, selected, stmt.orderBy.column);
      rows.sort(this.comparator(name, stmt.orderBy.direction));
    }
    const offset = stmt.offset ?? 0;
    rows = rows.slice(offset, stmt.limit === undefined ? undefined : offset + stmt.limit);
    return { rows, rowCount: rows.length };
  }

  /** Result column an ORDER BY term refers to: an alias, a selected expression, or a selected column */
  private outputColumn(stmt: SelectStatement, items: SelectItem[] | undefined, term: string): string {
    const match = items?.find(i => i.name === term) ?? items?.find(i => i.key === term);
    if (match) return match.name;
    if (!items && stmt.columns.includes(term)) return term;
    throw new Error(`ORDER BY "${term}" is not a column of "${stmt.tableName}" or of the result`);
  }

  private comparator(column: string, direction: 'ASC' | 'DESC'): (a: Row, b: Row) => number {
    return (a, b) => {
      const c = compareValues(a[column], b[column]);
      return direction === 'ASC' ? c : -c;
    };
  }

  private async *filtered(rows: AsyncIterable<Row>, keep: (row: Row) => boolean): AsyncGenerator<Row> {
    for await (const row of rows) if (keep(row)) yield row;
  }

  private async *projected(rows: AsyncIterable<Row>, keep: (row: Row) => boolean, project: (row: Row) => Row): AsyncGenerator<Row> {
    for await (const row of rows) if (keep(row)) yield project(row);
  }

  /**
   * Rows in the order of an indexed column, read by walking the index, or null when that is not
   * possible or not worth it: no LIMIT, a key/index lookup narrows the rows anyway, rows without
   * a value (not in the index), or an older index whose entries do not sort numbers.
   */
  private async orderedByIndex(table: TableSchema, where: WhereClause[], order: { column: string; direction: 'ASC' | 'DESC' }, wanted: number, visible: (row: Row) => boolean): Promise<Row[] | null> {
    if (wanted === Infinity) return null;
    const index = table.indexes.get(order.column);
    if (!index || (!index.isUnique && !index.sortable)) return null;
    const lookup = where.some(w => !w.isJsonExtract && !w.expr && !w.valueExpr && w.operator === '=' && !nullish(w.value) && (w.column === table.primaryKeyCol || table.indexes.has(w.column)));
    if (lookup) return null;
    if ((await index.btree.count()) !== (await table.btree.count())) return null;

    const rows: Row[] = [];
    if (wanted <= 0) return rows;
    const entries = order.direction === 'DESC' ? index.btree.scanReverse() : index.btree.scan();
    try {
      for await (const entry of entries) {
        if (!index.isUnique && typeof entry.key === 'string' && entry.key.startsWith('h')) throw UNORDERED;
        const pk = index.isUnique ? this.decodeUniquePk(table, entry.value) : RecordCodec.decode(entry.value)[0];
        if (typeof pk !== 'number' && typeof pk !== 'string') continue;
        const raw = await table.btree.get(pk);
        if (!raw) continue;
        const row = this.deserializeRow(table, raw);
        if (!visible(row)) continue;
        rows.push(row);
        if (rows.length >= wanted) break;
      }
    } catch (err) {
      if (err === UNORDERED) return null;
      throw err;
    }
    return rows;
  }

  private async executeUpdate(stmt: UpdateStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);

    let paramIdx = 0;
    const resolvedSet: Record<string, any> = {};
    for (const [col, val] of Object.entries(stmt.set)) {
      resolvedSet[col] = val === '?' ? params[paramIdx++] : val;
    }
    const where = this.bindWhere(stmt.where, params, paramIdx).where;

    const pkCol = table.primaryKeyCol;
    const pkChange = pkCol in resolvedSet;
    if (pkChange) {
      resolvedSet[pkCol] = this.coerce(table, pkCol, resolvedSet[pkCol]);
      const v = resolvedSet[pkCol];
      if (nullish(v)) throw new Error(`NOT NULL constraint failed for ${table.name}.${pkCol} (primary key)`);
      if (typeof v !== 'number' && typeof v !== 'string') throw new Error(`Primary key "${pkCol}" must be a number or text`);
    }
    for (const col of Object.keys(resolvedSet)) {
      if (!table.columns.some(c => c.name === col)) throw new Error(`Column "${col}" does not exist in "${table.name}"`);
    }

    // Collect matches first: mutating the B+ Tree while scanning it is unsafe
    const matches: Row[] = [];
    for await (const row of this.rowSource(table, where, 'ASC').rows) {
      if (matchesWhere(row, where)) {
        if (!this.rls.authorize(table.name, 'UPDATE', securityContext, row)) {
          throw new Error(`RLS violation: Unauthorized to UPDATE table "${table.name}"`);
        }
        matches.push(row);
      }
    }

    // Validate NOT NULL + unique constraints for all rows before writing any
    const touchedIndexCols = [...table.indexes.keys()].filter(c => c in resolvedSet);
    if (touchedIndexCols.length > 0 && matches.length > 1) {
      for (const col of touchedIndexCols) {
        const v = resolvedSet[col];
        if (v !== null && v !== undefined && table.indexes.get(col)!.isUnique) {
          throw new Error(`Unique constraint violation: cannot set "${col}" = "${v}" on ${matches.length} rows`);
        }
      }
    }
    const movesKey = (row: Row) => pkChange && row[pkCol] !== resolvedSet[pkCol];
    if (pkChange && matches.filter(movesKey).length > 1) {
      throw new Error(`Unique constraint violation: cannot set primary key "${pkCol}" = "${resolvedSet[pkCol]}" on ${matches.length} rows`);
    }
    for (const row of matches) {
      const updatedRow = { ...row, ...resolvedSet };
      for (const col of table.columns) {
        if (col.isNotNull && (updatedRow[col.name] === null || updatedRow[col.name] === undefined)) {
          throw new Error(`NOT NULL constraint failed for ${table.name}.${col.name}`);
        }
      }
      if (movesKey(row) && (await table.btree.get(updatedRow[pkCol])) !== null) {
        throw new Error(`Unique constraint violation: duplicate key "${updatedRow[pkCol]}"`);
      }
      await this.assertUniqueIndexes(table, updatedRow, row[pkCol]);
    }

    for (const row of matches) {
      const updatedRow = { ...row, ...resolvedSet };
      const pk = row[table.primaryKeyCol];
      const encoded = RecordCodec.encode(table.columns.map(c => updatedRow[c.name] ?? null));
      if (movesKey(row)) {
        // The row moves to a new key: every index entry points at the key, so all of them move
        const newPk = updatedRow[pkCol];
        await table.btree.delete(pk);
        await table.btree.insert(newPk, encoded);
        for (const index of table.indexes.values()) {
          await this.indexRemove(table, index, row, pk);
          await this.indexInsert(table, index, updatedRow, newPk);
        }
        if (this.autoKeyColumn(table) === pkCol && typeof newPk === 'number') {
          table.nextAutoIncId = Math.max(table.nextAutoIncId, Math.floor(newPk) + 1);
        }
        // To listeners (search indexes keyed by primary key) this is a delete plus an insert
        await this.notify(table, row, null);
        await this.notify(table, null, updatedRow);
        continue;
      }
      await table.btree.insert(pk, encoded, true);
      // Move index entries only for indexed columns whose value actually changed
      for (const col of touchedIndexCols) {
        if (JSON.stringify(row[col] ?? null) === JSON.stringify(updatedRow[col] ?? null)) continue;
        const index = table.indexes.get(col)!;
        await this.indexRemove(table, index, row, pk);
        await this.indexInsert(table, index, updatedRow, pk);
      }
      await this.notify(table, row, updatedRow);
    }

    return { rows: [], rowCount: matches.length };
  }

  private async executeDelete(stmt: DeleteStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);
    const where = this.bindWhere(stmt.where, params, 0).where;

    const toDelete: Row[] = [];
    for await (const row of this.rowSource(table, where, 'ASC').rows) {
      if (matchesWhere(row, where)) {
        if (!this.rls.authorize(table.name, 'DELETE', securityContext, row)) {
          throw new Error(`RLS violation: Unauthorized to DELETE from table "${table.name}"`);
        }
        toDelete.push(row);
      }
    }

    let deletedCount = 0;
    for (const row of toDelete) {
      const pk = row[table.primaryKeyCol];
      if (await table.btree.delete(pk)) {
        for (const index of table.indexes.values()) {
          await this.indexRemove(table, index, row, pk);
        }
        await this.notify(table, row, null);
        deletedCount++;
      }
    }

    return { rows: [], rowCount: deletedCount };
  }

  private async executeDropTable(stmt: any): Promise<QueryResult> {
    const success = await this.catalog.dropTable(stmt.tableName);
    if (!success && !stmt.ifExists) {
      throw new Error(`Table "${stmt.tableName}" does not exist`);
    }
    return { rows: [], rowCount: 0 };
  }

  /**
   * Stream a table's rows in primary-key order (row-level security applied), without
   * loading them all. Used by collections and tools that need to stop early.
   */
  async *streamRows(tableName: string, securityContext?: any): AsyncGenerator<Row> {
    await this.catalog.init();
    const table = this.requireTable(tableName);
    for await (const entry of table.btree.scan()) {
      const row = this.deserializeRow(table, entry.value);
      if (this.rls.authorize(table.name, 'SELECT', securityContext, row)) yield row;
    }
  }

  /** Number of rows visible to the context; O(1) when no row-level security policy applies */
  async countRows(tableName: string, securityContext?: any): Promise<number> {
    await this.catalog.init();
    const table = this.requireTable(tableName);
    const policies = this.rls.listPolicies(table.name)[0]?.policies ?? [];
    if (!policies.some(p => p.actions.includes('SELECT'))) return table.btree.count();
    let n = 0;
    for await (const _ of this.streamRows(tableName, securityContext)) n++;
    return n;
  }

  // ---------- Query planning ----------

  /**
   * Cheapest way to find the rows a WHERE clause can match, in order of preference:
   * primary-key lookup, unique index lookup, index prefix scan, primary-key range scan,
   * full scan. Callers still re-check every row with matchesWhere.
   */
  private rowSource(table: TableSchema, where: WhereClause[], direction: 'ASC' | 'DESC'): RowSource {
    const pk = table.primaryKeyCol;
    const usable = (w: WhereClause) => !w.isJsonExtract && !w.expr && !w.valueExpr && w.value !== null && w.value !== undefined;

    const pkEq = where.find(w => usable(w) && w.column === pk && w.operator === '=');
    if (pkEq) {
      const key = this.coerce(table, pk, pkEq.value);
      return { pkOrdered: true, rows: this.lookupRows(table, [key]) };
    }

    const indexEq = where.find(w => usable(w) && w.operator === '=' && table.indexes.has(w.column));
    if (indexEq) {
      const index = table.indexes.get(indexEq.column)!;
      return { pkOrdered: index.isUnique, rows: this.indexRows(table, index, indexEq.value) };
    }

    // Primary-key range: narrow the scan to [lower, upper]; strictness is re-checked per row
    let lower: BTreeKey | undefined;
    let upper: BTreeKey | undefined;
    for (const w of where) {
      if (!usable(w) || w.column !== pk) continue;
      const v = this.coerce(table, pk, w.value);
      if (typeof v !== 'number' && typeof v !== 'string') continue;
      if ((w.operator === '>' || w.operator === '>=') && (lower === undefined || v > lower)) lower = v;
      if ((w.operator === '<' || w.operator === '<=') && (upper === undefined || v < upper)) upper = v;
    }

    const entries = direction === 'DESC'
      ? table.btree.scanReverse(upper, lower)
      : table.btree.scan(lower, upper);
    return { pkOrdered: true, rows: this.decodeEntries(table, entries) };
  }

  private async *decodeEntries(table: TableSchema, entries: AsyncIterable<{ value: Uint8Array }>): AsyncGenerator<Row> {
    for await (const entry of entries) {
      yield this.deserializeRow(table, entry.value);
    }
  }

  private async *lookupRows(table: TableSchema, keys: unknown[]): AsyncGenerator<Row> {
    for (const key of keys) {
      if (typeof key !== 'number' && typeof key !== 'string') continue;
      const raw = await table.btree.get(key);
      if (raw) yield this.deserializeRow(table, raw);
    }
  }

  private async *indexRows(table: TableSchema, index: TableIndex, value: unknown): AsyncGenerator<Row> {
    if (index.isUnique) {
      const key = this.indexKey(table, index.column, value);
      if (typeof key !== 'number' && typeof key !== 'string') return;
      const raw = await index.btree.get(key);
      if (raw) yield* this.lookupRows(table, [this.decodeUniquePk(table, raw)]);
      return;
    }
    const prefix = indexValuePart(this.coerce(table, index.column, value), index.sortable) + '\u0000';
    // Collect primary keys first so the index is not being walked while rows are read
    const pks: unknown[] = [];
    for await (const entry of index.btree.scan(prefix)) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
      pks.push(RecordCodec.decode(entry.value)[0]);
    }
    yield* this.lookupRows(table, pks);
  }

  // ---------- Index maintenance ----------

  /**
   * Throw if any unique index already holds the row's value for a different primary key
   */
  private async assertUniqueIndexes(table: TableSchema, row: Row, pkVal: any): Promise<void> {
    for (const [colName, index] of table.indexes.entries()) {
      if (!index.isUnique) continue;
      const val = row[colName];
      if (val === null || val === undefined || typeof val === 'object') continue;
      const existing = await index.btree.get(val);
      if (existing !== null && textDecoder.decode(existing) !== String(pkVal)) {
        throw new Error(`Unique constraint violation: duplicate value "${val}" on index "${index.name}"`);
      }
    }
  }

  private async indexInsert(table: TableSchema, index: TableIndex, row: Row, pk: unknown): Promise<void> {
    const val = row[index.column];
    if (val === null || val === undefined) return;
    if (index.isUnique) {
      if (typeof val === 'object') return;
      await index.btree.insert(val, textEncoder.encode(String(pk)), true);
    } else {
      await index.btree.insert(nonUniqueEntryKey(val, pk, index.sortable), RecordCodec.encode([pk as Value]), true);
    }
  }

  private async indexRemove(table: TableSchema, index: TableIndex, row: Row, pk: unknown): Promise<void> {
    const val = row[index.column];
    if (val === null || val === undefined) return;
    if (index.isUnique) {
      if (typeof val === 'object') return;
      await index.btree.delete(val);
    } else {
      await index.btree.delete(nonUniqueEntryKey(val, pk, index.sortable));
    }
  }

  private indexKey(table: TableSchema, column: string, value: unknown): unknown {
    return this.coerce(table, column, value);
  }

  /** Unique index values store the primary key as text; turn it back into the key's type */
  private decodeUniquePk(table: TableSchema, raw: Uint8Array): unknown {
    const text = textDecoder.decode(raw);
    const pkCol = table.columns.find(c => c.name === table.primaryKeyCol);
    return pkCol && NUMERIC_TYPES.has(pkCol.type.toUpperCase()) ? Number(text) : text;
  }

  /**
   * Make a WHERE value match how the column is stored, so lookups find what the old full scan
   * (which compares loosely) would have: '42' finds 42 in a number column and vice versa.
   */
  private coerce(table: TableSchema, column: string, value: unknown): unknown {
    const col = table.columns.find(c => c.name === column);
    if (!col) return value;
    const numeric = NUMERIC_TYPES.has(col.type.toUpperCase());
    if (numeric && typeof value === 'string' && value.trim() !== '' && isFinite(Number(value))) return Number(value);
    if (!numeric && typeof value === 'number' && col.type.toUpperCase() === 'TEXT') return String(value);
    return value;
  }

  // ---------- Helpers ----------

  private requireTable(name: string): TableSchema {
    const table = this.catalog.getTable(name);
    if (!table) {
      throw new Error(`Table "${name}" does not exist`);
    }
    return table;
  }

  /** Column whose value is generated when an INSERT leaves it out: AUTOINCREMENT, or an INTEGER primary key */
  private autoKeyColumn(table: TableSchema): string | undefined {
    if (table.autoIncrementCol) return table.autoIncrementCol;
    const pk = table.columns.find(c => c.name === table.primaryKeyCol);
    return pk && INTEGER_TYPES.has(pk.type.toUpperCase()) ? pk.name : undefined;
  }

  /** First generated key at or after `candidate` that no row uses yet (rows may have explicit keys) */
  private async freeKey(table: TableSchema, candidate: number): Promise<number> {
    if ((await table.btree.get(candidate)) === null) return candidate;
    for await (const entry of table.btree.scanReverse(undefined, undefined, { keysOnly: true })) {
      if (typeof entry.key === 'number') candidate = Math.max(candidate, Math.floor(entry.key) + 1);
      break;
    }
    while ((await table.btree.get(candidate)) !== null) candidate++;
    return candidate;
  }

  private bindWhere(clauses: WhereClause[] | undefined, params: any[], start: number): { where: WhereClause[]; next: number } {
    let paramIdx = start;
    const where = (clauses ?? []).map(w => {
      const bound: WhereClause = { ...w };
      if (w.expr) {
        const b = bindExpr(w.expr, params, paramIdx);
        bound.expr = b.expr;
        paramIdx = b.next;
      }
      bound.value = w.value === '?' ? params[paramIdx++] : w.value;
      if (w.valueExpr) {
        const b = bindExpr(w.valueExpr, params, paramIdx);
        bound.valueExpr = b.expr;
        paramIdx = b.next;
      }
      return bound;
    });
    return { where, next: paramIdx };
  }

  private projectItems(row: Row, items: SelectItem[]): Row {
    const out: Row = {};
    for (const item of items) out[item.name] = evalExpr(item.expr, row);
    return out;
  }

  deserializeRow(table: TableSchema, buffer: Uint8Array): Row {
    const values = RecordCodec.decode(buffer);
    const row: Row = {};
    for (let i = 0; i < table.columns.length; i++) {
      row[table.columns[i].name] = values[i];
    }
    return row;
  }

  private projectRow(row: Row, cols: string[]): Row {
    if (cols.length === 1 && cols[0] === '*') {
      return { ...row };
    }
    const out: Row = {};
    for (const c of cols) {
      out[c] = row[c];
    }
    return out;
  }
}
