// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// The query engine: everything in SELECT beyond the simple one-table form. Joins, subqueries,
// WITH (also recursive), views, UNION, GROUP BY / HAVING, any expression, EXPLAIN.
//
// A statement is planned and run in one go, for one caller: names are resolved against the
// tables as they are now, so there is no plan to go stale when the schema changes.
//
// Row-level security: every row of a table is read through tableRows() (and the index paths
// next to it), which checks the SELECT policy with the caller's context. Joins, subqueries,
// CTEs and views all read their tables through it; a view runs with the context of whoever
// queries it, never with more.
import type { Catalog, TableIndex, TableSchema } from './catalog.js';
import type { RLSEngine } from '../rls/rls.js';
import { RecordCodec } from '../storage/record.js';
import { BTreeKey, compareKeys } from '../btree/btree.js';
import {
  AGGREGATE_FUNCTIONS,
  Expr,
  FromSource,
  OrderTerm,
  QueryBody,
  QueryItem,
  SQLParser,
  SelectCore,
  SelectQuery,
  exprChildren,
  exprKey,
} from '../parser/sql.js';
import { Accumulator, Call, Row, SCALAR_FUNCTIONS, UNORDERED, accumulateValue, compareValues, finishAggregate, indexValuePart, likeMatch, nullish, str } from './values.js';

/** Bounds that keep one statement from running forever or filling the memory */
export interface SqlLimits {
  /** Steps a WITH RECURSIVE query may take before it is stopped (default 10 000) */
  recursion: number;
  /** Rows a WITH RECURSIVE query may produce in total (default 1 000 000) */
  recursiveRows: number;
  /** Row combinations the joins of one statement may look at (default 10 000 000) */
  joinRows: number;
}

export const DEFAULT_SQL_LIMITS: SqlLimits = { recursion: 10_000, recursiveRows: 1_000_000, joinRows: 10_000_000 };

/** One line of EXPLAIN */
export interface PlanRow {
  id: number;
  /** The step this one is part of (0 = the statement itself) */
  parent: number;
  /** Table, view or WITH name this step reads, if any */
  table: string | null;
  /** 'full scan', 'primary key lookup', 'primary key range', 'index lookup', 'index order', 'hash join', 'nested loop', ... */
  scan: string | null;
  /** The index used, if any */
  index: string | null;
  /** 'INNER', 'LEFT' or 'CROSS' for a joined table */
  join: string | null;
  /** Rows the step is expected to read (null when not known, or hidden by row-level security) */
  estimatedRows: number | null;
  detail: string;
}

/** What the engine needs from the statement executor */
export interface EngineHost {
  catalog: Catalog;
  rls: RLSEngine;
  limits: SqlLimits;
  deserializeRow(table: TableSchema, buffer: Uint8Array): Row;
  coerce(table: TableSchema, column: string, value: unknown): unknown;
  decodeUniquePk(table: TableSchema, raw: Uint8Array): unknown;
}

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
/** In-memory loops (join probes, recursion steps) give the event loop a turn this often */
const YIELD_EVERY = 4096;
const MAX_VIEW_DEPTH = 16;
/** Indexes up to this size get an exact count of their different values; bigger ones an estimate */
const EXACT_STATS_UP_TO = 50_000;

// ---------- Values ----------

const isNumberLike = (v: unknown): v is number | bigint | boolean => typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean';
const isNumericText = (s: string): boolean => s.trim() !== '' && Number.isFinite(Number(s));

/** Equality between two values that are not NULL: 1 = '1', but '' is not 0 and objects only equal themselves */
function looseEq(a: any, b: any): boolean {
  if (isNumberLike(a)) {
    if (isNumberLike(b)) return Number(a) === Number(b);
    return typeof b === 'string' && isNumericText(b) && Number(b) === Number(a);
  }
  if (typeof a === 'string') {
    if (typeof b === 'string') return a === b;
    return isNumberLike(b) && isNumericText(a) && Number(a) === Number(b);
  }
  return a === b;
}

/** Order of two values that are not NULL, or null when they cannot be compared */
function looseOrder(a: any, b: any): number | null {
  const an = isNumberLike(a) || (typeof a === 'string' && isNumberLike(b) && isNumericText(a));
  const bn = isNumberLike(b) || (typeof b === 'string' && isNumberLike(a) && isNumericText(b));
  if (an && bn) return Number(a) - Number(b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if ((isNumberLike(a) || typeof a === 'string') && (isNumberLike(b) || typeof b === 'string')) return compareValues(a, b);
  return null;
}

/** SQL truth of a value: true, false, or null for NULL */
export function truth(v: any): boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'bigint') return v !== 0n;
  if (typeof v === 'string') return isNumericText(v) && Number(v) !== 0;
  return true;
}

function arithmetic(op: string, a: any, b: any): any {
  if (nullish(a) || nullish(b)) return null;
  if (typeof a === 'bigint' && typeof b === 'bigint') {
    switch (op) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      case '/':
        return b === 0n ? null : a / b;
      default:
        return b === 0n ? null : a % b;
    }
  }
  const x = Number(a);
  const y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  switch (op) {
    case '+':
      return x + y;
    case '-':
      return x - y;
    case '*':
      return x * y;
    case '/':
      return y === 0 ? null : x / y;
    default:
      return y === 0 ? null : x % y;
  }
}

/** A set of values with the equality of looseEq (so `1 IN ('1')` holds), without comparing every pair */
class LooseSet {
  private exact = new Set<string>();
  private numericText = new Set<number>();
  private other: unknown[] = [];
  hasNull = false;
  /** The values that are not NULL, as given */
  readonly values: any[] = [];

  add(v: any): void {
    if (nullish(v)) {
      this.hasNull = true;
      return;
    }
    this.values.push(v);
    if (isNumberLike(v)) this.exact.add('n' + Number(v));
    else if (typeof v === 'string') {
      this.exact.add('s' + v);
      if (isNumericText(v)) this.numericText.add(Number(v));
    } else this.other.push(v);
  }

  has(v: any): boolean {
    if (isNumberLike(v)) return this.exact.has('n' + Number(v)) || this.numericText.has(Number(v));
    if (typeof v === 'string') return this.exact.has('s' + v) || (isNumericText(v) && this.exact.has('n' + Number(v)));
    return this.other.includes(v);
  }

  /** x IN (set): true, false, or null (unknown) as SQL has it */
  contains(v: any): boolean | null {
    if (nullish(v)) return null;
    if (this.has(v)) return true;
    return this.hasNull ? null : false;
  }
}

/** Rows grouped by a join key, found again with the equality of looseEq */
class LooseMap {
  private exact = new Map<string, Row[]>();
  private numericText = new Map<number, Row[]>();

  private static push(map: Map<any, Row[]>, key: any, row: Row): void {
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }

  add(key: any, row: Row): void {
    if (nullish(key)) return;
    if (isNumberLike(key)) LooseMap.push(this.exact, 'n' + Number(key), row);
    else if (typeof key === 'string') {
      LooseMap.push(this.exact, 's' + key, row);
      if (isNumericText(key)) LooseMap.push(this.numericText, Number(key), row);
    }
    // Other values (objects, bytes) only ever equal themselves: they never join
  }

  get(key: any): Row[] {
    if (isNumberLike(key)) {
      const a = this.exact.get('n' + Number(key));
      const b = this.numericText.get(Number(key));
      return a && b ? [...a, ...b] : a ?? b ?? [];
    }
    if (typeof key === 'string') {
      const a = this.exact.get('s' + key);
      const b = isNumericText(key) ? this.exact.get('n' + Number(key)) : undefined;
      return a && b ? [...a, ...b] : a ?? b ?? [];
    }
    return [];
  }
}

/**
 * Set a value of a result row. A column called "__proto__" (possible in tables made through the
 * API) must become an ordinary value of the row, never its prototype.
 */
function setOwn(row: Row, name: string, value: any): void {
  if (name === '__proto__') Object.defineProperty(row, name, { value, enumerable: true, writable: true, configurable: true });
  else row[name] = value;
}

/** Text that is the same for two rows exactly when all their values are the same */
function valuesKey(values: any[]): string {
  return JSON.stringify(values, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? `x${Buffer.from(v).toString('hex')}` : v === undefined ? null : v));
}

// ---------- Planning structures ----------

/** The values of one combination of rows: one per table in FROM, plus the enclosing query's */
interface Frame {
  rows: (Row | null)[];
  parent: Frame | null;
  /** Results of the subqueries the expressions of this frame use */
  subs: any[];
  /** Results of the aggregate functions (frames that stand for a group) */
  aggs?: any[];
}

type Fn = (f: Frame) => any;

interface SubSlot {
  slot: number;
  kind: 'scalar' | 'exists' | 'in';
  plan: QueryPlan;
  /** Result when it does not depend on the row (worked out once) */
  cached?: { value: any };
}

/** A compiled expression: call prepare() for the frame first when it has subqueries */
interface Compiled {
  fn: Fn;
  subs: SubSlot[];
  /** Tables of this query the expression reads (their positions in FROM) */
  refs: Set<number>;
  /** Reads a column of an enclosing query */
  outer: boolean;
  /** Contains an aggregate function */
  agg: boolean;
  /** The expression this was compiled from */
  expr?: Expr;
}

interface Source {
  /** The name columns are qualified with: the alias, else the table name */
  alias: string;
  columns: string[];
  /** A stored table */
  table?: TableSchema;
  /** A view, WITH table or subquery in FROM: its rows, worked out when first needed */
  derived?: {
    rows(exec: Exec, parent: Frame | null): Promise<Row[]>;
    /** The rows depend on the row of the enclosing query */
    correlated: boolean;
    /** Changes whenever the rows may have changed while the statement runs (rounds of a recursion) */
    stamp(exec: Exec): unknown;
    what: string;
  };
  /** Only reachable as alias.column (the `excluded` row of ON CONFLICT) */
  hidden?: boolean;
  /** Columns the statement reads from this table */
  used: Set<string>;
}

interface AggSlot {
  key: string;
  call: Call;
  arg: Compiled | null;
}

/** One query level: its tables, and what was learned while compiling its expressions */
class Block {
  sources: Source[] = [];
  slots = 0;
  /** Some expression reads a column of an enclosing query */
  correlated = false;
  aggs: AggSlot[] = [];
  /** Reads the rows of the current round of a WITH RECURSIVE (here or in a subquery): never reuse a result */
  volatile = false;
  /** Subqueries already planned in this query, so one that is compiled twice (to pick a lookup, then to check rows) runs once */
  subqueries = new Map<SelectQuery, SubSlot>();
  /** Names given in the select list (AS name), usable in HAVING and ORDER BY where no column has that name */
  aliases = new Map<string, Compiled>();
  constructor(public parent: Block | null, public ctes: Map<string, CteBinding>) {}
}

