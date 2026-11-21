// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Values as SQL sees them: functions, LIKE, sort order, aggregates and index keys. Shared by the
// simple statement path (executor.ts) and the query engine (query.ts).
import * as crypto from 'node:crypto';
import { Expr, AGGREGATE_FUNCTIONS } from '../parser/sql.js';

export type Row = Record<string, any>;

const textDecoder = new TextDecoder();

export function extractJsonPath(obj: any, path: string): any {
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

export const nullish = (v: unknown) => v === null || v === undefined;
export const str = (v: unknown) => (v instanceof Uint8Array ? textDecoder.decode(v) : String(v));

/** Scalar SQL functions (NULL in, NULL out unless noted) */
export const SCALAR_FUNCTIONS: Record<string, (...args: any[]) => any> = {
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

export function callScalar(name: string, args: any[]): any {
  const fn = SCALAR_FUNCTIONS[name];
  if (!fn) {
    if (AGGREGATE_FUNCTIONS.has(name)) throw new Error(`Aggregate function ${name}() is not allowed here`);
    throw new Error(`Unknown function ${name}()`);
  }
  return fn(...args);
}

/**
 * SQL LIKE matching, case-insensitive: `%` matches any sequence, `_` any single
 * character, everything else literal. A linear greedy matcher (not a regex), so a
 * pattern full of `%` wildcards can never cause catastrophic backtracking (ReDoS) —
 * the previous `%`→`.*` regex went exponential (8 wildcards ≈ 4 s, freezing the engine).
 */
export function likeMatch(value: string, pattern: string): boolean {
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

/** SQL sort order: NULL first, then numbers, then text, then everything else */
export function compareValues(a: any, b: any): number {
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

export type Call = Expr & { kind: 'call' };

export interface Accumulator {
  count: number;
  sum: number;
  best: any;
  parts: string[];
  seen?: Set<string>;
}

/** Add one value to an aggregate (the caller counts rows for COUNT(*) itself) */
export function accumulateValue(call: Call, acc: Accumulator, v: any): void {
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

export function finishAggregate(call: Call, acc: Accumulator): any {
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

/**
 * Keep the `wanted` best rows by cmp. Memory stays bounded: once the buffer is twice as big as
 * needed it is sorted and cut back.
 */
export async function topRows(rows: AsyncIterable<Row> | Iterable<Row>, cmp: (a: Row, b: Row) => number, wanted: number): Promise<Row[]> {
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

export const INTEGER_TYPES = new Set(['INTEGER', 'INT', 'BIGINT']);

/** Order-preserving text for a number, so comparing the strings sorts the numbers */
// One scratch buffer for sortableNumber (it is synchronous, so calls never overlap)
const SORTABLE_VIEW = new DataView(new ArrayBuffer(8));

export function sortableNumber(n: number): string {
  const view = SORTABLE_VIEW;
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
export const UNORDERED = Symbol('unordered');

/**
 * Non-unique index entries are keyed "<value>\0<primary key>" so many rows can share a value;
 * an equality lookup scans the "<value>\0" prefix. Values are tagged by type and escaped so
 * they never contain the separator. Very long values are hashed (lookups re-check the row).
 */
export function indexValuePart(value: unknown, sortable = false): string {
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
export function nonUniqueEntryKey(value: unknown, pk: unknown, sortable = false): string {
  return indexValuePart(value, sortable) + '\u0000' + indexValuePart(pk, sortable);
}

