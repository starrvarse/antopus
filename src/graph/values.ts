// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Property values of the graph: what a value may be, its inferred type, how it is written into
 * the value index (order-preserving text), and the checks every outside input goes through.
 */
import { sortableNumber } from '../engine/values.js';

/** A scalar property value as stored */
export type GraphScalar = string | number | boolean | null;
/** A property value as stored: a scalar, or a list of scalars (a vector is a list of numbers) */
export type GraphValue = GraphScalar | GraphScalar[];

/** The type of a property, inferred from its values */
export type PropType = 'string' | 'number' | 'boolean' | 'datetime' | 'null' | 'vector';

export type GraphErrorCode = 'VALIDATION' | 'LIMIT' | 'NOT_FOUND' | 'RLS';

/** Every error the graph raises on purpose: a code, and a message naming the thing that is wrong */
export class GraphError extends Error {
  constructor(public readonly code: GraphErrorCode, message: string) {
    super(message);
    this.name = 'GraphError';
  }
}

/** Keys that would reach Object.prototype if copied carelessly: refused everywhere */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Text shown in error messages for a value given by the caller (kept short) */
export function show(v: unknown): string {
  let s: string;
  try {
    s = typeof v === 'string' ? JSON.stringify(v) : typeof v === 'bigint' ? `${v}n` : typeof v === 'symbol' || typeof v === 'function' ? typeof v : JSON.stringify(v) ?? String(v);
  } catch {
    s = Object.prototype.toString.call(v);
  }
  return s.length > 60 ? s.slice(0, 57) + '...' : s;
}

// ---------- Names ----------

const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Labels name kinds of records ("Person", "company"). They are written into index keys next to
 * "|", and appear as keys of filters, so: 1 to 128 characters, no control characters, no "|",
 * not starting with "$".
 */
export function checkLabel(label: unknown, where: string): string {
  if (typeof label !== 'string' || label.length === 0 || label.length > 128) {
    throw new GraphError('VALIDATION', `${where}: a label must be text of 1 to 128 characters, got ${show(label)}`);
  }
  if (CONTROL.test(label) || label.includes('|') || label.startsWith('$') || FORBIDDEN_KEYS.has(label)) {
    throw new GraphError('VALIDATION', `${where}: label ${show(label)} is not allowed (no control characters or "|", must not start with "$", not __proto__ / constructor / prototype)`);
  }
  return label;
}

const EDGE_TYPE = /^[\p{L}\p{N}_:.\-]{1,128}$/u;

/** Relationship types ("WORKS_AT"): letters, digits, _ : . - ; 1 to 128 characters */
export function checkEdgeType(type: unknown, where: string): string {
  if (typeof type !== 'string' || !EDGE_TYPE.test(type)) {
    throw new GraphError('VALIDATION', `${where}: a relationship type must be 1 to 128 letters, digits or _ : . - (like "WORKS_AT"), got ${show(type)}`);
  }
  return type;
}

/** Property names: 1 to 256 characters, no control characters, not starting with "$", not a forbidden key */
export function checkPropName(name: string, where: string): string {
  if (FORBIDDEN_KEYS.has(name)) throw new GraphError('VALIDATION', `${where}: the key "${name}" is not allowed (it could change Object.prototype)`);
  if (name.length === 0 || name.length > 256) throw new GraphError('VALIDATION', `${where}: property names must be 1 to 256 characters, got ${name.length}`);
  if (name.startsWith('$')) throw new GraphError('VALIDATION', `${where}: "${name}": names starting with "$" are reserved ($id, $label, $createdAt, $updatedAt)`);
  if (CONTROL.test(name)) throw new GraphError('VALIDATION', `${where}: property name ${show(name)} contains a control character`);
  return name;
}

/** The relationship type a nested key gets: upper snake case ("workHistory" -> "WORK_HISTORY") */
export function edgeTypeForKey(key: string): string {
  // Upper-casing may add marks ("ǰ" -> "J" + caron), so what is not a letter or digit goes after it
  const snake = key
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1_$2')
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 128);
  return snake.length > 0 ? snake : 'CHILD';
}

// ---------- Dates ----------

// No nested or overlapping quantifiers: the match time is linear in the length
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Milliseconds since 1970 for an ISO 8601 date or date-time ("2026-11-21", "2026-11-21T10:00Z",
 * "2026-11-21T10:00:00.123+05:30"), or null for any other text. A time without a zone is read
 * as UTC, so every process (whatever its time zone) indexes the same instant.
 */
export function parseIsoDate(s: string): number | null {
  if (s.length < 10 || s.length > 40) return null;
  const m = ISO_DATE.exec(s);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let text = s;
  if (m[4] !== undefined && m[8] === undefined) text += 'Z';
  const t = Date.parse(text);
  return Number.isFinite(t) ? t : null;
}

// ---------- Types and index encoding ----------

/** The type of one scalar as stored */
export function scalarType(v: GraphScalar): PropType {
  if (v === null) return 'null';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  return parseIsoDate(v) !== null ? 'datetime' : 'string';
}

/** Longest part of a text value written into the value index (longer texts share an entry and are checked on the record) */
export const MAX_INDEXED_CHARS = 200;