interface CteBinding {
  name: string;
  columns: string[];
  rows(exec: Exec): Promise<Row[]>;
  /** The rows of the current round, read by the recursive SELECT itself */
  recursive: boolean;
  /** Its SELECT reads such rows, so it is worked out again on every read */
  volatile: boolean;
}

type Access =
  | { kind: 'scan'; direction: 'ASC' | 'DESC' }
  | { kind: 'pk-eq'; value: Compiled }
  | { kind: 'pk-in'; values: Compiled[] | SubSlot }
  | { kind: 'pk-range'; lower: Compiled[]; upper: Compiled[]; direction: 'ASC' | 'DESC' }
  | { kind: 'index-eq'; index: TableIndex; value: Compiled }
  | { kind: 'index-in'; index: TableIndex; values: Compiled[] | SubSlot }
  | { kind: 'index-order'; index: TableIndex; direction: 'ASC' | 'DESC'; nullRows: boolean }
  | { kind: 'hash'; inner: Compiled; outer: Compiled }
  | { kind: 'loop' };

interface Level {
  source: Source;
  join: 'INNER' | 'LEFT' | 'CROSS' | null;
  access: Access;
  /** Read the answer from the index or key alone, without fetching rows */
  indexOnly: boolean;
  /** Conditions of ON: decide whether a row of this table matches */
  on: Compiled[];
  /** Conditions of WHERE that can be checked once this table is bound */
  where: Compiled[];
  cache?: { parent: Frame | null; stamp: unknown; rows?: Row[]; map?: LooseMap };
}

interface QueryPlan {
  columns: string[];
  /** Depends on the row of an enclosing query, so it must run once per row */
  correlated: boolean;
  /** Reads the current round of a WITH RECURSIVE: its result is never kept */
  volatile: boolean;
  /** @param wanted stop after this many rows when the order allows it */
  run(parent: Frame | null, wanted?: number): Promise<Row[]>;
}

/** One statement being planned and run */
class Exec {
  ticks = 0;
  work = 0;
  viewDepth = 0;
  cteRows = new Map<CteBinding, Row[]>();
  plan: PlanRow[] = [];
  /** Step that new EXPLAIN lines belong to */
  planParent = 0;
  /** Above 0 while parts of a condition are compiled a second time (to pick a lookup): no EXPLAIN lines then */
  quiet = 0;
  /** Counts the rounds of a WITH RECURSIVE, so nothing worked out from an earlier round is reused */
  round = 0;

  constructor(
    public params: any[],
    public ctx: any,
    /** EXPLAIN: plan only, read no rows */
    public explain: boolean,
    public limits: SqlLimits
  ) {}

  note(fields: Partial<PlanRow> & { detail: string }): number {
    if (this.quiet > 0) return this.planParent;
    const id = this.plan.length + 1;
    this.plan.push({ id, parent: this.planParent, table: null, scan: null, index: null, join: null, estimatedRows: null, ...fields });
    return id;
  }

  /** Count one row combination looked at by a join; stops a statement that got out of hand */
  step(): void {
    if (++this.work > this.limits.joinRows) {
      throw new Error(`The statement looked at more than ${this.limits.joinRows} row combinations in its joins and was stopped (limits.joinRows). Add a join condition or an index, or raise the limit`);
    }
  }
}

export class QueryEngine {
  private viewQueries = new Map<string, SelectQuery>();
  private indexStats = new WeakMap<TableIndex, { entries: number; distinct: number }>();
  private parser = new SQLParser();

  constructor(private host: EngineHost) {}

  // ---------- Entry points ----------

  async select(query: SelectQuery, params: any[], ctx: any): Promise<{ rows: Row[]; columns: string[] }> {
    const exec = new Exec(params, ctx, false, this.host.limits);
    const plan = await this.planQuery(query, null, new Map(), exec);
    return { rows: await plan.run(null), columns: plan.columns };
  }

  /** The plan of a query, without running it (no row is read) */
  async explain(query: SelectQuery, params: any[], ctx: any): Promise<PlanRow[]> {
    const exec = new Exec(params, ctx, true, this.host.limits);
    await this.planQuery(query, null, new Map(), exec);
    return exec.plan;
  }

  /** The result columns of a query (checks that it can be planned at all; used by CREATE VIEW) */
  async columnsOf(query: SelectQuery): Promise<string[]> {
    const exec = new Exec([], undefined, true, this.host.limits);
    // The view being made counts as one level itself, so a view that can be created can also be read
    exec.viewDepth = 1;
    return (await this.planQuery(query, null, new Map(), exec)).columns;
  }

  /**
   * Rows of a table that a condition matches and the caller may see, found through the planner
   * (key and index lookups). For UPDATE and DELETE with conditions beyond the simple form.
   */
  async matchRows(table: TableSchema, where: Expr | undefined, params: any[], ctx: any): Promise<Row[]> {
    const core: SelectCore = { kind: 'select', distinct: false, items: [{ expr: { kind: 'star' }, text: '*' }], from: { kind: 'table', name: table.name }, joins: [], where };
    return (await this.select({ type: 'QUERY', body: core }, params, ctx)).rows;
  }

  /**
   * Expressions over given rows instead of a FROM clause: SET values, RETURNING lists and
   * ON CONFLICT conditions. Subqueries inside them read their tables under row-level security.
   */
  rowScope(sources: { alias: string; table: TableSchema; hidden?: boolean }[], params: any[], ctx: any): RowScope {
    const exec = new Exec(params, ctx, false, this.host.limits);
    const block = new Block(null, new Map());
    block.sources = sources.map(s => ({ alias: s.alias, columns: s.table.columns.map(c => c.name), table: s.table, hidden: s.hidden, used: new Set<string>() }));
    const frame = (rows: (Row | null)[]): Frame => ({ rows, parent: null, subs: [] });
    return {
      expr: async (expr: Expr) => {
        const compiled = await this.compile(expr, block, exec, false);
        return async rows => {
          const f = frame(rows);
          await this.prepare(f, compiled.subs);
          return compiled.fn(f) ?? null;
        };
      },
      items: async (items: QueryItem[]) => {
        const out = await this.compileItems(items, block, exec, false);
        return {
          columns: out.map(o => o.name),
          project: async rows => {
            const f = frame(rows);
            const row: Row = {};
            for (const o of out) {
              await this.prepare(f, o.compiled.subs);
              setOwn(row, o.name, o.compiled.fn(f) ?? null);
            }
            return row;
          },
        };
      },
    };
  }

  // ---------- Statistics ----------

  /**
   * About how many different values an index holds. Unique indexes: one per entry. Others are
   * counted exactly in one pass over the keys while the index is small (up to 50 000 entries);
   * for bigger ones the number is estimated from how long the runs of equal values are at the
   * start and at the end of the index, which is rough when the values are unevenly spread. The
   * number is kept, and worked out again once the index has grown or shrunk by a quarter.
   */
  async estimateDistinct(index: TableIndex): Promise<number> {
    const entries = await index.btree.count();
    if (index.isUnique || entries === 0) return entries;
    const known = this.indexStats.get(index);
    if (known && Math.abs(known.entries - entries) <= Math.max(64, known.entries / 4)) return known.distinct;
    const valueOf = (key: BTreeKey) => (typeof key === 'string' ? key.slice(0, key.indexOf('\u0000')) : String(key));
    let distinct: number;
    if (entries <= EXACT_STATS_UP_TO) {
      distinct = 0;
      let last: string | undefined;
      for await (const entry of index.btree.scan(undefined, undefined, { keysOnly: true })) {
        const value = valueOf(entry.key);
        if (value !== last) distinct++;
        last = value;
      }
    } else {
      // Runs of equal values that lie completely inside a window tell how many rows share a value
      const WINDOW = 512;
      let runs = 0;
      let inRuns = 0;
      const seen = new Set<string>();
      for (const entriesOf of [index.btree.scan(undefined, undefined, { keysOnly: true }), index.btree.scanReverse(undefined, undefined, { keysOnly: true })]) {
        let last: string | undefined;
        let length = 0;
        let read = 0;
        for await (const entry of entriesOf) {
          const value = valueOf(entry.key);
          seen.add(value);
          if (value !== last) {
            // The run before this one is complete (the first run starts at the edge of the index)
            if (last !== undefined) {
              runs++;
              inRuns += length;
            }
            last = value;
            length = 0;
          }
          length++;
          if (++read >= WINDOW) break;
        }
      }
      // No complete run: every value has at least a window full of rows
      const perValue = runs > 0 ? inRuns / runs : WINDOW;
      distinct = Math.max(seen.size, Math.round(entries / perValue));
    }
    distinct = Math.max(1, Math.min(entries, distinct));
    this.indexStats.set(index, { entries, distinct });
    return distinct;
  }

  /**
   * Whether walking a (non-unique) index gives rows in ORDER BY order: only numbers and text are
   * stored that way. One look at where anything else (booleans, very long text, JSON) would sit.
   */
  async indexInOrder(index: TableIndex): Promise<boolean> {
    if (index.isUnique) return true;
    if (!index.sortable) return false;
    // Entry keys start with a type letter: 'N' numbers, then 'b', 'h', 'j', 'n', then 's' text
    for await (const entry of index.btree.scan('O', undefined, { keysOnly: true })) {
      return typeof entry.key !== 'string' || entry.key >= 's';
    }
    return true;
  }

  /** Rows an equality lookup through this index is expected to find */
  async estimateMatches(index: TableIndex): Promise<number> {
    if (index.isUnique) return 1;
    const entries = await index.btree.count();
    return entries === 0 ? 0 : entries / (await this.estimateDistinct(index));
  }

  // ---------- Query planning ----------

