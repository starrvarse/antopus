// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Filters of db.graph.find(): the operators of the simple ORM (equals not in notIn gt gte lt lte
 * startsWith endsWith contains has), $and / $or / $not, and conditions on related records by
 * label ({ Company: { name: 'Acme' } }), at any depth, with an optional $relation.
 *
 * A filter is compiled once into a tree; the tree is then tested against records. Nothing in a
 * filter is ever evaluated as code, and every part is bounded (depth, number of conditions,
 * list sizes).
 */
import { FORBIDDEN_KEYS, GraphError, checkEdgeType, checkLabel, hasOwn, isPlainObject, parseIsoDate, show } from './values.js';

export const OPERATORS = ['equals', 'not', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'startsWith', 'endsWith', 'contains', 'has'] as const;
const OPERATOR_SET: ReadonlySet<string> = new Set(OPERATORS);

/** Which way a relationship is followed: from the record (out), to it (in), or either */
export type Direction = 'out' | 'in' | 'both';

/** Properties every record has, usable in filters and orderBy */
export const META_FIELDS: ReadonlySet<string> = new Set(['$id', '$label', '$createdAt', '$updatedAt']);

export interface FieldOps {
  equals?: unknown;
  not?: unknown;
  in?: unknown[];
  notIn?: unknown[];
  gt?: unknown;
  gte?: unknown;
  lt?: unknown;
  lte?: unknown;
  startsWith?: string;
  endsWith?: string;
  contains?: string;
  has?: unknown;
}

/** A condition on one property (or $id, $createdAt ...) */
export interface PropCond {
  name: string;
  ops: FieldOps;
  test: (value: unknown) => boolean;
}

/** A condition on related records: some related record with this label matches `node` */
export interface Traversal {
  label: string;
  node: FilterNode;
  types: string[] | null;
  direction: Direction;
}

export interface FilterNode {
  conds: PropCond[];
  travs: Traversal[];
  and: FilterNode[];
  /** For each group, at least one alternative matches */
  or: FilterNode[][];
  /** None of these match */
  not: FilterNode[];
}

export interface FilterLimits {
  /** How deep filters may nest (default 32) */
  maxDepth: number;
  /** Most conditions in one filter (default 1 000) */
  maxConditions: number;
  /** Most values in one in / notIn list (default 10 000) */
  maxList: number;
}

export const DEFAULT_FILTER_LIMITS: FilterLimits = { maxDepth: 32, maxConditions: 1000, maxList: 10_000 };

// ---------- Comparing values ----------

/** A value reduced to something comparable: dates (Date or ISO text) compare as instants */
type Norm = { k: 'n'; v: number } | { k: 's'; v: string } | { k: 'b'; v: boolean } | { k: 'd'; v: number };

function norm(v: unknown): Norm | null {
  if (typeof v === 'number') return Number.isNaN(v) ? null : { k: 'n', v };
  if (typeof v === 'boolean') return { k: 'b', v };
  if (typeof v === 'string') {
    const t = parseIsoDate(v);
    return t !== null ? { k: 'd', v: t } : { k: 's', v };
  }
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? { k: 'd', v: t } : null;
  }
  return null;
}

function same(a: Norm | null, b: Norm | null): boolean {
  return a !== null && b !== null && a.k === b.k && a.v === b.v;
}

/** <0, 0, >0, or null when the two cannot be compared (different kinds) */
function order(a: Norm | null, b: Norm | null): number | null {
  if (a === null || b === null || a.k !== b.k) return null;
  return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
}

/** Comparable form of a stored value (used by orderBy and aggregates) */
export function compareStored(a: unknown, b: unknown): number {
  const missingA = a === null || a === undefined;
  const missingB = b === null || b === undefined;
  if (missingA || missingB) return missingA === missingB ? 0 : missingA ? 1 : -1;
  const x = norm(Array.isArray(a) ? a[0] : a);
  const y = norm(Array.isArray(b) ? b[0] : b);
  const c = order(x, y);
  if (c !== null) return c;
  // Different kinds: a fixed order between kinds keeps sorting stable
  const rank = (n: Norm | null) => (n === null ? 9 : 'bnds'.indexOf(n.k));
  return rank(x) - rank(y);
}

const isEmpty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && v.length === 0);

/**
 * The test for one property's operators. A list property matches a value test when one of its
 * elements does (as in document databases); null means "missing, null or an empty list".
 */