/**
 * Escape text for an index key so that "\u0000" can separate parts: \u0000 -> \u0001\u0001,
 * \u0001 -> \u0001\u0002. The mapping keeps the order of texts. Lone surrogate halves become
 * U+FFFD, as the UTF-8 key encoding would make them anyway, so a key reads back as written.
 */
export function escapeText(s: string): string {
  return s
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
    .replace(/\u0001/g, '\u0001\u0002')
    .replace(/\u0000/g, '\u0001\u0001');
}

/** Text as written into the index: escaped, at most MAX_INDEXED_CHARS long (never cutting a surrogate pair) */
export function indexText(s: string): string {
  let e = escapeText(s.length > MAX_INDEXED_CHARS * 2 ? s.slice(0, MAX_INDEXED_CHARS * 2) : s);
  if (e.length > MAX_INDEXED_CHARS) {
    e = e.slice(0, MAX_INDEXED_CHARS);
    const last = e.charCodeAt(e.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) e = e.slice(0, -1);
  }
  return e;
}

/** A scalar's place in the value index of a property of the given type (order-preserving) */
export function encodeFor(type: PropType, v: unknown): string | null {
  switch (type) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? sortableNumber(v) : null;
    case 'boolean':
      return typeof v === 'boolean' ? (v ? '1' : '0') : null;
    case 'datetime': {
      const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? parseIsoDate(v) : null;
      return t === null || !Number.isFinite(t) ? null : sortableNumber(t);
    }
    case 'string':
      return typeof v === 'string' ? indexText(v) : null;
    default:
      return '';
  }
}

/** One entry a record has in the value index: property name, its type, the value's index text */
export interface ValueEntry {
  name: string;
  type: PropType;
  enc: string;
}

/**
 * The value-index entries of a record's properties: one per scalar, one per distinct list
 * element, one for a vector or an empty list (which is indexed like null).
 */
export function valueEntries(data: Record<string, GraphValue>, vectors: ReadonlySet<string>): ValueEntry[] {
  const out: ValueEntry[] = [];
  for (const name of Object.keys(data)) {
    const v = data[name];
    if (Array.isArray(v)) {
      if (vectors.has(name)) {
        out.push({ name, type: 'vector', enc: '' });
        continue;
      }
      if (v.length === 0) {
        out.push({ name, type: 'null', enc: '' });
        continue;
      }
      const seen = new Set<string>();
      for (const x of v) {
        const type = scalarType(x);
        const enc = encodeFor(type, x)!;
        const key = type + '\u0000' + enc;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name, type, enc });
      }
      continue;
    }
    const type = scalarType(v);
    out.push({ name, type, enc: encodeFor(type, v)! });
  }
  return out;
}

// ---------- Checking values from outside ----------

export interface ValueLimits {
  /** Longest text value, in characters (default 1 000 000) */
  maxStringLength: number;
  /** Most elements in one list (default 100 000) */
  maxArrayLength: number;
  /** Most properties on one object (default 10 000) */
  maxKeys: number;
}

export const DEFAULT_VALUE_LIMITS: ValueLimits = { maxStringLength: 1_000_000, maxArrayLength: 100_000, maxKeys: 10_000 };

/**
 * A scalar from outside, as stored: Dates become ISO text; NaN, Infinity, bigint, functions,
 * symbols and objects are refused with the path named.
 */
export function storedScalar(v: unknown, path: string, limits: ValueLimits): GraphScalar {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'string':
      if (v.length > limits.maxStringLength) throw new GraphError('LIMIT', `${path}: text of ${v.length} characters is longer than the limit (${limits.maxStringLength})`);
      return v;
    case 'boolean':
      return v;
    case 'number':
      if (!Number.isFinite(v)) throw new GraphError('VALIDATION', `${path}: ${v} is not a finite number`);
      return v;
    case 'bigint':
      throw new GraphError('VALIDATION', `${path}: bigint values are not supported (use a number or text)`);
    case 'object':
      if (v instanceof Date) {
        if (!Number.isFinite(v.getTime())) throw new GraphError('VALIDATION', `${path}: invalid Date`);
        return v.toISOString();
      }
      throw new GraphError('VALIDATION', `${path}: ${Array.isArray(v) ? 'a list inside a list is' : 'this object is'} not a property value (properties are text, numbers, booleans, dates, null or lists of those)`);
    default:
      throw new GraphError('VALIDATION', `${path}: a ${typeof v} is not a property value`);
  }
}

/** Shortest numeric list stored as a vector when vectors are asked for */
export const VECTOR_MIN_LENGTH = 8;

/**
 * A property value from outside that is not a related record: a scalar, or a list of scalars.
 * Returns the stored value and whether it is a vector.
 */
export function storedValue(v: unknown, path: string, limits: ValueLimits, vectors: boolean): { value: GraphValue; vector: boolean } {
  if (!Array.isArray(v)) return { value: storedScalar(v, path, limits), vector: false };
  if (v.length > limits.maxArrayLength) throw new GraphError('LIMIT', `${path}: a list of ${v.length} elements is longer than the limit (${limits.maxArrayLength})`);
  const list: GraphScalar[] = new Array(v.length);
  let numeric = v.length >= VECTOR_MIN_LENGTH;
  for (let i = 0; i < v.length; i++) {
    const x = storedScalar(v[i], `${path}[${i}]`, limits);
    if (typeof x !== 'number') numeric = false;
    list[i] = x;
  }
  return { value: list, vector: vectors && numeric };
}