  private async planQuery(query: SelectQuery, parent: Block | null, outerCtes: Map<string, CteBinding>, exec: Exec): Promise<QueryPlan> {
    let ctes = outerCtes;
    if (query.with) {
      ctes = new Map(outerCtes);
      for (const table of query.with.tables) {
        ctes.set(table.name, await this.planCte(table.name, table.columns, table.query, query.with.recursive, ctes, exec));
      }
    }

    const hasLimit = query.limit !== undefined;
    let body: BodyPlan;
    if (query.body.kind === 'select') {
      body = await this.planCore(query.body, parent, ctes, exec, query.orderBy, hasLimit);
    } else {
      const inner = await this.planBody(query.body, parent, ctes, exec);
      const order = (query.orderBy ?? []).map(term => {
        const at = this.outputPosition(term.expr, inner.columns, undefined);
        if (at === null) throw new Error(`ORDER BY of a UNION must name a result column or its position, got ${exprKey(term.expr)}`);
        return { column: inner.columns[at], direction: term.direction };
      });
      if (order.length) exec.note({ detail: `SORT (${order.map(o => `${o.column} ${o.direction}`).join(', ')})` });
      body = {
        columns: inner.columns,
        correlated: inner.correlated,
        volatile: inner.volatile,
        run: async parentFrame => {
          const rows = await inner.run(parentFrame);
          if (order.length) {
            rows.sort((a, b) => {
              for (const o of order) {
                const c = compareValues(a[o.column], b[o.column]);
                if (c !== 0) return o.direction === 'ASC' ? c : -c;
              }
              return 0;
            });
          }
          return rows;
        },
      };
    }

    const count = (expr: Expr | undefined, what: string): number | undefined => {
      if (!expr) return undefined;
      let value: any;
      if (expr.kind === 'literal') value = expr.value;
      else if (expr.kind === 'param') value = this.param(expr.index, exec);
      else throw new Error(`${what} must be a number or a parameter`);
      if (nullish(value)) return undefined;
      if (typeof value === 'bigint') value = Number(value);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`${what} must be a whole number that is not negative, got ${JSON.stringify(typeof value === 'number' ? value : String(value))}`);
      return value;
    };
    const limit = count(query.limit, 'LIMIT');
    const offset = count(query.offset, 'OFFSET') ?? 0;
    if (hasLimit || query.offset) {
      const shown = (expr: Expr | undefined, value: number | undefined) => (expr?.kind === 'param' && exec.explain ? '?' : value ?? 'none');
      exec.note({ detail: `LIMIT ${shown(query.limit, limit)}${query.offset ? ` OFFSET ${shown(query.offset, offset)}` : ''}` });
    }