function valueTest(ops: FieldOps): (stored: unknown) => boolean {
  const tests: ((stored: unknown) => boolean)[] = [];
  const anyElement = (pred: (x: unknown) => boolean) => (stored: unknown) => (Array.isArray(stored) ? stored.some(pred) : pred(stored));
  const equalsTest = (e: unknown) => {
    if (e === null) return isEmpty;
    const ne = norm(e);
    return anyElement(x => same(norm(x), ne));
  };
  const member = (list: unknown[]) => {
    const tests = list.map(equalsTest);
    return (stored: unknown) => tests.some(t => t(stored));
  };
  if (hasOwn(ops, 'equals')) tests.push(equalsTest(ops.equals));
  if (hasOwn(ops, 'not')) {
    const n = ops.not;
    const inner = isPlainObject(n) ? valueTest(n as FieldOps) : equalsTest(n);
    tests.push(stored => !inner(stored));
  }
  if (ops.in !== undefined) tests.push(member(ops.in));
  if (ops.notIn !== undefined) {
    const has = member(ops.notIn);
    tests.push(stored => !has(stored));
  }
  for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
    if (ops[op] === undefined) continue;
    const bound = norm(ops[op]);
    tests.push(
      anyElement(x => {
        const c = order(norm(x), bound);
        if (c === null) return false;
        return op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0;
      })
    );
  }
  for (const op of ['startsWith', 'endsWith', 'contains'] as const) {
    const needle = ops[op];
    if (needle === undefined) continue;
    tests.push(anyElement(x => typeof x === 'string' && (op === 'startsWith' ? x.startsWith(needle) : op === 'endsWith' ? x.endsWith(needle) : x.includes(needle))));
  }
  if (ops.has !== undefined) {
    const e = norm(ops.has);
    const nullHas = ops.has === null;
    tests.push(stored => Array.isArray(stored) && stored.some(x => (nullHas ? x === null : same(norm(x), e))));
  }
  if (tests.length === 1) return tests[0];
  return stored => tests.every(t => t(stored));
}

// ---------- Compiling ----------

interface CompileState {
  limits: FilterLimits;
  conditions: number;
}

function checkFilterValue(v: unknown, where: string): void {
  if (v === null || v === undefined || typeof v === 'string' || typeof v === 'boolean' || v instanceof Date) return;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) throw new GraphError('VALIDATION', `${where}: NaN cannot be compared`);
    return;
  }
  throw new GraphError('VALIDATION', `${where}: ${show(v)} cannot be compared (use text, numbers, booleans, dates or null)`);
}

function checkList(v: unknown, where: string, st: CompileState): unknown[] {
  if (!Array.isArray(v)) throw new GraphError('VALIDATION', `${where}: expected a list, got ${show(v)}`);
  if (v.length > st.limits.maxList) throw new GraphError('LIMIT', `${where}: a list of ${v.length} values is longer than the limit (${st.limits.maxList})`);
  v.forEach((x, i) => checkFilterValue(x, `${where}[${i}]`));
  return [...v];
}

function compileOps(name: string, raw: Record<string, unknown>, where: string, st: CompileState, depth: number): FieldOps {
  if (depth > st.limits.maxDepth) throw new GraphError('LIMIT', `${where}: the filter is nested deeper than ${st.limits.maxDepth} levels`);
  const ops: FieldOps = {};
  const keys = Object.keys(raw).filter(k => raw[k] !== undefined);
  if (keys.length === 0) throw new GraphError('VALIDATION', `${where}: the operator object is empty`);
  for (const op of keys) {
    const v = raw[op];
    const at = `${where}.${op}`;
    switch (op) {
      case 'equals':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
      case 'has':
        checkFilterValue(v, at);
        ops[op] = v;
        break;
      case 'in':
        ops.in = checkList(v, at, st);
        break;
      case 'notIn':
        ops.notIn = [...(ops.notIn ?? []), ...(Array.isArray(v) ? checkList(v, at, st) : (checkFilterValue(v, at), [v]))];
        break;
      case 'not':
        if (Array.isArray(v)) ops.notIn = [...(ops.notIn ?? []), ...checkList(v, at, st)];
        else if (isPlainObject(v)) ops.not = compileOps(name, v, at, st, depth + 1);
        else {
          checkFilterValue(v, at);
          ops.not = v;
        }
        break;
      case 'startsWith':
      case 'endsWith':
      case 'contains':
        if (typeof v !== 'string') throw new GraphError('VALIDATION', `${at}: expected text, got ${show(v)}`);
        ops[op] = v;
        break;
      default:
        throw new GraphError('VALIDATION', `${where}: unknown operator "${op}" (use ${OPERATORS.join(', ')})`);
    }
  }
  return ops;
}

function propCond(name: string, v: unknown, where: string, st: CompileState, depth: number): PropCond {
  let ops: FieldOps;
  if (Array.isArray(v)) ops = { in: checkList(v, where, st) };
  else if (isPlainObject(v)) ops = compileOps(name, v, where, st, depth + 1);
  else {
    checkFilterValue(v, where);
    ops = { equals: v };
  }
  return { name, ops, test: valueTest(ops) };
}

function parseRelation(v: unknown, where: string): { types: string[] | null; direction: Direction } {
  if (!isPlainObject(v)) throw new GraphError('VALIDATION', `${where}: $relation must be an object like { type: 'WORKS_AT', direction: 'out' }`);
  for (const k of Object.keys(v)) {
    if (k !== 'type' && k !== 'direction') throw new GraphError('VALIDATION', `${where}: unknown key "${k}" in $relation (use type, direction)`);
  }
  let types: string[] | null = null;
  if (v.type !== undefined) {
    const list = Array.isArray(v.type) ? v.type : [v.type];
    if (list.length === 0 || list.length > 64) throw new GraphError('VALIDATION', `${where}: $relation.type must be a type or a list of 1 to 64 types`);
    types = list.map(t => checkEdgeType(t, `${where}.type`));
  }
  return { types, direction: checkDirection(v.direction, `${where}.direction`) };
}

