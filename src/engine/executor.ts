// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { Catalog, TableIndex, TableSchema } from './catalog.js';
import { DEFAULT_SQL_LIMITS, PlanRow, QueryEngine, SqlLimits, truth } from './query.js';
import { RecordCodec, Value } from '../storage/record.js';
import { BTreeKey, compareKeys } from '../btree/btree.js';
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
  SelectQuery,
  ExplainStatement,
  CreateViewStatement,
  DropViewStatement,
  AlterTableStatement,
  QueryItem,
  AGGREGATE_FUNCTIONS,
  containsAggregate,
} from '../parser/sql.js';
import { RLSEngine } from '../rls/rls.js';
import {
  Row,
  Call,
  Accumulator,
  INTEGER_TYPES,
  UNORDERED,
  accumulateValue,
  callScalar,
  compareValues,
  extractJsonPath,
  finishAggregate,
  indexValuePart,
  likeMatch,
  nonUniqueEntryKey,
  nullish,
  str,
  topRows,
} from './values.js';
import type { TransactionManager } from '../storage/transactions.js';

export interface QueryResult<T = Record<string, any>> {
  rows: T[];
  rowCount: number;
  insertId?: number | string;
}


const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const NUMERIC_TYPES = new Set(['INTEGER', 'INT', 'REAL', 'FLOAT', 'DOUBLE', 'NUMERIC', 'BIGINT']);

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
    default:
      // The simple statements only hold the four kinds above; the rest runs in the query engine
      throw new Error(`Unexpected ${expr.kind} expression in a simple statement`);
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

function accumulate(call: Call, acc: Accumulator, row: Row): void {
  const arg = call.args[0];
  if (!arg) throw new Error(`${call.name}() needs an argument`);
  if (arg.kind === 'star') {
    acc.count++;
    return;
  }
  accumulateValue(call, acc, evalExpr(arg, row));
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
    default:
      throw new Error(`Unexpected ${expr.kind} expression in a simple statement`);
  }
}

/** Planned way of finding the rows a WHERE clause can match */
interface RowSource {
  rows: AsyncIterable<Row>;
  /** Rows arrive in primary-key order of the requested direction */
  pkOrdered: boolean;
}

/** Called after a row is written: (null, row) insert, (old, new) update, (old, null) delete */
export type RowListener = (oldRow: Row | null, newRow: Row | null) => Promise<void>;

/**
 * Sees row changes of the tables it asks for (live queries, see watch/feed.ts). Unlike a row
 * listener it is asked per table first, so tables nobody follows cost one check per row write.
 */
export interface ChangeTap {
  /** Whether changes of this table are wanted (a promise only when that has to be looked up) */
  wants(table: string): boolean | Promise<boolean>;
  /** A row of the table changed inside the running transaction: (null, row) insert, (old, new) update, (old, null) delete */
  record(table: string, oldRow: Row | null, newRow: Row | null): void;
}

/** Tables Antopus keeps for itself (search indexes, file storage, collections, keys): not for ALTER TABLE or views */
const INTERNAL_PREFIXES = ['_search_', '_storage_', '_antopus_', '_doc_'];
const isInternalName = (name: string) => INTERNAL_PREFIXES.some(p => name.startsWith(p));