    return {
      columns: body.columns,
      correlated: body.correlated,
      volatile: body.volatile,
      run: async (parentFrame, wanted) => {
        const own = limit === undefined ? Infinity : offset + limit;
        // A caller that only needs the first rows (EXISTS) can stop early too
        const need = Math.min(own, wanted === undefined ? Infinity : offset + wanted);
        const rows = await body.run(parentFrame, need);
        return offset || rows.length > own ? rows.slice(offset, limit === undefined ? undefined : offset + limit) : rows;
      },
    };
  }

  /** UNION / UNION ALL of SELECTs */
  private async planBody(body: QueryBody, parent: Block | null, ctes: Map<string, CteBinding>, exec: Exec): Promise<BodyPlan> {
    if (body.kind === 'select') return this.planCore(body, parent, ctes, exec, undefined, false);
    const id = exec.note({ detail: body.all ? 'UNION ALL' : 'UNION (duplicates removed)' });
    const outerParent = exec.planParent;
    exec.planParent = id;
    const left = await this.planBody(body.left, parent, ctes, exec);
    const right = await this.planBody(body.right, parent, ctes, exec);
    exec.planParent = outerParent;
    if (left.columns.length !== right.columns.length) {
      throw new Error(`Both sides of UNION need the same number of columns (${left.columns.length} and ${right.columns.length})`);
    }
    const columns = left.columns;
    return {
      columns,
      correlated: left.correlated || right.correlated,
      volatile: left.volatile || right.volatile,
      run: async parentFrame => {
        const rows = await left.run(parentFrame);
        for (const row of await right.run(parentFrame)) {
          // The names of the first SELECT are the names of the result
          const out: Row = {};
          right.columns.forEach((name, i) => setOwn(out, columns[i], row[name]));
          rows.push(out);
        }
        if (body.all) return rows;
        const seen = new Set<string>();
        return rows.filter(row => {
          const key = valuesKey(columns.map(c => row[c]));
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      },
    };
  }

  /** A table of WITH: worked out once per statement, when first read */
  private async planCte(name: string, columnNames: string[] | undefined, query: SelectQuery, recursive: boolean, ctes: Map<string, CteBinding>, exec: Exec): Promise<CteBinding> {
    const rename = (plan: { columns: string[] }): string[] => {
      if (!columnNames) return plan.columns;
      if (columnNames.length !== plan.columns.length) throw new Error(`WITH ${name} names ${columnNames.length} columns but its SELECT has ${plan.columns.length}`);
      return columnNames;
    };
    const mapped = (rows: Row[], from: string[], to: string[]): Row[] => {
      if (from === to || from.every((c, i) => c === to[i])) return rows;
      return rows.map(row => {
        const out: Row = {};
        from.forEach((c, i) => setOwn(out, to[i], row[c]));
        return out;
      });
    };
    const outerParent = exec.planParent;
    const body = query.body;
    const selfReference = recursive && body.kind === 'compound' && this.bodyReads(body.right, name);
    if (!selfReference) {
      if (recursive && this.queryReads(query, name)) {
        throw new Error(`WITH RECURSIVE ${name} must have the form: <first SELECT> UNION [ALL] <SELECT that reads ${name}>`);
      }
      exec.planParent = exec.note({ table: name, scan: 'materialized', detail: `WITH ${name}` });
      const plan = await this.planQuery(query, null, ctes, exec);
      exec.planParent = outerParent;
      const columns = rename(plan);
      const binding: CteBinding = {
        name,
        columns,
        recursive: false,
        volatile: plan.volatile,
        rows: async e => {
          let rows = plan.volatile ? undefined : e.cteRows.get(binding);
          if (!rows) {
            rows = mapped(await plan.run(null), plan.columns, columns);
            e.cteRows.set(binding, rows);
          }
          return rows;
        },
      };
      return binding;
    }

    // WITH RECURSIVE name AS (anchor UNION [ALL] step): the step reads the rows of the last round
    if (query.with || query.orderBy || query.limit || query.offset) throw new Error(`WITH RECURSIVE ${name}: put ORDER BY and LIMIT on the statement that reads ${name}, not inside it`);
    if (this.bodyReads(body.left, name)) throw new Error(`WITH RECURSIVE ${name}: the first SELECT (before UNION) must not read ${name}`);
    exec.planParent = exec.note({ table: name, scan: 'recursive', detail: `WITH RECURSIVE ${name} (stops after ${exec.limits.recursion} steps)` });
    const anchor = await this.planBody(body.left, null, ctes, exec);
    const columns = rename(anchor);
    const working: CteBinding = { name, columns, recursive: true, volatile: true, rows: async e => e.cteRows.get(working) ?? [] };
    const inner = new Map(ctes);
    inner.set(name, working);
    const stepPlan = await this.planBody(body.right, null, inner, exec);
    exec.planParent = outerParent;
    if (stepPlan.columns.length !== columns.length) {
      throw new Error(`WITH RECURSIVE ${name}: both sides of UNION need the same number of columns (${columns.length} and ${stepPlan.columns.length})`);
    }
    const limits = exec.limits;
    const binding: CteBinding = {
      name,
      columns,
      recursive: false,
      volatile: false,
      rows: async e => {
        const done = e.cteRows.get(binding);
        if (done) return done;
        const seen = body.all ? null : new Set<string>();
        const fresh = (rows: Row[]): Row[] => {
          if (!seen) return rows;
          return rows.filter(row => {
            const key = valuesKey(columns.map(c => row[c]));
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        };
        const result = fresh(mapped(await anchor.run(null), anchor.columns, columns));
        let round = result;
        for (let steps = 1; round.length > 0; steps++) {
          if (steps > limits.recursion) {
            throw new Error(`WITH RECURSIVE ${name} did not finish within ${limits.recursion} steps and was stopped (limits.recursion). Check that it has a condition that ends it, or raise the limit`);
          }
          e.cteRows.set(working, round);
          e.round++;
          round = fresh(mapped(await stepPlan.run(null), stepPlan.columns, columns));
          if (result.length + round.length > limits.recursiveRows) {
            throw new Error(`WITH RECURSIVE ${name} produced more than ${limits.recursiveRows} rows and was stopped (limits.recursiveRows)`);
          }
          for (const row of round) result.push(row);
          // A long recursion must not block everything else in the process
          if (steps % 64 === 0) await yieldToEventLoop();
        }
        e.cteRows.delete(working);
        e.cteRows.set(binding, result);
        return result;
      },
    };
    return binding;
  }

  /** Whether a query reads the table `name` in any FROM (used to recognise recursion) */
  private queryReads(query: SelectQuery, name: string): boolean {
    if (query.with?.tables.some(t => this.queryReads(t.query, name))) return true;
    return this.bodyReads(query.body, name);
  }

  private bodyReads(body: QueryBody, name: string): boolean {
    if (body.kind === 'compound') return this.bodyReads(body.left, name) || this.bodyReads(body.right, name);
    const sourceReads = (s: FromSource): boolean => (s.kind === 'table' ? s.name === name : this.queryReads(s.query, name));
    if (body.from && sourceReads(body.from)) return true;
    if (body.joins.some(j => sourceReads(j.source))) return true;
    const exprReads = (e: Expr | undefined): boolean => {
      if (!e) return false;
      if ((e.kind === 'subquery' || e.kind === 'exists') && this.queryReads(e.query, name)) return true;
      if (e.kind === 'in' && e.query && this.queryReads(e.query, name)) return true;
      return exprChildren(e).some(exprReads);
    };
    return body.items.some(i => exprReads(i.expr)) || exprReads(body.where) || exprReads(body.having) || (body.groupBy ?? []).some(exprReads) || body.joins.some(j => exprReads(j.on));
  }

  /** A table, view, WITH table or subquery named in FROM */
  private async planSource(from: FromSource, block: Block, exec: Exec): Promise<Source> {
    if (from.kind === 'subquery') {
      const outerParent = exec.planParent;
      exec.planParent = exec.note({ table: from.alias, scan: 'materialized', detail: `SUBQUERY ${from.alias}` });
      // Not LATERAL: it may read the enclosing query's rows, but not the tables next to it
      const plan = await this.planQuery(from.query, block.parent, block.ctes, exec);
      exec.planParent = outerParent;
      if (plan.volatile) block.volatile = true;
      return { alias: from.alias, columns: plan.columns, derived: { rows: (_e, parent) => plan.run(parent), correlated: plan.correlated, stamp: e => (plan.volatile ? e.round : 0), what: 'subquery' }, used: new Set() };
    }
    const alias = from.alias ?? from.name;
    const cte = block.ctes.get(from.name);
    if (cte) {
      if (cte.volatile) block.volatile = true;
      return { alias, columns: cte.columns, derived: { rows: e => cte.rows(e), correlated: false, stamp: e => (cte.volatile ? e.round : 0), what: cte.recursive ? 'recursive' : 'with' }, used: new Set() };
    }
    const table = this.host.catalog.getTable(from.name);
    if (table) return { alias, columns: table.columns.map(c => c.name), table, used: new Set() };
    const view = this.host.catalog.getView(from.name);
    if (!view) throw new Error(`Table "${from.name}" does not exist`);

    if (exec.viewDepth >= MAX_VIEW_DEPTH) throw new Error(`Views are nested more than ${MAX_VIEW_DEPTH} deep at "${view.name}"`);
    const outerParent = exec.planParent;
    exec.planParent = exec.note({ table: view.name, scan: 'materialized', detail: `VIEW ${view.name}` });
    exec.viewDepth++;
    let plan: QueryPlan;
    try {
      let query = this.viewQueries.get(view.sql);
      if (!query) {
        const parsed = this.parser.parse(`CREATE VIEW v AS ${view.sql}`);
        if (parsed.type !== 'CREATE_VIEW') throw new Error('its stored SELECT cannot be read');
        query = parsed.query;
        if (this.viewQueries.size >= 256) this.viewQueries.clear();
        this.viewQueries.set(view.sql, query);
      }
      // A view sees the tables as its caller does (row-level security included), not the caller's WITH tables
      plan = await this.planQuery(query, null, new Map(), exec);
    } catch (err) {
      const message = (err as Error).message;
      // Said once, at the view where it went wrong
      if (message.startsWith('View "') || message.startsWith('Views are nested')) throw err;
      throw new Error(`View "${view.name}" cannot be used: ${message} (was a table or column it reads dropped or renamed?)`);
    } finally {
      exec.viewDepth--;
      exec.planParent = outerParent;
    }
    let columns = plan.columns;
    if (view.columns) {
      if (view.columns.length !== plan.columns.length) throw new Error(`View "${view.name}" names ${view.columns.length} columns but its SELECT now has ${plan.columns.length}`);
      columns = view.columns;
    }
    const names = plan.columns;
    return {
      alias,
      columns,
      derived: {
        correlated: false,
        stamp: () => 0,
        what: 'view',
        rows: async () => {
          const rows = await plan.run(null);
          if (columns === names) return rows;
          return rows.map(row => {
            const out: Row = {};
            names.forEach((c, i) => setOwn(out, columns[i], row[c]));
            return out;
          });
        },
      },
      used: new Set(),
    };
  }

  /** One SELECT ... FROM ... WHERE ... GROUP BY ... HAVING, with the statement's ORDER BY when it is the whole statement */
  private async planCore(core: SelectCore, parent: Block | null, ctes: Map<string, CteBinding>, exec: Exec, orderBy: OrderTerm[] | undefined, hasLimit: boolean): Promise<BodyPlan> {
    const block = new Block(parent, ctes);
    const stepId = exec.note({ detail: 'SELECT' });
    const outerParent = exec.planParent;
    exec.planParent = stepId;

    // FROM
    const joinTypes: Level['join'][] = [];
    const add = async (from: FromSource, join: Level['join']) => {
      const source = await this.planSource(from, block, exec);
      if (block.sources.some(s => s.alias === source.alias)) throw new Error(`"${source.alias}" names two tables in FROM: give one of them an alias`);
      block.sources.push(source);
      joinTypes.push(join);
    };
    if (core.from) await add(core.from, null);
    // The conditions of a join may only read the tables up to and including the joined one
    const onConditions: Compiled[][] = [[]];
    for (const join of core.joins) {
      await add(join.source, join.type);
      const list: Compiled[] = [];
      for (const part of join.on ? conjuncts(join.on) : []) list.push(await this.compile(part, block, exec, false));
      onConditions.push(list);
    }

    // Select list, WHERE, GROUP BY, HAVING, ORDER BY
    const items = await this.compileItems(core.items, block, exec, true);
    const columns = items.map(i => i.name);
    const where: Compiled[] = [];
    for (const part of core.where ? conjuncts(core.where) : []) where.push(await this.compile(part, block, exec, false));

    /** An alias or position from the select list, where SQL allows one in place of an expression */
    const itemFor = (expr: Expr): number | null => {
      if (expr.kind === 'column' && this.resolvable(expr.name, block)) return null;
      return this.outputPosition(expr, columns, core.items);
    };
    const groupBy: Compiled[] = [];
    for (const expr of core.groupBy ?? []) {
      const at = itemFor(expr);
      if (at !== null && items[at].compiled.agg) throw new Error(`GROUP BY cannot use "${columns[at]}": it is an aggregate`);
      groupBy.push(at !== null ? items[at].compiled : await this.compile(expr, block, exec, false));
    }
    // From here on (HAVING, ORDER BY) a name of the select list may stand for its expression
    for (const item of items) if (item.expr && item.expr.kind !== 'column') block.aliases.set(item.name, item.compiled);
    const having = core.having ? await this.compile(core.having, block, exec, true) : null;
    const order: { at: number | null; compiled: Compiled | null; direction: 'ASC' | 'DESC'; expr: Expr }[] = [];
    for (const term of orderBy ?? []) {
      const at = this.outputPosition(term.expr, columns, core.items);
      if (at !== null) {
        order.push({ at, compiled: null, direction: term.direction, expr: term.expr });
      } else {
        if (core.distinct) throw new Error(`ORDER BY ${exprKey(term.expr)} must be in the select list of a SELECT DISTINCT`);
        order.push({ at: null, compiled: await this.compile(term.expr, block, exec, true), direction: term.direction, expr: term.expr });
      }
    }
    const aggregate = core.groupBy !== undefined || having !== null || block.aggs.length > 0;

    // Access paths and join methods
    const n = block.sources.length;
    const levels: Level[] = [];
    for (let i = 0; i < n; i++) {
      const levelWhere = where.filter(c => (c.refs.size === 0 ? i === 0 : Math.max(...c.refs) === i));
      levels.push({ source: block.sources[i], join: joinTypes[i], access: { kind: 'scan', direction: 'ASC' }, indexOnly: false, on: onConditions[i], where: levelWhere });
    }
    // An ORDER BY on one column of the first table can be answered by reading that table in order
    let ordered: { level0: Access; satisfied: boolean } | null = null;
    const orderColumn = this.orderColumn(order, items, block, aggregate);
    for (let i = 0; i < n; i++) {
      const level = levels[i];
      const picked = await this.pickAccess(level, i, core, block, exec, i === 0 ? orderColumn : null, hasLimit);
      level.access = picked.access;
      level.indexOnly = picked.indexOnly;
      if (i === 0 && picked.ordered) ordered = { level0: picked.access, satisfied: true };
      this.noteLevel(level, picked.estimate, exec);
    }
    if (aggregate) exec.note({ detail: core.groupBy ? `GROUP BY ${core.groupBy.map(exprKey).join(', ')}` : 'AGGREGATE (one row)' });
    if (core.distinct) exec.note({ detail: 'DISTINCT' });
    if (order.length && !ordered) exec.note({ detail: `SORT (${order.map(o => `${exprKey(o.expr)} ${o.direction}`).join(', ')})` });
    exec.planParent = outerParent;
    // The order comes from the scan: remember the plan to fall back on if the index turns out not to be in order
    const fallback = ordered ? await this.pickAccess(levels[0], 0, core, block, exec, null, false, true) : null;

    const itemSubs = items.flatMap(i => i.compiled.subs);
    const orderSubs = order.flatMap(o => o.compiled?.subs ?? []);
    const groupSubs = [...groupBy.flatMap(g => g.subs), ...block.aggs.flatMap(a => a.arg?.subs ?? [])];
    const rowKeys = (f: Frame): any[] => order.map(o => (o.compiled ? o.compiled.fn(f) ?? null : null));
    const project = (f: Frame): Row => {
      const row: Row = {};
      for (const item of items) setOwn(row, item.name, item.compiled.fn(f) ?? null);
      return row;
    };
    const compare = (a: { row: Row; keys: any[] }, b: { row: Row; keys: any[] }): number => {
      for (let k = 0; k < order.length; k++) {
        const o = order[k];
        const c = o.at !== null ? compareValues(a.row[columns[o.at]], b.row[columns[o.at]]) : compareValues(a.keys[k], b.keys[k]);
        if (c !== 0) return o.direction === 'ASC' ? c : -c;
      }
      return 0;
    };

    const collect = async (parentFrame: Frame | null, wanted: number, inOrder: boolean): Promise<Row[]> => {
      let out: { row: Row; keys: any[] }[] = [];
      const seen = core.distinct ? new Set<string>() : null;
      const keep = (entry: { row: Row; keys: any[] }): boolean => {
        if (seen) {
          const key = valuesKey(columns.map(c => entry.row[c]));
          if (seen.has(key)) return false;
          seen.add(key);
        }
        out.push(entry);
        return true;
      };
      const sorted = order.length > 0 && !inOrder;

      if (aggregate) {
        const groups = new Map<string, { first: Frame; accs: Accumulator[] }>();
        const newAccs = (): Accumulator[] => block.aggs.map(a => ({ count: 0, sum: 0, best: undefined, parts: [], seen: a.call.distinct ? new Set<string>() : undefined }));
        await this.frames(levels, parentFrame, exec, where, f => {
          const add = (): false => {
            const key = groupBy.length === 0 ? '' : valuesKey(groupBy.map(g => g.fn(f)));
            let group = groups.get(key);
            if (!group) {
              group = { first: f, accs: newAccs() };
              groups.set(key, group);
            }
            for (let k = 0; k < block.aggs.length; k++) {
              const slot = block.aggs[k];
              if (!slot.arg) group.accs[k].count++;
              else accumulateValue(slot.call, group.accs[k], slot.arg.fn(f));
            }
            return false;
          };
          return groupSubs.length ? this.prepare(f, groupSubs).then(add) : add();
        });
        // Aggregates over no rows still give one row (COUNT = 0), unless grouped
        if (groups.size === 0 && groupBy.length === 0) groups.set('', { first: { rows: new Array(n).fill(null), parent: parentFrame, subs: [] }, accs: newAccs() });
        for (const group of groups.values()) {
          const f: Frame = { rows: group.first.rows, parent: group.first.parent, subs: [], aggs: block.aggs.map((slot, k) => finishAggregate(slot.call, group.accs[k])) };
          if (having) {
            await this.prepare(f, having.subs);
            if (truth(having.fn(f)) !== true) continue;
          }
          await this.prepare(f, itemSubs);
          await this.prepare(f, orderSubs);
          keep({ row: project(f), keys: rowKeys(f) });
        }
      } else if (wanted > 0) {
        const rowSubs = [...itemSubs, ...orderSubs];
        await this.frames(levels, parentFrame, exec, where, f => {
          const add = (): boolean => {
            keep({ row: project(f), keys: sorted ? rowKeys(f) : [] });
            if (!sorted && out.length >= wanted) return true;
            // Sorting with a LIMIT: only the best rows so far are kept, so memory stays bounded
            if (sorted && wanted !== Infinity && out.length > wanted * 2 + 64) {
              out.sort(compare);
              out.length = wanted;
            }
            return false;
          };
          return rowSubs.length ? this.prepare(f, rowSubs).then(add) : add();
        });
      }
      if (sorted) out.sort(compare);
      if (out.length > wanted) out.length = wanted;
      return out.map(o => o.row);
    };

    return {
      columns,
      correlated: block.correlated,
      volatile: block.volatile,
      run: async (parentFrame, wanted = Infinity) => {
        if (!ordered) return collect(parentFrame, wanted, false);
        try {
          levels[0].access = ordered.level0;
          return await collect(parentFrame, wanted, true);
        } catch (err) {
          if (err !== UNORDERED) throw err;
          // The index holds values that do not sort the way ORDER BY does: read and sort instead
          levels[0].access = fallback!.access;
          levels[0].indexOnly = fallback!.indexOnly;
          ordered = null;
          return collect(parentFrame, wanted, false);
        }
      },
    };
  }

  /** The single table column the result is ordered by, if the order can come straight from that table */
  private orderColumn(order: { at: number | null; compiled: Compiled | null; direction: 'ASC' | 'DESC'; expr: Expr }[], items: CompiledItem[], block: Block, aggregate: boolean): { column: string; direction: 'ASC' | 'DESC' } | null {
    if (order.length !== 1 || aggregate || block.sources.length === 0) return null;
    const term = order[0];
    const expr = term.at !== null ? items[term.at].expr : term.expr;
    if (!expr || expr.kind !== 'column') return null;
    const found = this.lookup(expr.name, block);
    if (!found || found.depth !== 0 || found.index !== 0 || !block.sources[0].table) return null;
    return { column: found.column, direction: term.direction };
  }

  /**
   * How to read one table of FROM: by key, through an index, in the order asked for, by a hash
   * join, or by scanning. Among the lookups the one expected to find the fewest rows wins.
   */
  private async pickAccess(level: Level, i: number, core: SelectCore, block: Block, exec: Exec, orderColumn: { column: string; direction: 'ASC' | 'DESC' } | null, hasLimit: boolean, noOrder = false): Promise<{ access: Access; indexOnly: boolean; estimate: number | null; ordered: boolean }> {
    const source = level.source;
    const table = source.table;
    // Conditions that may narrow what is read: ON always; WHERE unless the table is the optional side of a LEFT JOIN
    const usable = level.join === 'LEFT' ? level.on : [...level.on, ...level.where];
    const bound = (c: Compiled): boolean => !c.agg && [...c.refs].every(r => r < i);

    if (!table) {
      // A view, WITH table or subquery: its rows are in memory; join it by hash when there is an equality
      const hash = i > 0 ? await this.hashKeys(usable, i, block, exec) : null;
      return { access: hash ?? { kind: 'loop' }, indexOnly: false, estimate: null, ordered: false };
    }

    const pk = table.primaryKeyCol;
    const total = await table.btree.count();
    const candidates: { access: Access; estimate: number; column?: string }[] = [];
    const lower: Compiled[] = [];
    const upper: Compiled[] = [];
    for (const condition of usable) {
      for (const sarg of await this.sargs(condition.expr!, i, block, exec)) {
        // The value must be known before this table is read: from constants, parameters or the tables before it
        const v = sarg.value;
        if (!(Array.isArray(v) ? v.every(bound) : 'slot' in v ? true : bound(v))) continue;
        const index = table.indexes.get(sarg.column);
        if (sarg.op === '=') {
          const value = sarg.value as Compiled;
          if (sarg.column === pk) candidates.push({ access: { kind: 'pk-eq', value }, estimate: 1, column: pk });
          else if (index) candidates.push({ access: { kind: 'index-eq', index, value }, estimate: await this.estimateMatches(index), column: sarg.column });
        } else if (sarg.op === 'IN') {
          const values = sarg.value as Compiled[] | SubSlot;
          const many = Array.isArray(values) ? values.length : 25;
          if (sarg.column === pk) candidates.push({ access: { kind: 'pk-in', values }, estimate: many, column: pk });
          else if (index) candidates.push({ access: { kind: 'index-in', index, values }, estimate: many * (await this.estimateMatches(index)), column: sarg.column });
        } else if (sarg.column === pk) {
          (sarg.op === '>' || sarg.op === '>=' ? lower : upper).push(sarg.value as Compiled);
        }
      }
    }
    const direction = orderColumn && orderColumn.column === pk ? orderColumn.direction : 'ASC';
    if (lower.length || upper.length) {
      candidates.push({ access: { kind: 'pk-range', lower, upper, direction }, estimate: total / (lower.length && upper.length ? 10 : 3) });
    }
    candidates.push({ access: { kind: 'scan', direction }, estimate: total });
    // The first of the cheapest wins; a lookup that reads as many rows as a scan is not worth it
    let best = candidates[candidates.length - 1];
    const byKey = (c: { access: Access }) => c.access.kind === 'pk-eq' || c.access.kind === 'pk-in';
    // (At the same estimate the primary key wins: it reads the row directly, an index reads it second)
    for (const c of candidates) if (c.estimate < best.estimate || (c.estimate === best.estimate && byKey(c) && !byKey(best))) best = c;

    let ordered = false;
    if (orderColumn && !noOrder) {
      if (orderColumn.column === pk) {
        // Key lookups and key scans return rows in key order already
        ordered = best.access.kind === 'scan' || best.access.kind === 'pk-range' || best.access.kind === 'pk-eq';
      } else if (hasLimit && (best.access.kind === 'scan' || best.access.kind === 'pk-range')) {
        // Walk the index in order and stop at LIMIT. Rows without a value are not in the index:
        // they sort first, so ascending order needs every row to have one
        const index = table.indexes.get(orderColumn.column);
        if (index && (await this.indexInOrder(index))) {
          const missing = total - (await index.btree.count());
          if (missing === 0 || orderColumn.direction === 'DESC') {
            best = { access: { kind: 'index-order', index, direction: orderColumn.direction, nullRows: missing > 0 }, estimate: total };
            ordered = true;
          }
        }
      }
    }

    let access = best.access;
    // No lookup on a joined table: build a hash table on the join column instead of scanning per row
    if (i > 0 && access.kind === 'scan') access = (await this.hashKeys(usable, i, block, exec)) ?? { kind: 'loop' };

    // Answer from the key or the index alone when no other column is needed and no policy has to see the row
    let indexOnly = false;
    if (!this.host.rls.restricts(table.name, 'SELECT', exec.ctx) && access.kind !== 'hash' && access.kind !== 'loop' && access.kind !== 'index-order') {
      const covered = new Set([pk]);
      if (access.kind === 'index-eq' || access.kind === 'index-in') covered.add(access.index.column);
      indexOnly = [...source.used].every(c => covered.has(c));
    }
    const hidden = this.host.rls.restricts(table.name, 'SELECT', exec.ctx);
    return { access, indexOnly, estimate: hidden ? null : Math.max(0, Math.round(access.kind === 'hash' || access.kind === 'loop' ? total : best.estimate)), ordered };
  }

  /** An equality between this table and the ones before it, for a hash join */
  private async hashKeys(conditions: Compiled[], i: number, block: Block, exec: Exec): Promise<Access | null> {
    exec.quiet++;
    try {
      return await this.findHashKeys(conditions, i, block, exec);
    } finally {
      exec.quiet--;
    }
  }

  private async findHashKeys(conditions: Compiled[], i: number, block: Block, exec: Exec): Promise<Access | null> {
    for (const condition of conditions) {
      const expr = condition.expr;
      if (!expr || expr.kind !== 'binary' || expr.op !== '=') continue;
      const left = await this.compile(expr.left, block, exec, false);
      const right = await this.compile(expr.right, block, exec, false);
      const own = (c: Compiled) => c.refs.size === 1 && c.refs.has(i) && c.subs.length === 0 && !c.outer;
      const before = (c: Compiled) => [...c.refs].every(r => r < i) && c.subs.length === 0;
      if (own(left) && before(right)) return { kind: 'hash', inner: left, outer: right };
      if (own(right) && before(left)) return { kind: 'hash', inner: right, outer: left };
    }
    return null;
  }

  /** Parts of a condition of the form `column <op> value` on table i, where the value does not read that table */
  private async sargs(expr: Expr, i: number, block: Block, exec: Exec): Promise<Sarg[]> {
    exec.quiet++;
    try {
      return await this.findSargs(expr, i, block, exec);
    } finally {
      exec.quiet--;
    }
  }

  private async findSargs(expr: Expr, i: number, block: Block, exec: Exec): Promise<Sarg[]> {
    const own = (e: Expr): string | null => {
      if (e.kind !== 'column') return null;
      const found = this.lookup(e.name, block);
      return found && found.depth === 0 && found.index === i ? found.column : null;
    };
    const value = async (e: Expr): Promise<Compiled | null> => {
      const compiled = await this.compile(e, block, exec, false);
      return compiled.refs.has(i) || compiled.agg ? null : compiled;
    };
    const flipped: Record<string, '<' | '<=' | '>' | '>='> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    if (expr.kind === 'binary' && (expr.op === '=' || expr.op in flipped)) {
      const op = expr.op as '=' | '<' | '<=' | '>' | '>=';
      const leftColumn = own(expr.left);
      if (leftColumn) {
        const v = await value(expr.right);
        if (v) return [{ column: leftColumn, op, value: v }];
      }
      const rightColumn = own(expr.right);
      if (rightColumn) {
        const v = await value(expr.left);
        if (v) return [{ column: rightColumn, op: op === '=' ? '=' : flipped[op], value: v }];
      }
      return [];
    }
    if (expr.kind === 'between' && !expr.negated) {
      const column = own(expr.operand);
      if (!column) return [];
      const low = await value(expr.low);
      const high = await value(expr.high);
      return [...(low ? [{ column, op: '>=' as const, value: low }] : []), ...(high ? [{ column, op: '<=' as const, value: high }] : [])];
    }
    if (expr.kind === 'in' && !expr.negated) {
      const column = own(expr.operand);
      if (!column) return [];
      if (expr.list) {
        const values: Compiled[] = [];
        for (const item of expr.list) {
          const v = await value(item);
          if (!v) return [];
          values.push(v);
        }
        return values.length ? [{ column, op: 'IN', value: values }] : [];
      }
      // IN (SELECT ...) that does not depend on the row: its values are known before the table is read
      const compiled = await this.compile(expr, block, exec, false);
      const slot = compiled.subs.find(s => s.kind === 'in');
      if (slot && !slot.plan.correlated && compiled.subs.length === 1) return [{ column, op: 'IN', value: slot }];
    }
    return [];
  }

  private noteLevel(level: Level, estimate: number | null, exec: Exec): void {
    const s = level.source;
    const name = s.table ? s.table.name : s.alias;
    const shown = s.table && s.alias !== s.table.name ? `${name} AS ${s.alias}` : name;
    const a = level.access;
    const only = level.indexOnly ? ' (index only, rows not read)' : '';
    const join = level.join ? `${level.join} JOIN ` : '';
    const pk = s.table?.primaryKeyCol;
    let scan: string;
    let index: string | null = null;
    let detail: string;
    switch (a.kind) {
      case 'scan':
        scan = s.table ? 'full scan' : 'materialized';
        detail = s.table ? `${join}SCAN ${shown}${a.direction === 'DESC' ? ' (key order, descending)' : ''}${only}` : `${join}READ ${shown} (${s.derived!.what})`;
        break;
      case 'pk-eq':
        scan = 'primary key lookup';
        detail = `${join}SEARCH ${shown} USING PRIMARY KEY (${pk} = ?)${only}`;
        break;
      case 'pk-in':
        scan = 'primary key lookup';
        detail = `${join}SEARCH ${shown} USING PRIMARY KEY (${pk} IN ${Array.isArray(a.values) ? `${a.values.length} values` : 'subquery'}, one pass in key order)${only}`;
        break;
      case 'pk-range':
        scan = 'primary key range';
        detail = `${join}SEARCH ${shown} USING PRIMARY KEY (${[a.lower.length ? `${pk} > ?` : '', a.upper.length ? `${pk} < ?` : ''].filter(Boolean).join(' AND ')})${a.direction === 'DESC' ? ' descending' : ''}${only}`;
        break;
      case 'index-eq':
        scan = 'index lookup';
        index = a.index.name;
        detail = `${join}SEARCH ${shown} USING INDEX ${a.index.name} (${a.index.column} = ?)${only}`;
        break;
      case 'index-in':
        scan = 'index lookup';
        index = a.index.name;
        detail = `${join}SEARCH ${shown} USING INDEX ${a.index.name} (${a.index.column} IN ${Array.isArray(a.values) ? `${a.values.length} values` : 'subquery'}, one pass)${only}`;
        break;
      case 'index-order':
        scan = 'index order';
        index = a.index.name;
        detail = `${join}SCAN ${shown} USING INDEX ${a.index.name} IN ORDER (${a.index.column} ${a.direction}, stops at LIMIT)`;
        break;
      case 'hash':
        scan = 'hash join';
        detail = `${join}HASH ${shown} ON ${exprKey(a.inner.expr!)} = ${exprKey(a.outer.expr!)}`;
        break;
      default:
        scan = level.join ? 'nested loop' : 'materialized';
        detail = level.join ? `${join}LOOP ${shown} (no usable join condition: every row is compared)` : `READ ${shown} (${s.derived?.what ?? 'table'})`;
    }
    exec.note({ table: name, scan: level.indexOnly ? `${scan}, index only` : scan, index, join: level.join, estimatedRows: estimate, detail });
  }

  // ---------- Running ----------
  //
  // Rows are handed on through callbacks, not async generators: a row that needs no waiting
  // (no subquery, rows already in memory) then costs no promise at all. A callback returns
  // true to stop the scan early (LIMIT, EXISTS).

  /** Every combination of rows that passes ON and WHERE, table by table in the order of FROM. Resolves to true if `emit` stopped it. */
  private async frames(levels: Level[], parent: Frame | null, exec: Exec, constant: Compiled[], emit: (f: Frame) => Stop): Promise<boolean> {
    const work: Frame = { rows: new Array(levels.length).fill(null), parent, subs: [] };
    // A SELECT without FROM is one row, if its WHERE holds
    if (levels.length === 0 && !(await this.passes(constant, work))) return false;
    return this.walk(levels, 0, work, exec, emit);
  }

  private async passes(conditions: Compiled[], f: Frame): Promise<boolean> {
    for (const c of conditions) {
      if (c.subs.length) await this.prepare(f, c.subs);
      if (truth(c.fn(f)) !== true) return false;
    }
    return true;
  }

  private async walk(levels: Level[], i: number, work: Frame, exec: Exec, emit: (f: Frame) => Stop): Promise<boolean> {
    if (i === levels.length) return stopped(emit({ rows: work.rows.slice(), parent: work.parent, subs: [] }));
    const level = levels[i];
    const last = i === levels.length - 1;
    // Conditions without subqueries are checked without waiting
    const plain = level.on.every(c => c.subs.length === 0) && level.where.every(c => c.subs.length === 0);
    let matched = false;
    // Rows of a joined table count towards the join limit, and so do the rows a subquery reads
    // for each row of the query around it (that is a join in all but name)
    const counted = i > 0 || work.parent !== null;
    const visit = (row: Row): Stop => {
      if (counted) exec.step();
      work.rows[i] = row;
      if (!plain) return this.visitSlow(levels, i, work, exec, emit, () => (matched = true));
      for (const c of level.on) if (truth(c.fn(work)) !== true) return false;
      matched = true;
      for (const c of level.where) if (truth(c.fn(work)) !== true) return false;
      if (last) return emit({ rows: work.rows.slice(), parent: work.parent, subs: [] });
      return this.walk(levels, i + 1, work, exec, emit);
    };
    if (await this.scanLevel(level, i, work, exec, visit)) return true;
    if (!matched && level.join === 'LEFT') {
      // No match: the row of the left side is kept once, with NULL for this table
      work.rows[i] = null;
      if ((await this.passes(level.where, work)) && (await this.walk(levels, i + 1, work, exec, emit))) return true;
    }
    work.rows[i] = null;
    return false;
  }

  /** One row of a level whose conditions hold subqueries (each has to be worked out first) */
  private async visitSlow(levels: Level[], i: number, work: Frame, exec: Exec, emit: (f: Frame) => Stop, matched: () => void): Promise<boolean> {
    const level = levels[i];
    if (!(await this.passes(level.on, work))) return false;
    matched();
    if (!(await this.passes(level.where, work))) return false;
    return this.walk(levels, i + 1, work, exec, emit);
  }

  /**
   * Every row of a table the caller may see: the one place whole tables are read for queries,
   * and where the SELECT policy is applied to them.
   */
  private async eachTableRow(table: TableSchema, exec: Exec, visit: (row: Row) => Stop, direction: 'ASC' | 'DESC' = 'ASC', lower?: BTreeKey, upper?: BTreeKey, keysOnly = false): Promise<boolean> {
    const { rls } = this.host;
    const check = rls.restricts(table.name, 'SELECT', exec.ctx);
    // A policy needs the whole row, so keys alone are never enough when one applies
    const keys = keysOnly && !check;
    const entries = direction === 'DESC' ? table.btree.scanReverse(upper, lower, { keysOnly: keys }) : table.btree.scan(lower, upper, { keysOnly: keys });
    const pk = table.primaryKeyCol;
    for await (const entry of entries) {
      let row: Row;
      if (keys) {
        row = { [pk]: entry.key };
      } else {
        row = this.host.deserializeRow(table, entry.value);
        if (check && !rls.authorize(table.name, 'SELECT', exec.ctx, row)) continue;
      }
      const r = visit(row);
      if (r === true || (r !== false && (await r))) return true;
    }
    return false;
  }

  /** Rows by primary key, in the order given; the SELECT policy is applied here too */
  private async eachRowByKey(table: TableSchema, keys: unknown[], exec: Exec, visit: (row: Row) => Stop, keysOnly = false): Promise<boolean> {
    const { rls } = this.host;
    const check = rls.restricts(table.name, 'SELECT', exec.ctx);
    const pk = table.primaryKeyCol;
    const usable = keys.filter((k): k is BTreeKey => (typeof k === 'number' && !Number.isNaN(k)) || typeof k === 'string');
    // Keys in order are read leaf by leaf; in batches, so a long list does not hold every row at once
    const ascending = usable.every((k, n) => n === 0 || compareKeys(usable[n - 1], k) <= 0);
    const BATCH = 256;
    for (let at = 0; at < usable.length; at += BATCH) {
      const batch = usable.slice(at, at + BATCH);
      let raws: (Uint8Array | null)[];
      if (ascending && batch.length > 1) raws = await table.btree.getMany(batch);
      else {
        raws = [];
        for (const key of batch) raws.push(await table.btree.get(key));
      }
      for (let n = 0; n < batch.length; n++) {
        const raw = raws[n];
        if (!raw) continue;
        let row: Row;
        if (keysOnly && !check) {
          row = { [pk]: batch[n] };
        } else {
          row = this.host.deserializeRow(table, raw);
          if (check && !rls.authorize(table.name, 'SELECT', exec.ctx, row)) continue;
        }
        const r = visit(row);
        if (r === true || (r !== false && (await r))) return true;
      }
    }
    return false;
  }

  private async values(list: Compiled[] | SubSlot, f: Frame): Promise<any[]> {
    if (!Array.isArray(list)) {
      await this.prepare(f, [list]);
      return (f.subs[list.slot] as LooseSet).values;
    }
    const out: any[] = [];
    for (const c of list) {
      if (c.subs.length) await this.prepare(f, c.subs);
      out.push(c.fn(f));
    }
    return out;
  }

  /** Rows that are in memory; a long list gives the event loop a turn now and then */
  private async eachOf(rows: Row[], exec: Exec, visit: (row: Row) => Stop): Promise<boolean> {
    for (const row of rows) {
      if ((++exec.ticks & (YIELD_EVERY - 1)) === 0) await yieldToEventLoop();
      const r = visit(row);
      if (r === true || (r !== false && (await r))) return true;
    }
    return false;
  }

  /** The rows of one table to try for the rows already bound in `work`. Resolves to true if `visit` stopped it. */
  private async scanLevel(level: Level, i: number, work: Frame, exec: Exec, visit: (row: Row) => Stop): Promise<boolean> {
    const source = level.source;
    const access = level.access;
    const table = source.table;

    if (access.kind === 'hash' || access.kind === 'loop' || !table) {
      // In memory: built once (again only if the rows depend on the enclosing query's row, or on the round of a recursion)
      const dependsOnParent = !!source.derived?.correlated;
      const stamp = source.derived ? source.derived.stamp(exec) : 0;
      let cache = level.cache;
      if (!cache || cache.stamp !== stamp || (dependsOnParent && cache.parent !== work.parent)) {
        cache = level.cache = { parent: work.parent, stamp };
        let rows: Row[] = [];
        if (table) {
          await this.eachTableRow(table, exec, row => {
            rows.push(row);
            return false;
          });
        } else rows = await source.derived!.rows(exec, work.parent);
        if (access.kind === 'hash') {
          cache.map = new LooseMap();
          const probe: Frame = { rows: new Array(work.rows.length).fill(null), parent: work.parent, subs: [] };
          for (const row of rows) {
            probe.rows[i] = row;
            cache.map.add(access.inner.fn(probe), row);
          }
        } else {
          cache.rows = rows;
        }
      }
      if (access.kind === 'hash') {
        const key = access.outer.fn(work);
        return nullish(key) ? false : this.eachOf(cache.map!.get(key), exec, visit);
      }
      return this.eachOf(cache.rows!, exec, visit);
    }

    const pk = table.primaryKeyCol;
    const host = this.host;
    const only = level.indexOnly;
    switch (access.kind) {
      case 'scan':
        return this.eachTableRow(table, exec, visit, access.direction, undefined, undefined, only);
      case 'pk-range': {
        const numeric = typeof this.host.coerce(table, pk, '1') === 'number';
        const bounds = async (list: Compiled[], pick: (a: BTreeKey, b: BTreeKey) => boolean): Promise<BTreeKey | undefined> => {
          let bound: BTreeKey | undefined;
          for (const v of await this.values(list, work)) {
            const key = host.coerce(table, pk, v);
            // A bound of another type than the keys cannot narrow the scan (the condition is checked per row anyway)
            if (typeof key !== (numeric ? 'number' : 'string') || (typeof key === 'number' && Number.isNaN(key))) continue;
            if (bound === undefined || pick(key as BTreeKey, bound)) bound = key as BTreeKey;
          }
          return bound;
        };
        const lower = await bounds(access.lower, (a, b) => compareKeys(a, b) > 0);
        const upper = await bounds(access.upper, (a, b) => compareKeys(a, b) < 0);
        return this.eachTableRow(table, exec, visit, access.direction, lower, upper, only);
      }
      case 'pk-eq':
      case 'pk-in': {
        const given = access.kind === 'pk-eq' ? await this.values([access.value], work) : await this.values(access.values, work);
        const keys = new Map<string, BTreeKey>();
        for (const v of given) {
          const key = host.coerce(table, pk, v);
          if ((typeof key === 'number' && !Number.isNaN(key)) || typeof key === 'string') keys.set(typeof key + key, key);
        }
        // One pass over the keys in key order
        return this.eachRowByKey(table, keys.size > 1 ? [...keys.values()].sort(compareKeys) : [...keys.values()], exec, visit, only);
      }
      case 'index-eq':
      case 'index-in': {
        const index = access.index;
        const given = access.kind === 'index-eq' ? await this.values([access.value], work) : await this.values(access.values, work);
        const distinct = new Map<string, unknown>();
        for (const v of given) {
          if (nullish(v)) continue;
          const value = host.coerce(table, index.column, v);
          distinct.set(indexValuePart(value, index.sortable), value);
        }
        const sortedValues = distinct.size > 1 ? [...distinct.entries()].sort((a, b) => compareValues(a[1], b[1])) : [...distinct.entries()];
        for (const [part, value] of sortedValues) {
          if (index.isUnique) {
            if (typeof value !== 'number' && typeof value !== 'string') continue;
            const raw = await index.btree.get(value);
            if (!raw) continue;
            const key = host.decodeUniquePk(table, raw);
            if (only) {
              if (await stopped(visit({ [pk]: key, [index.column]: value }))) return true;
            } else if (await this.eachRowByKey(table, [key], exec, visit)) return true;
            continue;
          }
          const prefix = part + '\u0000';
          // Collect the keys first so the index is not being walked while rows are read
          const keys: unknown[] = [];
          for await (const entry of index.btree.scan(prefix)) {
            if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
            keys.push(RecordCodec.decode(entry.value)[0]);
          }
          // Very long values are stored hashed: those rows have to be read to be sure
          if (only && !part.startsWith('h')) {
            for (const key of keys) if (await stopped(visit({ [pk]: key, [index.column]: value }))) return true;
          } else if (await this.eachRowByKey(table, keys, exec, visit)) return true;
        }
        return false;
      }
      case 'index-order': {
        const index = access.index;
        const entries = access.direction === 'DESC' ? index.btree.scanReverse() : index.btree.scan();
        for await (const entry of entries) {
          let key: unknown;
          if (index.isUnique) {
            if (typeof entry.key !== 'number' && typeof entry.key !== 'string') throw UNORDERED;
            key = host.decodeUniquePk(table, entry.value);
          } else {
            // Only plain numbers and text are stored in the order ORDER BY wants
            if (typeof entry.key !== 'string' || (entry.key[0] !== 'N' && entry.key[0] !== 's')) throw UNORDERED;
            key = RecordCodec.decode(entry.value)[0];
          }
          if (await this.eachRowByKey(table, [key], exec, visit)) return true;
        }
        if (access.nullRows) {
          // Descending: rows without a value come last, and they are not in the index
          return this.eachTableRow(table, exec, row => {
            if (nullish(row[index.column])) return visit(row);
            // A value that is not in the index and not NULL (an object in a unique index) has no place in this order
            if (index.isUnique && typeof row[index.column] === 'object') throw UNORDERED;
            return false;
          });
        }
        return false;
      }
    }
  }

  /** Work out the subqueries an expression needs for this frame */
  private async prepare(f: Frame, subs: SubSlot[]): Promise<void> {
    for (const sub of subs) {
      if (sub.cached) {
        f.subs[sub.slot] = sub.cached.value;
        continue;
      }
      let value: any;
      if (sub.kind === 'exists') {
        value = (await sub.plan.run(f, 1)).length > 0;
      } else if (sub.kind === 'scalar') {
        const rows = await sub.plan.run(f, 2);
        if (rows.length > 1) throw new Error('A subquery used as a value returned more than one row (add LIMIT 1 or a condition)');
        value = rows.length ? rows[0][sub.plan.columns[0]] ?? null : null;
      } else {
        const set = new LooseSet();
        const column = sub.plan.columns[0];
        for (const row of await sub.plan.run(f)) set.add(row[column]);
        value = set;
      }
      if (!sub.plan.correlated && !sub.plan.volatile) sub.cached = { value };
      f.subs[sub.slot] = value;
    }
  }

  // ---------- Names ----------

  /** Where a column name points: which enclosing level, which table of its FROM, which column */
  private lookup(name: string, block: Block): { depth: number; index: number; column: string } | null {
    let depth = 0;
    for (let b: Block | null = block; b; b = b.parent, depth++) {
      // The whole name as a column first (a column may have a dot in its name)
      const hits: number[] = [];
      b.sources.forEach((s, i) => {
        if (!s.hidden && s.columns.includes(name)) hits.push(i);
      });
      if (hits.length > 1) {
        throw new Error(`Column "${name}" is in both "${b.sources[hits[0]].alias}" and "${b.sources[hits[1]].alias}": write it as table.column`);
      }
      if (hits.length === 1) return { depth, index: hits[0], column: name };
      const dot = name.indexOf('.');
      if (dot > 0) {
        const alias = name.slice(0, dot);
        const column = name.slice(dot + 1);
        const index = b.sources.findIndex(s => s.alias === alias);
        if (index >= 0) {
          if (!b.sources[index].columns.includes(column)) throw new Error(`Column "${column}" does not exist in "${alias}"`);
          return { depth, index, column };
        }
      }
    }
    return null;
  }

  private resolvable(name: string, block: Block): boolean {
    try {
      return this.lookup(name, block) !== null;
    } catch {
      return true;
    }
  }

  /** The select-list entry an ORDER BY / GROUP BY term names: by alias, by position (1, 2, ...) or by being the same expression */
  private outputPosition(expr: Expr, columns: string[], items: QueryItem[] | undefined): number | null {
    if (expr.kind === 'literal' && typeof expr.value === 'number') {
      if (!Number.isInteger(expr.value) || expr.value < 1 || expr.value > columns.length) throw new Error(`Position ${expr.value} is not in the select list (it has ${columns.length} columns)`);
      return expr.value - 1;
    }
    if (expr.kind === 'column') {
      const at = columns.indexOf(expr.name);
      if (at >= 0) return at;
    }
    if (items) {
      const key = exprKey(expr);
      // Positions only line up when no * was expanded
      if (!items.some(i => i.expr.kind === 'star')) {
        const at = items.findIndex(i => exprKey(i.expr) === key);
        if (at >= 0) return at;
      }
    }
    return null;
  }

  private param(index: number, exec: Exec): any {
    if (exec.explain) return null;
    if (index >= exec.params.length) throw new Error(`The statement has a parameter (?) number ${index + 1}, but only ${exec.params.length} value${exec.params.length === 1 ? ' was' : 's were'} given`);
    const value = exec.params[index];
    return value === undefined ? null : value;
  }

  // ---------- Expressions ----------

  private async compileItems(items: QueryItem[], block: Block, exec: Exec, aggregates: boolean): Promise<CompiledItem[]> {
    const out: CompiledItem[] = [];
    const taken = new Set<string>();
    const unique = (name: string, qualified?: string): string => {
      let free = name;
      if (taken.has(free) && qualified) free = qualified;
      for (let n = 1; taken.has(free); n++) free = `${name}:${n}`;
      taken.add(free);
      return free;
    };
    for (const item of items) {
      if (item.expr.kind === 'star') {
        const wanted = item.expr.table;
        const sources = block.sources.filter(s => !s.hidden && (wanted === undefined || s.alias === wanted));
        if (wanted !== undefined && sources.length === 0) throw new Error(`"${wanted}.*": there is no table "${wanted}" in FROM`);
        if (sources.length === 0) throw new Error('SELECT * needs a FROM');
        for (const source of sources) {
          const index = block.sources.indexOf(source);
          for (const column of source.columns) {
            source.used.add(column);
            const fn: Fn = f => {
              const row = f.rows[index];
              return row ? row[column] : null;
            };
            out.push({ name: unique(column, `${source.alias}.${column}`), compiled: { fn, subs: [], refs: new Set([index]), outer: false, agg: false }, expr: { kind: 'column', name: `${source.alias}.${column}` } });
          }
        }
        continue;
      }
      const compiled = await this.compile(item.expr, block, exec, aggregates);
      let name: string;
      if (item.alias !== undefined) name = unique(item.alias);
      else if (item.expr.kind === 'column') {
        // A qualified column is named by the column alone, as long as that is not taken
        const found = this.lookup(item.expr.name, block);
        name = unique(found ? found.column : item.expr.name, item.expr.name);
      } else name = unique(item.text);
      out.push({ name, compiled, expr: item.expr });
    }
    return out;
  }

  /**
   * Turn an expression into a function of a frame. Names are resolved now, so a column that
   * does not exist is an error here and not a silent NULL per row.
   * @param aggregates whether aggregate functions are allowed at this place
   */
  private async compile(expr: Expr, block: Block, exec: Exec, aggregates: boolean): Promise<Compiled> {
    const out: Compiled = { fn: () => null, subs: [], refs: new Set(), outer: false, agg: false, expr };
    out.fn = await this.build(expr, block, exec, aggregates, out);
    return out;
  }

  private async build(expr: Expr, block: Block, exec: Exec, aggregates: boolean, out: Compiled): Promise<Fn> {
    const sub = (e: Expr) => this.build(e, block, exec, aggregates, out);
    switch (expr.kind) {
      case 'literal': {
        const value = expr.value === undefined ? null : expr.value;
        return () => value;
      }
      case 'param': {
        const value = this.param(expr.index, exec);
        return () => value;
      }
      case 'star':
        throw new Error('* is only allowed in COUNT(*) and as a select item');
      case 'column': {
        const found = this.lookup(expr.name, block);
        if (!found) {
          const alias = block.aliases.get(expr.name);
          if (!alias) throw new Error(`Column "${expr.name}" does not exist`);
          if (alias.agg && !aggregates) throw new Error(`"${expr.name}" is an aggregate and cannot be used here`);
          out.subs.push(...alias.subs);
          alias.refs.forEach(r => out.refs.add(r));
          if (alias.agg) out.agg = true;
          return alias.fn;
        }
        const { depth, index, column } = found;
        let owner = block;
        for (let d = 0; d < depth; d++) {
          // Every level between here and the column's table depends on that table's row
          owner.correlated = true;
          owner = owner.parent!;
        }
        owner.sources[index].used.add(column);
        if (depth === 0) {
          out.refs.add(index);
          return f => {
            const row = f.rows[index];
            if (!row) return null;
            const v = row[column];
            return v === undefined ? null : v;
          };
        }
        out.outer = true;
        return f => {
          let frame: Frame | null = f;
          for (let d = 0; d < depth && frame; d++) frame = frame.parent;
          const row = frame ? frame.rows[index] : null;
          if (!row) return null;
          const v = row[column];
          return v === undefined ? null : v;
        };
      }
      case 'call': {
        if (AGGREGATE_FUNCTIONS.has(expr.name)) {
          if (!aggregates) throw new Error(`Aggregate function ${expr.name}() is not allowed here`);
          if (expr.args.length === 0) throw new Error(`${expr.name}() needs an argument`);
          out.agg = true;
          const key = exprKey(expr);
          let slot = block.aggs.findIndex(a => a.key === key);
          if (slot < 0) {
            const star = expr.args[0].kind === 'star';
            // The value being aggregated is worked out per row, where aggregates make no sense
            const arg = star ? null : await this.compile(expr.args[0], block, exec, false).catch(err => {
              throw /not allowed here/.test((err as Error).message) ? new Error('Aggregate functions cannot be nested') : err;
            });
            let call: Call = expr;
            const separator = expr.args[1];
            if (expr.name === 'GROUP_CONCAT' && separator && separator.kind === 'param') {
              call = { ...expr, args: [expr.args[0], { kind: 'literal', value: this.param(separator.index, exec) }] };
            }
            slot = block.aggs.push({ key, call, arg }) - 1;
          }
          return f => (f.aggs ? f.aggs[slot] : null);
        }
        const fn = Object.prototype.hasOwnProperty.call(SCALAR_FUNCTIONS, expr.name) ? SCALAR_FUNCTIONS[expr.name] : null;
        if (!fn) throw new Error(`Unknown function ${expr.name}()`);
        const args: Fn[] = [];
        for (const a of expr.args) args.push(await sub(a));
        return f => fn(...args.map(a => a(f)));
      }
      case 'unary': {
        const operand = await sub(expr.operand);
        if (expr.op === 'NOT') {
          return f => {
            const t = truth(operand(f));
            return t === null ? null : !t;
          };
        }
        return f => {
          const v = operand(f);
          if (nullish(v)) return null;
          if (typeof v === 'bigint') return -v;
          const n = -Number(v);
          return Number.isNaN(n) ? null : n;
        };
      }
      case 'binary': {
        const left = await sub(expr.left);
        const right = await sub(expr.right);
        switch (expr.op) {
          case 'AND':
            return f => {
              const a = truth(left(f));
              if (a === false) return false;
              const b = truth(right(f));
              if (b === false) return false;
              return a === null || b === null ? null : true;
            };
          case 'OR':
            return f => {
              const a = truth(left(f));
              if (a === true) return true;
              const b = truth(right(f));
              if (b === true) return true;
              return a === null || b === null ? null : false;
            };
          case '=':
            return f => {
              const a = left(f);
              const b = right(f);
              return nullish(a) || nullish(b) ? null : looseEq(a, b);
            };
          case '!=':
            return f => {
              const a = left(f);
              const b = right(f);
              return nullish(a) || nullish(b) ? null : !looseEq(a, b);
            };
          case '<':
          case '<=':
          case '>':
          case '>=': {
            const op = expr.op;
            return f => {
              const a = left(f);
              const b = right(f);
              if (nullish(a) || nullish(b)) return null;
              const c = looseOrder(a, b);
              if (c === null) return null;
              return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
            };
          }
          case 'LIKE':
            return f => {
              const a = left(f);
              const b = right(f);
              return nullish(a) || nullish(b) ? null : likeMatch(str(a), str(b));
            };
          case '||':
            return f => {
              const a = left(f);
              const b = right(f);
              return nullish(a) || nullish(b) ? null : str(a) + str(b);
            };
          default: {
            const op = expr.op;
            return f => arithmetic(op, left(f), right(f));
          }
        }
      }
      case 'isnull': {
        const operand = await sub(expr.operand);
        const negated = expr.negated;
        return f => nullish(operand(f)) !== negated;
      }
      case 'between': {
        const operand = await sub(expr.operand);
        const low = await sub(expr.low);
        const high = await sub(expr.high);
        const negated = expr.negated;
        return f => {
          const v = operand(f);
          const a = low(f);
          const b = high(f);
          if (nullish(v) || nullish(a) || nullish(b)) return null;
          const lo = looseOrder(v, a);
          const hi = looseOrder(v, b);
          if (lo === null || hi === null) return null;
          return (lo >= 0 && hi <= 0) !== negated;
        };
      }
      case 'case': {
        const operand = expr.operand ? await sub(expr.operand) : null;
        const branches: { when: Fn; then: Fn }[] = [];
        for (const b of expr.branches) branches.push({ when: await sub(b.when), then: await sub(b.then) });
        const otherwise = expr.otherwise ? await sub(expr.otherwise) : null;
        return f => {
          const subject = operand ? operand(f) : undefined;
          for (const b of branches) {
            const w = b.when(f);
            const hit = operand ? !nullish(subject) && !nullish(w) && looseEq(subject, w) : truth(w) === true;
            if (hit) return b.then(f);
          }
          return otherwise ? otherwise(f) : null;
        };
      }
      case 'in': {
        const operand = await sub(expr.operand);
        const negated = expr.negated;
        const result = (found: boolean | null) => (found === null ? null : found !== negated);
        if (expr.query) {
          const slot = await this.subquery(expr.query, 'in', block, exec, out);
          return f => result((f.subs[slot] as LooseSet).contains(operand(f)));
        }
        const list: Fn[] = [];
        for (const item of expr.list!) list.push(await sub(item));
        // A list of plain values is turned into a set once instead of being compared per row
        if (expr.list!.every(e => e.kind === 'literal' || e.kind === 'param')) {
          const set = new LooseSet();
          const empty: Frame = { rows: [], parent: null, subs: [] };
          for (const item of list) set.add(item(empty));
          return f => result(set.contains(operand(f)));
        }
        return f => {
          const v = operand(f);
          if (nullish(v)) return null;
          let unknown = false;
          for (const item of list) {
            const candidate = item(f);
            if (nullish(candidate)) unknown = true;
            else if (looseEq(v, candidate)) return result(true);
          }
          return result(unknown ? null : false);
        };
      }
      case 'exists': {
        const slot = await this.subquery(expr.query, 'exists', block, exec, out);
        const negated = expr.negated;
        return f => f.subs[slot] !== negated;
      }
      case 'subquery': {
        const slot = await this.subquery(expr.query, 'scalar', block, exec, out);
        return f => f.subs[slot];
      }
    }
  }

  private async subquery(query: SelectQuery, kind: SubSlot['kind'], block: Block, exec: Exec, out: Compiled): Promise<number> {
    const known = block.subqueries.get(query);
    if (known && known.kind === kind) {
      if (known.plan.volatile) block.volatile = true;
      out.subs.push(known);
      return known.slot;
    }
    const outerParent = exec.planParent;
    exec.planParent = exec.note({ detail: kind === 'exists' ? 'EXISTS SUBQUERY (stops at the first row)' : kind === 'in' ? 'IN SUBQUERY' : 'SCALAR SUBQUERY' });
    const plan = await this.planQuery(query, block, block.ctes, exec);
    exec.planParent = outerParent;
    if (kind !== 'exists' && plan.columns.length !== 1) throw new Error(`A subquery used as a value must return one column, not ${plan.columns.length}`);
    if (plan.volatile) block.volatile = true;
    const slot = block.slots++;
    const sub: SubSlot = { slot, kind, plan };
    block.subqueries.set(query, sub);
    out.subs.push(sub);
    return slot;
  }
}

/** What a row callback answers: true to stop the scan, possibly after waiting */
type Stop = boolean | Promise<boolean>;

async function stopped(r: Stop): Promise<boolean> {
  return r === true || (r !== false && (await r));
}

/** Expressions over rows that are given, not read from FROM (see QueryEngine.rowScope) */
export interface RowScope {
  expr(expr: Expr): Promise<(rows: (Row | null)[]) => Promise<any>>;
  items(items: QueryItem[]): Promise<{ columns: string[]; project(rows: (Row | null)[]): Promise<Row> }>;
}

interface BodyPlan {
  columns: string[];
  correlated: boolean;
  volatile: boolean;
  run(parent: Frame | null, wanted?: number): Promise<Row[]>;
}

interface CompiledItem {
  name: string;
  compiled: Compiled;
  /** The expression (for the columns of a `*`: the column) */
  expr?: Expr;
}

/** `column <op> value`: a condition a key or index lookup can answer */
interface Sarg {
  column: string;
  op: '=' | 'IN' | '<' | '<=' | '>' | '>=';
  value: Compiled | Compiled[] | SubSlot;
}

/** The conditions joined by AND at the top of an expression */
function conjuncts(expr: Expr): Expr[] {
  if (expr.kind === 'binary' && expr.op === 'AND') return [...conjuncts(expr.left), ...conjuncts(expr.right)];
  return [expr];
}