export function checkDirection(v: unknown, where: string): Direction {
  if (v === undefined) return 'both';
  if (v === 'out' || v === 'in' || v === 'both') return v;
  throw new GraphError('VALIDATION', `${where}: direction must be 'out', 'in' or 'both', got ${show(v)}`);
}

/**
 * Compile a filter. Keys are, in order of precedence: $and / $or / $not, $id / $label /
 * $createdAt / $updatedAt, $relation (only inside a related-record condition), then property
 * names. An object with an operator among its keys is a property condition (any other key in it
 * is an error); an object without one is a condition on related records whose label is the key.
 */
export function compileFilter(where: unknown, limits: FilterLimits = DEFAULT_FILTER_LIMITS, path = 'where'): FilterNode {
  return compileNode(where, path, { limits, conditions: 0 }, 0, false).node;
}

function compileNode(raw: unknown, where: string, st: CompileState, depth: number, traversal: boolean): { node: FilterNode; relation?: { types: string[] | null; direction: Direction } } {
  if (depth > st.limits.maxDepth) throw new GraphError('LIMIT', `${where}: the filter is nested deeper than ${st.limits.maxDepth} levels`);
  if (!isPlainObject(raw)) throw new GraphError('VALIDATION', `${where}: a filter must be a plain object, got ${show(raw)}`);
  const node: FilterNode = { conds: [], travs: [], and: [], or: [], not: [] };
  let relation: { types: string[] | null; direction: Direction } | undefined;
  for (const key of Object.keys(raw)) {
    const v = raw[key];
    if (v === undefined) continue;
    const at = `${where}.${key}`;
    if (FORBIDDEN_KEYS.has(key)) throw new GraphError('VALIDATION', `${at}: the key "${key}" is not allowed`);
    if (++st.conditions > st.limits.maxConditions) throw new GraphError('LIMIT', `${where}: the filter has more than ${st.limits.maxConditions} conditions`);
    if (key === '$and' || key === '$or') {
      if (!Array.isArray(v) || (key === '$or' && v.length === 0)) throw new GraphError('VALIDATION', `${at}: expected a ${key === '$or' ? 'non-empty ' : ''}list of filters`);
      if (v.length > st.limits.maxConditions) throw new GraphError('LIMIT', `${at}: more than ${st.limits.maxConditions} filters`);
      const list = v.map((f, i) => compileNode(f, `${at}[${i}]`, st, depth + 1, false).node);
      if (key === '$and') node.and.push(...list);
      else node.or.push(list);
    } else if (key === '$not') {
      const list = Array.isArray(v) ? v : [v];
      if (list.length > st.limits.maxConditions) throw new GraphError('LIMIT', `${at}: more than ${st.limits.maxConditions} filters`);
      node.not.push(...list.map((f, i) => compileNode(f, Array.isArray(v) ? `${at}[${i}]` : at, st, depth + 1, false).node));
    } else if (key === '$relation') {
      if (!traversal) throw new GraphError('VALIDATION', `${at}: $relation belongs inside a condition on related records, like { Company: { $relation: { type: 'WORKS_AT' }, name: 'Acme' } }`);
      relation = parseRelation(v, at);
    } else if (key === '$id' || key === '$label') {
      node.conds.push(propCond(key, v, at, st, depth));
    } else if (key === '$createdAt' || key === '$updatedAt') {
      // Kept as milliseconds: dates and ISO text in the filter are turned into milliseconds too
      node.conds.push(propCond(key, toMillis(v, 0), at, st, depth));
    } else if (key.startsWith('$')) {
      throw new GraphError('VALIDATION', `${at}: unknown key "${key}" (use $and, $or, $not, $id, $label, $createdAt, $updatedAt${traversal ? ', $relation' : ''}, property names or labels)`);
    } else if (isPlainObject(v) && !Object.keys(v).some(k => OPERATOR_SET.has(k))) {
      const label = checkLabel(key, at);
      const inner = compileNode(v, at, st, depth + 1, true);
      node.travs.push({ label, node: inner.node, types: inner.relation?.types ?? null, direction: inner.relation?.direction ?? 'both' });
    } else {
      node.conds.push(propCond(key, v, at, st, depth));
    }
  }
  return { node, relation };
}

function toMillis(v: unknown, depth: number): unknown {
  if (depth > 8) return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') return parseIsoDate(v) ?? v;
  if (Array.isArray(v)) return v.map(x => toMillis(x, depth + 1));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) if (!FORBIDDEN_KEYS.has(k)) out[k] = toMillis(v[k], depth + 1);
    return out;
  }
  return v;
}

/** Whether a node can be decided from the record alone (no related records to look at) */
export function isLocal(node: FilterNode): boolean {
  return node.travs.length === 0 && node.and.every(isLocal) && node.or.every(g => g.every(isLocal)) && node.not.every(isLocal);
}