export class QueryExecutor {
  private catalog: Catalog;
  private rls: RLSEngine;
  private listeners = new Map<string, Set<RowListener>>();
  private engine: QueryEngine;
  private tap: ChangeTap | null = null;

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
    private consistentRead: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn(),
    /** Bounds for recursive queries and joins (see SqlLimits) */
    limits: Partial<SqlLimits> = {}
  ) {
    this.catalog = catalog;
    this.rls = rls;
    this.engine = new QueryEngine({
      catalog,
      rls,
      limits: { ...DEFAULT_SQL_LIMITS, ...limits },
      deserializeRow: (table, buffer) => this.deserializeRow(table, buffer),
      coerce: (table, column, value) => this.coerce(table, column, value),
      decodeUniquePk: (table, raw) => this.decodeUniquePk(table, raw),
    });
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

  /** @internal Follow row changes of chosen tables (see ChangeTap) */
  setChangeTap(tap: ChangeTap | null): void {
    this.tap = tap;
  }

  private async notify(table: TableSchema, oldRow: Row | null, newRow: Row | null): Promise<void> {
    const set = this.listeners.get(table.name);
    const tap = this.tap;
    let tapped = false;
    if (tap) {
      const wanted = tap.wants(table.name);
      tapped = wanted instanceof Promise ? await wanted : wanted;
    }
    if ((!set || set.size === 0) && !tapped) return;
    const full = (row: Row | null) => (row ? Object.fromEntries(table.columns.map(c => [c.name, row[c.name] ?? null])) : null);
    if (tapped) tap!.record(table.name, full(oldRow), full(newRow));
    if (!set) return;
    for (const listener of set) await listener(full(oldRow), full(newRow));
  }

  async execute(stmt: ASTStatement, params: any[] = [], securityContext?: any): Promise<QueryResult> {
    await this.ready();
    await this.catalog.init();
    const empty: QueryResult = { rows: [], rowCount: 0 };
    switch (stmt.type) {
      case 'SELECT':
        return this.consistentRead(() => this.executeSelect(stmt, params, securityContext));
      case 'QUERY':
        return this.consistentRead(() => this.executeQuery(stmt, params, securityContext));
      case 'EXPLAIN':
        return this.consistentRead(() => this.executeExplain(stmt, params, securityContext));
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
        case 'CREATE_VIEW':
          return this.executeCreateView(stmt);
        case 'DROP_VIEW':
          return this.executeDropView(stmt);
        case 'ALTER_TABLE':
          return this.executeAlterTable(stmt);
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
    if (stmt.rows) return this.executeInsertGeneral(table, stmt, stmt.rows, params, securityContext);

    let paramIdx = 0;
    let lastInsertId: any;
    for (const rawValues of stmt.values) {
      const boundValues = rawValues.map(v => (v === '?' ? params[paramIdx++] : v));
      const rowObject = this.rowFromValues(table, stmt.columns, boundValues);
      lastInsertId = (await this.writeNewRow(table, rowObject, securityContext))[table.primaryKeyCol];
    }

    return { rows: [], rowCount: stmt.values.length, insertId: lastInsertId };
  }

  /** The row an INSERT describes: values by the column list, or by the table's columns */
  private rowFromValues(table: TableSchema, columns: string[] | undefined, boundValues: any[]): Row {
    const autoCol = this.autoKeyColumn(table);
    const allCols = table.columns.map(c => c.name);
    const rowObject: Row = {};

    // Without a column list, values are for every column, or every column but the generated key
    const cols = columns ?? (boundValues.length === allCols.length ? allCols : allCols.filter(n => n !== autoCol));
    if (cols.length !== boundValues.length) {
      throw new Error(`Table "${table.name}" has ${allCols.length} columns but ${boundValues.length} values were supplied`);
    }
    for (const col of cols) {
      if (!allCols.includes(col)) throw new Error(`Column "${col}" does not exist in "${table.name}"`);
    }

    for (let i = 0; i < cols.length; i++) {
      rowObject[cols[i]] = boundValues[i];
    }
    return rowObject;
  }

  /** Check a new row against every constraint and policy, then write it with its index entries. Returns the row as stored. */
  private async writeNewRow(table: TableSchema, rowObject: Row, securityContext: any): Promise<Row> {
    const autoCol = this.autoKeyColumn(table);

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
    return rowObject;
  }

  /** INSERT with expressions as values, ON CONFLICT and/or RETURNING */
  private async executeInsertGeneral(table: TableSchema, stmt: InsertStatement, rows: Expr[][], params: any[], securityContext: any): Promise<QueryResult> {
    const conflict = stmt.onConflict;
    const pkCol = table.primaryKeyCol;
    if (conflict?.target !== undefined && conflict.target !== pkCol && !table.indexes.get(conflict.target)?.isUnique) {
      if (!table.columns.some(c => c.name === conflict.target)) throw new Error(`ON CONFLICT (${conflict.target}): column "${conflict.target}" does not exist in "${table.name}"`);
      throw new Error(`ON CONFLICT (${conflict.target}): "${conflict.target}" is not the primary key or a unique column of "${table.name}"`);
    }
    // In DO UPDATE the row in the table is named by the table, the row that was to be inserted is "excluded"
    const updateScope = conflict?.action === 'UPDATE' ? this.engine.rowScope([{ alias: table.name, table }, { alias: 'excluded', table, hidden: true }], params, securityContext) : null;
    const assignments: { column: string; value: (rows: (Row | null)[]) => Promise<any> }[] = [];
    for (const a of conflict?.set ?? []) {
      if (!table.columns.some(c => c.name === a.column)) throw new Error(`Column "${a.column}" does not exist in "${table.name}"`);
      assignments.push({ column: a.column, value: await updateScope!.expr(a.expr) });
    }
    const updateWhere = conflict?.where && updateScope ? await updateScope.expr(conflict.where) : null;
    const returning = stmt.returning ? await this.returningFor(table, stmt.returning, params, securityContext) : null;

    const out: Row[] = [];
    let affected = 0;
    let lastInsertId: any;
    for (const exprs of rows) {
      // Values are worked out row by row, so a subquery in a later row sees the rows before it
      const scope = this.engine.rowScope([], params, securityContext);
      const values: any[] = [];
      for (const e of exprs) values.push(await (await scope.expr(e))([]));
      const rowObject = this.rowFromValues(table, stmt.columns, values);

      if (conflict) {
        // The row must be one the caller may insert at all, whichever way the conflict goes
        if (!this.rls.authorize(table.name, 'INSERT', securityContext, rowObject)) {
          throw new Error(`RLS violation: Unauthorized to INSERT into table "${table.name}"`);
        }
        const existing = await this.conflictingRow(table, rowObject, conflict.target);
        if (existing) {
          if (conflict.action === 'NOTHING') continue;
          // DO UPDATE changes a row that is already there: the caller must be allowed to see and to update it
          if (!this.rls.authorize(table.name, 'SELECT', securityContext, existing) || !this.rls.authorize(table.name, 'UPDATE', securityContext, existing)) {
            throw new Error(`RLS violation: Unauthorized to UPDATE table "${table.name}"`);
          }
          if (updateWhere && truth(await updateWhere([existing, rowObject])) !== true) continue;
          const updated: Row = { ...existing };
          for (const a of assignments) updated[a.column] = await a.value([existing, rowObject]);
          await this.applyUpdates(table, [{ row: existing, updated }], assignments.map(a => a.column));
          affected++;
          lastInsertId = updated[pkCol];
          if (returning) out.push(await returning(updated));
          continue;
        }
      }
      const stored = await this.writeNewRow(table, rowObject, securityContext);
      affected++;
      lastInsertId = stored[pkCol];
      if (returning) out.push(await returning(stored));
    }
    return { rows: out, rowCount: affected, insertId: lastInsertId };
  }

  /** The row already in the table that a new row would collide with: on the given column, else on the key or any unique column */
  private async conflictingRow(table: TableSchema, row: Row, target: string | undefined): Promise<Row | null> {
    const pkCol = table.primaryKeyCol;
    const byKey = async (key: unknown): Promise<Row | null> => {
      if (typeof key !== 'number' && typeof key !== 'string') return null;
      const raw = await table.btree.get(key);
      return raw ? this.deserializeRow(table, raw) : null;
    };
    if (target === undefined || target === pkCol) {
      const found = await byKey(row[pkCol]);
      if (found || target === pkCol) return found;
    }
    for (const [column, index] of table.indexes) {
      if (!index.isUnique || (target !== undefined && target !== column)) continue;
      const value = row[column];
      if (nullish(value) || typeof value === 'object') continue;
      const raw = await index.btree.get(value);
      if (!raw) continue;
      const found = await byKey(this.decodeUniquePk(table, raw));
      if (found) return found;
    }
    return null;
  }

  /**
   * RETURNING: the listed values of a row that was written. A row the caller's SELECT policy
   * hides is never handed back: the statement fails instead (and is undone), as in PostgreSQL.
   */
  private async returningFor(table: TableSchema, items: QueryItem[], params: any[], securityContext: any): Promise<(row: Row) => Promise<Row>> {
    const scope = this.engine.rowScope([{ alias: table.name, table }], params, securityContext);
    const projection = await scope.items(items);
    return async row => {
      if (!this.rls.authorize(table.name, 'SELECT', securityContext, row)) {
        throw new Error(`RLS violation: RETURNING would show a row of "${table.name}" that its SELECT policy hides from you`);
      }
      return projection.project([row]);
    };
  }

  /**
   * Write changed rows (old row → new row) with their index entries. Every row is checked
   * against the constraints before any is written, so a failure leaves nothing half done.
   * @param columns the columns the statement sets
   */
  private async applyUpdates(table: TableSchema, pairs: { row: Row; updated: Row }[], columns: string[]): Promise<void> {
    const pkCol = table.primaryKeyCol;
    const moves = (p: { row: Row; updated: Row }) => p.updated[pkCol] !== p.row[pkCol];
    const touchedIndexCols = [...table.indexes.keys()].filter(c => columns.includes(c));
    const newKeys = new Set<string>();
    const newUnique = new Map<string, Set<string>>();
    for (const pair of pairs) {
      const { row, updated } = pair;
      if (columns.includes(pkCol)) {
        updated[pkCol] = this.coerce(table, pkCol, updated[pkCol]);
        const v = updated[pkCol];
        if (nullish(v)) throw new Error(`NOT NULL constraint failed for ${table.name}.${pkCol} (primary key)`);
        if (typeof v !== 'number' && typeof v !== 'string') throw new Error(`Primary key "${pkCol}" must be a number or text`);
      }
      for (const col of table.columns) {
        if (col.isNotNull && nullish(updated[col.name])) throw new Error(`NOT NULL constraint failed for ${table.name}.${col.name}`);
      }
      if (moves(pair)) {
        const key = typeof updated[pkCol] + String(updated[pkCol]);
        if ((await table.btree.get(updated[pkCol])) !== null || newKeys.has(key)) {
          throw new Error(`Unique constraint violation: duplicate key "${updated[pkCol]}"`);
        }
        newKeys.add(key);
      }
      await this.assertUniqueIndexes(table, updated, row[pkCol]);
      // Two rows of the same statement must not end up with the same unique value either
      for (const col of touchedIndexCols) {
        const v = updated[col];
        if (!table.indexes.get(col)!.isUnique || nullish(v) || typeof v === 'object') continue;
        const seen = newUnique.get(col) ?? new Set<string>();
        newUnique.set(col, seen);
        const key = typeof v + String(v);
        if (seen.has(key)) throw new Error(`Unique constraint violation: the statement gives "${col}" = "${v}" to more than one row`);
        seen.add(key);
      }
    }

    for (const pair of pairs) {
      const { row, updated } = pair;
      const pk = row[pkCol];
      const encoded = RecordCodec.encode(table.columns.map(c => updated[c.name] ?? null));
      if (moves(pair)) {
        // The row moves to a new key: every index entry points at the key, so all of them move
        const newPk = updated[pkCol];
        await table.btree.delete(pk);
        await table.btree.insert(newPk, encoded);
        for (const index of table.indexes.values()) {
          await this.indexRemove(table, index, row, pk);
          await this.indexInsert(table, index, updated, newPk);
        }
        if (this.autoKeyColumn(table) === pkCol && typeof newPk === 'number') {
          table.nextAutoIncId = Math.max(table.nextAutoIncId, Math.floor(newPk) + 1);
        }
        // To listeners (search indexes keyed by primary key) this is a delete plus an insert
        await this.notify(table, row, null);
        await this.notify(table, null, updated);
        continue;
      }
      await table.btree.insert(pk, encoded, true);
      // Move index entries only for indexed columns whose value actually changed
      for (const col of touchedIndexCols) {
        if (JSON.stringify(row[col] ?? null) === JSON.stringify(updated[col] ?? null)) continue;
        const index = table.indexes.get(col)!;
        await this.indexRemove(table, index, row, pk);
        await this.indexInsert(table, index, updated, pk);
      }
      await this.notify(table, row, updated);
    }
  }

  /** A SELECT in the general form: joins, subqueries, WITH, views, UNION, any expression */
  private async executeQuery(query: SelectQuery, params: any[], securityContext?: any): Promise<QueryResult> {
    const { rows } = await this.engine.select(query, params, securityContext);
    return { rows, rowCount: rows.length };
  }

  /** EXPLAIN: how the SELECT would be run. Reads no rows, so it shows nothing row-level security hides. */
  private async executeExplain(stmt: ExplainStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const inner = stmt.statement;
    let rows: PlanRow[];
    if (inner.type === 'QUERY') rows = await this.engine.explain(inner, params, securityContext);
    else if (!this.catalog.getTable(inner.tableName) && this.catalog.getView(inner.tableName) && inner.query) rows = await this.engine.explain(inner.query, params, securityContext);
    else rows = await this.explainSimple(inner, securityContext);
    return { rows, rowCount: rows.length };
  }

  /** The plan of a simple SELECT, from the same decisions executeSelect makes */
  private async explainSimple(stmt: SelectStatement, securityContext: any): Promise<PlanRow[]> {
    const table = this.requireTable(stmt.tableName);
    // Parameters have no values here: any value that is not NULL stands in for them
    const where = (stmt.where ?? []).map(w => ({ ...w, value: w.value === '?' ? 0 : w.value }));
    const hidden = this.rls.restricts(table.name, 'SELECT', securityContext);
    const total = await table.btree.count();
    const out: PlanRow[] = [];
    const note = (fields: Partial<PlanRow> & { detail: string }) => {
      out.push({ id: out.length + 1, parent: 0, table: null, scan: null, index: null, join: null, estimatedRows: null, ...fields });
    };
    const estimate = (n: number) => (hidden ? null : Math.round(n));
    const pk = table.primaryKeyCol;
    const aggregate = !!stmt.groupBy || !!stmt.items?.some(i => containsAggregate(i.expr));
    const order = stmt.orderBy;
    const wanted = stmt.limit === undefined ? Infinity : (stmt.offset ?? 0) + stmt.limit;

    if (aggregate && this.countOnly(stmt) && !hidden) {
      if (where.length === 0) {
        note({ table: table.name, scan: 'row count', estimatedRows: 1, detail: `COUNT ${table.name} FROM THE STORED ROW COUNT (rows not read)` });
        return out;
      }
      const viaIndex = this.countPlan(table, where);
      if (viaIndex) {
        note({
          table: table.name,
          scan: viaIndex.kind === 'index' ? 'index lookup, index only' : 'primary key range, index only',
          index: viaIndex.kind === 'index' ? viaIndex.index.name : null,
          estimatedRows: estimate(viaIndex.kind === 'index' ? await this.engine.estimateMatches(viaIndex.index) : total / 3),
          detail: viaIndex.kind === 'index' ? `COUNT ${table.name} USING INDEX ${viaIndex.index.name} (${viaIndex.index.column} = ?) (index only, rows not read)` : `COUNT ${table.name} USING PRIMARY KEY RANGE (keys only, rows not read)`,
        });
        return out;
      }
    }

    const access = await this.simpleAccess(table, where);
    const byTableColumn = !!order && table.columns.some(c => c.name === order.column);
    const orderIndex = !aggregate && order && byTableColumn && order.column !== pk ? await this.orderIndex(table, where, order, wanted) : null;
    if (orderIndex) {
      note({ table: table.name, scan: 'index order', index: orderIndex.name, estimatedRows: estimate(Math.min(total, wanted)), detail: `SCAN ${table.name} USING INDEX ${orderIndex.name} IN ORDER (${order!.column} ${order!.direction}, stops at LIMIT)` });
    } else if (access.kind === 'pk') {
      note({ table: table.name, scan: 'primary key lookup', estimatedRows: estimate(1), detail: `SEARCH ${table.name} USING PRIMARY KEY (${pk} = ?)` });
    } else if (access.kind === 'index') {
      note({ table: table.name, scan: 'index lookup', index: access.index.name, estimatedRows: estimate(await this.engine.estimateMatches(access.index)), detail: `SEARCH ${table.name} USING INDEX ${access.index.name} (${access.index.column} = ?)` });
    } else if (access.kind === 'range') {
      note({ table: table.name, scan: 'primary key range', estimatedRows: estimate(total / 3), detail: `SEARCH ${table.name} USING PRIMARY KEY (range of ${pk})` });
    } else {
      const descending = !aggregate && order?.column === pk && order.direction === 'DESC';
      note({ table: table.name, scan: 'full scan', estimatedRows: estimate(total), detail: `SCAN ${table.name}${descending ? ' (key order, descending)' : ''}` });
    }
    if (aggregate) note({ detail: stmt.groupBy ? `GROUP BY ${stmt.groupBy.join(', ')}` : 'AGGREGATE (one row)' });
    const sorted = order && (aggregate || !byTableColumn || (!orderIndex && !(order.column === pk && (access.kind !== 'index' || access.index.isUnique))));
    if (sorted) note({ detail: `SORT (${order!.column} ${order!.direction})` });
    if (stmt.limit !== undefined) note({ detail: `LIMIT ${stmt.limit}${stmt.offset ? ` OFFSET ${stmt.offset}` : ''}` });
    return out;
  }

  private async executeSelect(stmt: SelectStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    if (!this.catalog.getTable(stmt.tableName) && this.catalog.getView(stmt.tableName)) {
      // A view is read by the query engine; the parser kept the general form of the statement for this
      if (!stmt.query) throw new Error(`"${stmt.tableName}" is a view: read it with a SQL SELECT`);
      return this.executeQuery(stmt.query, params, securityContext);
    }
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
      const source = await this.rowSource(table, where, 'ASC');
      const rows = await topRows(this.projected(source.rows, visible, project), this.comparator(name, order.direction), wanted);
      const out = page(rows);
      return { rows: out, rowCount: out.length };
    }

    const direction = order && order.column === table.primaryKeyCol ? order.direction : 'ASC';
    const source = await this.rowSource(table, where, direction);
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
    const countOnly = selected.length === 1 && groupBy.length === 0 && only.kind === 'call' && only.name === 'COUNT' && only.args[0]?.kind === 'star';
    // COUNT(*) with a condition a key or index answers: count the entries, without reading a row.
    // Only when no policy has to see the rows.
    const counted = countOnly && where.length > 0 && !this.rls.restricts(table.name, 'SELECT', securityContext) ? await this.countByIndex(table, where) : null;
    if (countOnly && only.kind === 'call' && (where.length === 0 || counted !== null)) {
      // COUNT(*) of a whole table: O(1) from the stored row count
      const acc: Accumulator = { count: counted ?? (await this.countRows(table.name, securityContext)), sum: 0, best: undefined, parts: [] };
      groups = [{ first: {}, accs: new Map([[only, acc]]) }];
    } else {
      const byKey = new Map<string, Group>();
      for await (const row of (await this.rowSource(table, where, 'ASC')).rows) {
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

  /** SELECT COUNT(*) and nothing else, without GROUP BY */
  private countOnly(stmt: SelectStatement): boolean {
    const only = stmt.items?.length === 1 ? stmt.items[0].expr : null;
    return !stmt.groupBy && !!only && only.kind === 'call' && only.name === 'COUNT' && only.args[0]?.kind === 'star';
  }

  /**
   * Whether the rows a WHERE matches can be counted from an index or from the keys alone:
   * one equality on a column with a (non-unique) index, or only ranges of the primary key.
   */
  private countPlan(table: TableSchema, where: WhereClause[]): { kind: 'index'; index: TableIndex; clause: WhereClause } | { kind: 'keys' } | null {
    const plain = (w: WhereClause) => !w.isJsonExtract && !w.expr && !w.valueExpr && !nullish(w.value);
    const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || typeof v === 'bigint' || (typeof v === 'number' && !Number.isNaN(v));
    if (where.length === 1 && plain(where[0]) && where[0].operator === '=' && scalar(where[0].value)) {
      const index = table.indexes.get(where[0].column);
      if (index && !index.isUnique) return { kind: 'index', index, clause: where[0] };
    }
    const pkColumn = table.columns.find(c => c.name === table.primaryKeyCol);
    const numeric = !!pkColumn && NUMERIC_TYPES.has(pkColumn.type.toUpperCase());
    // Keys are compared as they are, so the value must be of the keys' own type
    const range = (w: WhereClause) => plain(w) && w.column === table.primaryKeyCol && ['<', '<=', '>', '>='].includes(w.operator) && (numeric ? typeof w.value === 'number' && !Number.isNaN(w.value) : typeof w.value === 'string');
    if (where.length > 0 && where.every(range)) return { kind: 'keys' };
    return null;
  }

  /** The number of rows a WHERE matches, counted from an index or the keys; null when rows have to be read */
  private async countByIndex(table: TableSchema, where: WhereClause[]): Promise<number | null> {
    const plan = this.countPlan(table, where);
    if (!plan) return null;
    let n = 0;
    if (plan.kind === 'index') {
      const part = indexValuePart(this.coerce(table, plan.index.column, plan.clause.value), plan.index.sortable);
      // Very long values are stored hashed: equal hashes do not prove equal values
      if (part.startsWith('h')) return null;
      const prefix = part + '\u0000';
      for await (const entry of plan.index.btree.scan(prefix, undefined, { keysOnly: true })) {
        if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
        n++;
      }
      return n;
    }
    let lower: BTreeKey | undefined;
    let upper: BTreeKey | undefined;
    for (const w of where) {
      const v = w.value as BTreeKey;
      if ((w.operator === '>' || w.operator === '>=') && (lower === undefined || v > lower)) lower = v;
      if ((w.operator === '<' || w.operator === '<=') && (upper === undefined || v < upper)) upper = v;
    }
    // The scan includes its bounds and may pass keys of another type: every key is checked the way a row would be
    const holds = (key: BTreeKey, w: WhereClause) => (w.operator === '>' ? key > w.value : w.operator === '>=' ? key >= w.value : w.operator === '<' ? key < w.value : key <= w.value);
    for await (const entry of table.btree.scan(lower, upper, { keysOnly: true })) {
      if (where.every(w => holds(entry.key, w))) n++;
    }
    return n;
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
    const index = await this.orderIndex(table, where, order, wanted);
    if (!index) return null;
    // Rows without a value are not in the index. They sort first, so going down they come last:
    // the walk is right as long as it finds enough rows before it runs out
    const partial = (await index.btree.count()) !== (await table.btree.count());

    const rows: Row[] = [];
    if (wanted <= 0) return rows;
    const entries = order.direction === 'DESC' ? index.btree.scanReverse() : index.btree.scan();
    try {
      for await (const entry of entries) {
        if (!index.isUnique && typeof entry.key === 'string' && entry.key.startsWith('h')) throw UNORDERED;
        // With rows missing from the index, only plain numbers and text are known to be in ORDER BY order
        if (partial && (typeof entry.key !== 'string' || (entry.key[0] !== 'N' && entry.key[0] !== 's'))) throw UNORDERED;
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
    // Ran out of index entries: the rows without a value are still missing, so sort the usual way
    if (partial && rows.length < wanted) return null;
    return rows;
  }

  /** The index an ORDER BY ... LIMIT can be read from in order, if any (see orderedByIndex) */
  private async orderIndex(table: TableSchema, where: WhereClause[], order: { column: string; direction: 'ASC' | 'DESC' }, wanted: number): Promise<TableIndex | null> {
    if (wanted === Infinity) return null;
    const index = table.indexes.get(order.column);
    if (!index || (!index.isUnique && !index.sortable)) return null;
    // Values other than numbers and text (booleans, very long text, JSON) are not stored in ORDER BY order
    if (!(await this.engine.indexInOrder(index))) return null;
    const lookup = where.some(w => !w.isJsonExtract && !w.expr && !w.valueExpr && w.operator === '=' && !nullish(w.value) && (w.column === table.primaryKeyCol || table.indexes.has(w.column)));
    if (lookup) return null;
    if ((await index.btree.count()) !== (await table.btree.count())) {
      // Going up, the rows without a value would have to come first; a unique index also leaves out other values
      if (order.direction !== 'DESC' || index.isUnique) return null;
    }
    return index;
  }

  /** UPDATE with expressions as values, a condition beyond the simple form and/or RETURNING */
  private async executeUpdateGeneral(table: TableSchema, stmt: UpdateStatement, params: any[], securityContext: any): Promise<QueryResult> {
    const scope = this.engine.rowScope([{ alias: table.name, table }], params, securityContext);
    const assignments: { column: string; value: (rows: (Row | null)[]) => Promise<any> }[] = [];
    for (const a of stmt.assignments ?? []) {
      if (!table.columns.some(c => c.name === a.column)) throw new Error(`Column "${a.column}" does not exist in "${table.name}"`);
      assignments.push({ column: a.column, value: await scope.expr(a.expr) });
    }
    const returning = stmt.returning ? await this.returningFor(table, stmt.returning, params, securityContext) : null;

    // Rows the condition matches, among those the caller may see; all collected before any is changed
    const rows = await this.engine.matchRows(table, stmt.whereExpr, params, securityContext);
    const pairs: { row: Row; updated: Row }[] = [];
    for (const row of rows) {
      if (!this.rls.authorize(table.name, 'UPDATE', securityContext, row)) {
        throw new Error(`RLS violation: Unauthorized to UPDATE table "${table.name}"`);
      }
      const updated: Row = { ...row };
      // Every value is worked out from the row as it was
      for (const a of assignments) updated[a.column] = await a.value([row]);
      pairs.push({ row, updated });
    }
    await this.applyUpdates(table, pairs, assignments.map(a => a.column));
    const out: Row[] = [];
    if (returning) for (const pair of pairs) out.push(await returning(pair.updated));
    return { rows: out, rowCount: pairs.length };
  }

  private async executeUpdate(stmt: UpdateStatement, params: any[], securityContext?: any): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);
    if (stmt.assignments) return this.executeUpdateGeneral(table, stmt, params, securityContext);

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
    for await (const row of (await this.rowSource(table, where, 'ASC')).rows) {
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
    // The general form: a condition beyond simple comparisons, and/or RETURNING
    const general = stmt.whereExpr !== undefined || stmt.returning !== undefined;
    const returning = stmt.returning ? await this.returningFor(table, stmt.returning, params, securityContext) : null;

    const toDelete: Row[] = [];
    if (general) {
      // Rows the condition matches, among those the caller may see
      for (const row of await this.engine.matchRows(table, stmt.whereExpr, params, securityContext)) {
        if (!this.rls.authorize(table.name, 'DELETE', securityContext, row)) {
          throw new Error(`RLS violation: Unauthorized to DELETE from table "${table.name}"`);
        }
        toDelete.push(row);
      }
    } else {
      const where = this.bindWhere(stmt.where, params, 0).where;
      for await (const row of (await this.rowSource(table, where, 'ASC')).rows) {
        if (matchesWhere(row, where)) {
          if (!this.rls.authorize(table.name, 'DELETE', securityContext, row)) {
            throw new Error(`RLS violation: Unauthorized to DELETE from table "${table.name}"`);
          }
          toDelete.push(row);
        }
      }
    }

    let deletedCount = 0;
    const out: Row[] = [];
    for (const row of toDelete) {
      const pk = row[table.primaryKeyCol];
      if (await table.btree.delete(pk)) {
        for (const index of table.indexes.values()) {
          await this.indexRemove(table, index, row, pk);
        }
        await this.notify(table, row, null);
        deletedCount++;
        if (returning) out.push(await returning(row));
      }
    }

    return { rows: out, rowCount: deletedCount };
  }

  private async executeDropTable(stmt: any): Promise<QueryResult> {
    const success = await this.catalog.dropTable(stmt.tableName);
    if (!success && !stmt.ifExists) {
      if (this.catalog.getView(stmt.tableName)) throw new Error(`"${stmt.tableName}" is a view: use DROP VIEW`);
      throw new Error(`Table "${stmt.tableName}" does not exist`);
    }
    return { rows: [], rowCount: 0 };
  }

  // ---------- Views ----------

  private async executeCreateView(stmt: CreateViewStatement): Promise<QueryResult> {
    const name = stmt.viewName;
    if (this.catalog.getView(name)) {
      if (stmt.ifNotExists) return { rows: [], rowCount: 0 };
      throw new Error(`View "${name}" already exists`);
    }
    if (this.catalog.getTable(name)) throw new Error(`"${name}" is already the name of a table`);
    if (isInternalName(name)) throw new Error(`"${name}" cannot be a view: names starting with ${INTERNAL_PREFIXES.join(', ')} are kept for Antopus itself`);
    // The SELECT must work now: its tables and columns exist, and it names each result column once
    const columns = await this.engine.columnsOf(stmt.query);
    if (stmt.columns && stmt.columns.length !== columns.length) {
      throw new Error(`View "${name}" names ${stmt.columns.length} columns but its SELECT has ${columns.length}`);
    }
    await this.catalog.createView({ name, sql: stmt.sql, columns: stmt.columns });
    return { rows: [], rowCount: 0 };
  }

  private async executeDropView(stmt: DropViewStatement): Promise<QueryResult> {
    if (!(await this.catalog.dropView(stmt.viewName))) {
      if (this.catalog.getTable(stmt.viewName)) throw new Error(`"${stmt.viewName}" is a table, not a view: use DROP TABLE`);
      if (!stmt.ifExists) throw new Error(`View "${stmt.viewName}" does not exist`);
    }
    return { rows: [], rowCount: 0 };
  }

  // ---------- ALTER TABLE ----------

  private async executeAlterTable(stmt: AlterTableStatement): Promise<QueryResult> {
    const table = this.requireTable(stmt.tableName);
    const name = table.name;
    if (isInternalName(name)) throw new Error(`"${name}" is a table Antopus keeps for itself: it cannot be altered`);
    const action = stmt.action;
    // A search index that follows the table reads its rows by table and column name
    const followed = (this.listeners.get(name)?.size ?? 0) > 0;

    if (action.kind === 'ADD_COLUMN') {
      const column = action.column;
      if (column.isNotNull && (await table.btree.count()) > 0) {
        throw new Error(`Cannot add NOT NULL column "${column.name}" to "${name}": its ${await table.btree.count()} rows would have no value for it. Add the column without NOT NULL and fill it`);
      }
      await this.catalog.addColumn(name, column);
    } else if (action.kind === 'RENAME_COLUMN') {
      if (followed) throw new Error(`Cannot rename a column of "${name}": a search index follows this table and reads its columns by name. Drop the search index first`);
      await this.catalog.renameColumn(name, action.from, action.to);
    } else {
      const to = action.newName;
      if (followed) throw new Error(`Cannot rename "${name}": a search index follows this table by name. Drop the search index first`);
      if (isInternalName(to)) throw new Error(`"${to}" cannot be a table name: names starting with ${INTERNAL_PREFIXES.join(', ')} are kept for Antopus itself`);
      await this.catalog.renameTable(name, to);
      // Policies are found by table name: they move with the table
      this.rls.renameTable(name, to);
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

  // ---------- Reads for the ORM ----------
  // The ORM tests every row against its own filter, so these only have to find the right rows
  // cheaply; each applies the SELECT policy like a statement would, and waits for setup and
  // reads one consistent state like execute() does.

  private ormRead<T>(fn: () => Promise<T>): Promise<T> {
    return (async () => {
      await this.ready();
      await this.catalog.init();
      return this.consistentRead(fn);
    })();
  }

  /**
   * @internal Rows whose `column` holds one of `values`, found through the primary key or an
   * index in one pass (keys in order, leaf by leaf), in primary-key order. Null when the column
   * is neither the primary key nor indexed.
   */
  rowsByValues(tableName: string, column: string, values: unknown[], securityContext?: any): Promise<Row[] | null> {
    return this.ormRead(async () => {
      const table = this.requireTable(tableName);
      const pk = table.primaryKeyCol;
      const index = column === pk ? null : table.indexes.get(column);
      if (column !== pk && !index) return null;
      let pks: BTreeKey[] = [];
      const usable = (k: unknown): k is BTreeKey => (typeof k === 'number' && !Number.isNaN(k)) || typeof k === 'string';
      if (!index) {
        for (const v of values) {
          const k = this.coerce(table, pk, v);
          if (usable(k)) pks.push(k);
        }
      } else if (index.isUnique) {
        const keys = [...new Set(values.map(v => this.indexKey(table, column, v)).filter(usable))].sort(compareKeys);
        const found = keys.length > 1 ? await index.btree.getMany(keys) : await Promise.all(keys.map(k => index.btree.get(k)));
        for (const raw of found) if (raw) pks.push(this.decodeUniquePk(table, raw) as BTreeKey);
      } else {
        // Many values each matching many rows: reading the table is cheaper than the lookups
        const expected = values.length * (await this.engine.estimateMatches(index));
        if (expected > (await table.btree.count()) / 3) return null;
        const seen = new Set<string>();
        for (const v of values) {
          if (v === null || v === undefined) continue;
          const prefix = indexValuePart(this.coerce(table, column, v), index.sortable) + '\u0000';
          if (seen.has(prefix)) continue;
          seen.add(prefix);
          for await (const entry of index.btree.scan(prefix, undefined, { keysOnly: false })) {
            if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
            const key = RecordCodec.decode(entry.value)[0];
            if (usable(key)) pks.push(key);
          }
        }
      }
      pks = pks.sort(compareKeys).filter((k, i) => i === 0 || compareKeys(pks[i - 1], k) !== 0);
      const check = this.rls.restricts(table.name, 'SELECT', securityContext);
      const rows: Row[] = [];
      const BATCH = 512;
      for (let at = 0; at < pks.length; at += BATCH) {
        const batch = pks.slice(at, at + BATCH);
        const raws = batch.length > 1 ? await table.btree.getMany(batch) : [await table.btree.get(batch[0])];
        for (const raw of raws) {
          if (!raw) continue;
          const row = this.deserializeRow(table, raw);
          if (check && !this.rls.authorize(table.name, 'SELECT', securityContext, row)) continue;
          rows.push(row);
        }
      }
      return rows;
    });
  }

  /**
   * @internal Walk a table in primary-key order and keep the rows `keep` accepts, stopping once
   * `limit` rows are kept.
   */
  scanRows(tableName: string, keep: (row: Row) => boolean, opts: { limit?: number; direction?: 'ASC' | 'DESC' } = {}, securityContext?: any): Promise<Row[]> {
    return this.ormRead(async () => {
      const table = this.requireTable(tableName);
      const check = this.rls.restricts(table.name, 'SELECT', securityContext);
      const limit = opts.limit ?? Infinity;
      const rows: Row[] = [];
      if (limit <= 0) return rows;
      const entries = opts.direction === 'DESC' ? table.btree.scanReverse() : table.btree.scan();
      for await (const entry of entries) {
        const row = this.deserializeRow(table, entry.value);
        if (check && !this.rls.authorize(table.name, 'SELECT', securityContext, row)) continue;
        if (!keep(row)) continue;
        rows.push(row);
        if (rows.length >= limit) break;
      }
      return rows;
    });
  }

  /**
   * @internal Rows in the order of an indexed column, read by walking the index: the first
   * `wanted` rows `keep` accepts, plus every further row that ties with the last of them (so the
   * caller can break ties its own way). Null when the index cannot give that order (see
   * orderedByIndex): then the caller sorts.
   */
  rowsInIndexOrder(tableName: string, column: string, direction: 'ASC' | 'DESC', wanted: number, keep: (row: Row) => boolean, securityContext?: any): Promise<Row[] | null> {
    return this.ormRead(async () => {
      const table = this.requireTable(tableName);
      if (column === table.primaryKeyCol) return null;
      const index = await this.orderIndex(table, [], { column, direction }, wanted);
      if (!index) return null;
      const partial = (await index.btree.count()) !== (await table.btree.count());
      const check = this.rls.restricts(table.name, 'SELECT', securityContext);
      const rows: Row[] = [];
      if (wanted <= 0) return rows;
      const entries = direction === 'DESC' ? index.btree.scanReverse() : index.btree.scan();
      try {
        for await (const entry of entries) {
          if (!index.isUnique && typeof entry.key === 'string' && entry.key.startsWith('h')) throw UNORDERED;
          if (partial && (typeof entry.key !== 'string' || (entry.key[0] !== 'N' && entry.key[0] !== 's'))) throw UNORDERED;
          const pk = index.isUnique ? this.decodeUniquePk(table, entry.value) : RecordCodec.decode(entry.value)[0];
          if (typeof pk !== 'number' && typeof pk !== 'string') continue;
          const raw = await table.btree.get(pk);
          if (!raw) continue;
          const row = this.deserializeRow(table, raw);
          if (check && !this.rls.authorize(table.name, 'SELECT', securityContext, row)) continue;
          if (!keep(row)) continue;
          // Enough rows: only rows tying with the last one are still wanted
          if (rows.length >= wanted && compareValues(row[column], rows[rows.length - 1][column]) !== 0) break;
          rows.push(row);
        }
      } catch (err) {
        if (err === UNORDERED) return null;
        throw err;
      }
      if (partial && rows.length < wanted) return null;
      return rows;
    });
  }

  /**
   * @internal The number of rows matching simple conditions, counted from an index or the keys
   * without reading rows; null when the rows would have to be read (or a policy must see them).
   */
  countMatching(tableName: string, where: WhereClause[], securityContext?: any): Promise<number | null> {
    return this.ormRead(async () => {
      const table = this.requireTable(tableName);
      if (this.rls.restricts(table.name, 'SELECT', securityContext)) return null;
      if (where.length === 0) return table.btree.count();
      return this.countByIndex(table, where);
    });
  }

  // ---------- Writes for built-in features (the property graph) ----------
  // Same rules as INSERT / UPDATE / DELETE (constraints, every index, row listeners), without
  // building SQL. They must run inside a transaction: the caller groups many of them into one.

  private requireWriteTx(what: string): void {
    if (this.txm && !this.txm.current()) throw new Error(`${what} must run inside a transaction`);
  }

  /** @internal Write one new row as INSERT would; returns it as stored (with its generated key) */
  async insertRow(tableName: string, row: Row, securityContext?: any): Promise<Row> {
    this.requireWriteTx('insertRow');
    return this.writeNewRow(this.requireTable(tableName), { ...row }, securityContext);
  }

  /** @internal Replace a row (as read) by a changed copy with the same primary key; index entries move with it */
  async updateRow(tableName: string, row: Row, updated: Row): Promise<void> {
    this.requireWriteTx('updateRow');
    const table = this.requireTable(tableName);
    if (updated[table.primaryKeyCol] !== row[table.primaryKeyCol]) throw new Error('updateRow cannot change the primary key');
    const changed = table.columns.map(c => c.name).filter(c => JSON.stringify(row[c] ?? null) !== JSON.stringify(updated[c] ?? null));
    if (changed.length === 0) return;
    await this.applyUpdates(table, [{ row, updated: { ...updated } }], changed);
  }

  /** @internal Delete a row (as read) with its index entries; false if it was not there */
  async deleteRow(tableName: string, row: Row): Promise<boolean> {
    this.requireWriteTx('deleteRow');
    const table = this.requireTable(tableName);
    const pk = row[table.primaryKeyCol];
    if (!(await table.btree.delete(pk))) return false;
    for (const index of table.indexes.values()) await this.indexRemove(table, index, row, pk);
    await this.notify(table, row, null);
    return true;
  }

  /** @internal Entries in the index on a column (rows whose value is not NULL), or null without an index */
  countIndexEntries(tableName: string, column: string): Promise<number | null> {
    return this.ormRead(async () => {
      const index = this.requireTable(tableName).indexes.get(column);
      return index ? index.btree.count() : null;
    });
  }

  // ---------- Query planning ----------

  /**
   * The lookup a WHERE clause allows, in order of preference: primary key, index (of several
   * usable indexes the one expected to find the fewest rows), primary-key range, full scan.
   */
  private async simpleAccess(table: TableSchema, where: WhereClause[]): Promise<{ kind: 'pk'; clause: WhereClause } | { kind: 'index'; index: TableIndex; clause: WhereClause } | { kind: 'range' } | { kind: 'scan' }> {
    const pk = table.primaryKeyCol;
    const usable = (w: WhereClause) => !w.isJsonExtract && !w.expr && !w.valueExpr && w.value !== null && w.value !== undefined;

    const pkEq = where.find(w => usable(w) && w.column === pk && w.operator === '=');
    if (pkEq) return { kind: 'pk', clause: pkEq };

    const indexEqs = where.filter(w => usable(w) && w.operator === '=' && table.indexes.has(w.column));
    if (indexEqs.length > 0) {
      let best = indexEqs[0];
      if (indexEqs.length > 1) {
        // Table statistics decide: a unique index finds one row, others about (rows / different values)
        let bestRows = await this.engine.estimateMatches(table.indexes.get(best.column)!);
        for (const candidate of indexEqs.slice(1)) {
          const rows = await this.engine.estimateMatches(table.indexes.get(candidate.column)!);
          if (rows < bestRows) {
            best = candidate;
            bestRows = rows;
          }
        }
      }
      return { kind: 'index', index: table.indexes.get(best.column)!, clause: best };
    }
    const ranged = where.some(w => usable(w) && w.column === pk && ['<', '<=', '>', '>='].includes(w.operator) && ['number', 'string'].includes(typeof this.coerce(table, pk, w.value)));
    return { kind: ranged ? 'range' : 'scan' };
  }

  /**
   * Cheapest way to find the rows a WHERE clause can match (see simpleAccess). Callers still
   * re-check every row with matchesWhere.
   */
  private async rowSource(table: TableSchema, where: WhereClause[], direction: 'ASC' | 'DESC'): Promise<RowSource> {
    const pk = table.primaryKeyCol;
    const usable = (w: WhereClause) => !w.isJsonExtract && !w.expr && !w.valueExpr && w.value !== null && w.value !== undefined;

    const access = await this.simpleAccess(table, where);
    if (access.kind === 'pk') {
      const key = this.coerce(table, pk, access.clause.value);
      return { pkOrdered: true, rows: this.lookupRows(table, [key]) };
    }
    if (access.kind === 'index') {
      return { pkOrdered: access.index.isUnique, rows: this.indexRows(table, access.index, access.clause.value) };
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
    // Keys in order (as a sortable index gives them) are read leaf by leaf
    const keys = pks.filter((k): k is BTreeKey => (typeof k === 'number' && !Number.isNaN(k)) || typeof k === 'string');
    if (keys.length > 1 && keys.length === pks.length && keys.every((k, n) => n === 0 || compareKeys(keys[n - 1], k) < 0)) {
      // Small batches first: a reader that stops early (LIMIT) does not pay for rows it never takes
      for (let at = 0, size = 16; at < keys.length; at += size, size = Math.min(size * 4, 512)) {
        for (const raw of await table.btree.getMany(keys.slice(at, at + size))) if (raw) yield this.deserializeRow(table, raw);
      }
      return;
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
      if (this.catalog.getView(name)) throw new Error(`"${name}" is a view: views can be read with SELECT but not changed`);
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
      // Rows written before a column was added have no value for it: that reads as NULL
      row[table.columns[i].name] = i < values.length ? values[i] : null;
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
