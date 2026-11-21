// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Key-value store: db.kv.set / get / has / del / incr / keys / clear, namespaces with
 * db.kv.ns('sessions'), and an optional time to live per key.
 *
 *   _antopus_kv       k TEXT PK (namespace \0 key), t TEXT ('j' JSON | 'b' bytes), v BLOB, exp INTEGER
 *   _antopus_kv_ttl   k TEXT PK (expiry, 16 digits \0 kv key), kv TEXT
 *
 * The second table lists keys by expiry time, so the background sweep finds expired keys
 * without reading the whole store. A key whose time is up reads as missing at once, before
 * the sweep removes it.
 *
 * Every write is a transaction of the database: it is atomic, durable, and takes turns with
 * writers in other processes, so incr() never loses a count, whichever process calls it.
 * Row-level security does not apply to the key-value store (it has no rows of yours to check):
 * db.as(ctx).kv is the same store.
 */
import type { Catalog, TableSchema } from '../engine/catalog.js';
import type { ColumnDef } from '../parser/sql.js';
import { RecordCodec } from '../storage/record.js';

export const KV_TABLE = '_antopus_kv';
export const KV_TTL_TABLE = '_antopus_kv_ttl';

/** Longest key, in UTF-8 bytes */
export const MAX_KV_KEY_BYTES = 512;
/** Longest namespace, in characters */
export const MAX_KV_NAMESPACE = 128;
/** Largest value, in bytes (JSON text or bytes) */
export const MAX_KV_VALUE_BYTES = 16 * 1024 * 1024;
/** Longest time to live: 100 years */
const MAX_TTL_MS = 100 * 365 * 24 * 3600 * 1000;

const SEP = '\u0000';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const COLUMNS: Record<'kv' | 'ttl', ColumnDef[]> = {
  kv: [
    { name: 'k', type: 'TEXT', isPrimaryKey: true },
    { name: 't', type: 'TEXT' },
    { name: 'v', type: 'BLOB' },
    { name: 'exp', type: 'INTEGER' },
  ],
  ttl: [
    { name: 'k', type: 'TEXT', isPrimaryKey: true },
    { name: 'kv', type: 'TEXT' },
  ],
};

/** A value the store holds: anything JSON can carry, or bytes */
export type KvValue = null | boolean | number | string | KvValue[] | { [key: string]: KvValue } | Uint8Array;

export interface KvSetOptions {
  /** Time to live in ms: after it the key reads as missing, and is removed by the background sweep */
  ttl?: number;
}

/** What the store needs from the database */
export interface KvHost {
  catalog: Catalog;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** A read that waits for the database and sees one committed state */
  read<T>(fn: () => Promise<T>): Promise<T>;
}

interface Stored {
  type: 'j' | 'b';
  bytes: Uint8Array;
  exp: number | null;
}

/** A lone surrogate would be changed when the key is stored as UTF-8 (two keys could then meet) */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function expiryKey(exp: number, kvKey: string): string {
  return String(exp).padStart(16, '0') + SEP + kvKey;
}

function checkNamespace(name: unknown): string {
  if (typeof name !== 'string' || name === '') throw new TypeError('kv.ns(name): the namespace must be a non-empty string');
  if (name.length > MAX_KV_NAMESPACE) throw new RangeError(`kv.ns(name): the namespace is longer than ${MAX_KV_NAMESPACE} characters`);
  if (name.includes(SEP)) throw new TypeError('kv.ns(name): the namespace cannot contain the character \\0');
  if (LONE_SURROGATE.test(name)) throw new TypeError('kv.ns(name): the namespace is not well-formed text (it has a lone surrogate)');
  return name;
}

/**
 * The key-value store, or one namespace of it. Get one from db.kv (the default namespace) and
 * db.kv.ns(name).
 */
export class KeyValue {
  /** @internal */
  constructor(
    private host: KvHost,
    /** The namespace ('' for the default one) */
    readonly namespace = ''
  ) {}

  /** A namespace: its keys are apart from every other namespace's (ns('a').ns('b') is the namespace 'a.b') */
  ns(name: string): KeyValue {
    const n = checkNamespace(name);
    const full = this.namespace ? `${this.namespace}.${n}` : n;
    if (full.length > MAX_KV_NAMESPACE) throw new RangeError(`kv.ns(name): the namespace "${full.slice(0, 40)}..." is longer than ${MAX_KV_NAMESPACE} characters`);
    return new KeyValue(this.host, full);
  }

  private keyOf(key: unknown, what: string): string {
    if (typeof key !== 'string' || key === '') throw new TypeError(`kv.${what}: the key must be a non-empty string`);
    if (key.length > MAX_KV_KEY_BYTES || encoder.encode(key).byteLength > MAX_KV_KEY_BYTES) {
      throw new RangeError(`kv.${what}: the key is longer than ${MAX_KV_KEY_BYTES} bytes (UTF-8)`);
    }
    if (LONE_SURROGATE.test(key)) throw new TypeError(`kv.${what}: the key is not well-formed text (it has a lone surrogate)`);
    return this.namespace + SEP + key;
  }

  private table(): TableSchema | undefined {
    return this.host.catalog.getTable(KV_TABLE);
  }

  private async tables(): Promise<{ kv: TableSchema; ttl: TableSchema }> {
    const c = this.host.catalog;
    const kv = c.getTable(KV_TABLE) ?? (await c.createTable(KV_TABLE, COLUMNS.kv.map(x => ({ ...x }))));
    const ttl = c.getTable(KV_TTL_TABLE) ?? (await c.createTable(KV_TTL_TABLE, COLUMNS.ttl.map(x => ({ ...x }))));
    return { kv, ttl };
  }

  private async load(t: TableSchema, k: string): Promise<Stored | null> {
    const raw = await t.btree.get(k);
    if (!raw) return null;
    const [, type, bytes, exp] = RecordCodec.decode(raw) as [string, 'j' | 'b', Uint8Array, number | null];
    return { type, bytes, exp: exp ?? null };
  }

  private static live(s: Stored | null, now = Date.now()): s is Stored {
    return s !== null && (s.exp === null || s.exp > now);
  }

  private static decode(s: Stored): KvValue {
    if (s.type === 'b') return new Uint8Array(s.bytes);
    return JSON.parse(decoder.decode(s.bytes));
  }

  private static encode(value: unknown, what: string): { type: 'j' | 'b'; bytes: Uint8Array } {
    let type: 'j' | 'b';
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) {
      type = 'b';
      bytes = new Uint8Array(value);
    } else {
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch (err) {
        throw new TypeError(`kv.${what}: the value cannot be stored: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (text === undefined) throw new TypeError(`kv.${what}: the value cannot be stored (${typeof value} is not a JSON value; store JSON values or a Uint8Array)`);
      type = 'j';
      bytes = encoder.encode(text);
    }
    if (bytes.byteLength > MAX_KV_VALUE_BYTES) throw new RangeError(`kv.${what}: the value is ${bytes.byteLength} bytes; the most a value may hold is ${MAX_KV_VALUE_BYTES}`);
    return { type, bytes };
  }

  /** Write (or replace) a key, its expiry entry kept in step (inside a transaction) */
  private async write(k: string, type: 'j' | 'b', bytes: Uint8Array, exp: number | null): Promise<void> {
    const { kv, ttl } = await this.tables();
    const old = await this.load(kv, k);
    if (old?.exp != null && old.exp !== exp) await ttl.btree.delete(expiryKey(old.exp, k));
    await kv.btree.insert(k, RecordCodec.encode([k, type, bytes, exp]), true);
    if (exp !== null) await ttl.btree.insert(expiryKey(exp, k), RecordCodec.encode([expiryKey(exp, k), k]), true);
  }

  /** Remove a key and its expiry entry (inside a transaction); false if it was not there */
  private async erase(k: string, stored?: Stored | null): Promise<boolean> {
    const kv = this.table();
    if (!kv) return false;
    const old = stored === undefined ? await this.load(kv, k) : stored;
    if (!old) return false;
    await kv.btree.delete(k);
    if (old.exp !== null) await this.host.catalog.getTable(KV_TTL_TABLE)?.btree.delete(expiryKey(old.exp, k));
    return true;
  }

  /**
   * Store a value: anything JSON can carry (objects, arrays, strings, numbers, booleans, null)
   * or a Uint8Array. JSON values come back as JSON.parse(JSON.stringify(value)) gives them
   * (a Date becomes its ISO text). `ttl` (ms): the key expires after it; without, it never does
   * (and an expiry the key had is dropped).
   */
  async set(key: string, value: KvValue, opts: KvSetOptions = {}): Promise<void> {
    const k = this.keyOf(key, 'set');
    const { type, bytes } = KeyValue.encode(value, 'set');
    let exp: number | null = null;
    if (opts.ttl !== undefined) {
      if (typeof opts.ttl !== 'number' || !Number.isFinite(opts.ttl) || opts.ttl <= 0 || opts.ttl > MAX_TTL_MS) {
        throw new RangeError(`kv.set: ttl is a number of ms above 0 (at most 100 years), got ${String(opts.ttl)}`);
      }
      exp = Date.now() + Math.ceil(opts.ttl);
    }
    await this.host.transaction(() => this.write(k, type, bytes, exp));
  }

  /** The value of a key; undefined when there is none (or its time is up) */
  async get<T extends KvValue = KvValue>(key: string): Promise<T | undefined> {
    const k = this.keyOf(key, 'get');
    return this.host.read(async () => {
      const t = this.table();
      const s = t ? await this.load(t, k) : null;
      return KeyValue.live(s) ? (KeyValue.decode(s) as T) : undefined;
    });
  }

  /** Whether a key is there (and its time is not up) */
  async has(key: string): Promise<boolean> {
    const k = this.keyOf(key, 'has');
    return this.host.read(async () => {
      const t = this.table();
      return KeyValue.live(t ? await this.load(t, k) : null);
    });
  }

  /** Remove a key; true if it was there (an expired key counts as not there) */
  async del(key: string): Promise<boolean> {
    const k = this.keyOf(key, 'del');
    return this.host.transaction(async () => {
      const t = this.table();
      if (!t) return false;
      const s = await this.load(t, k);
      if (!s) return false;
      const live = KeyValue.live(s);
      await this.erase(k, s);
      return live;
    });
  }

  /**
   * Add `by` (default 1) to a number and return the result. A missing (or expired) key counts
   * as 0. Atomic: it reads and writes in one transaction under the write lock, so increments
   * from any number of processes are never lost. The key keeps its expiry.
   */
  async incr(key: string, by = 1): Promise<number> {
    const k = this.keyOf(key, 'incr');
    if (typeof by !== 'number' || !Number.isFinite(by)) throw new TypeError(`kv.incr: by must be a finite number, got ${String(by)}`);
    return this.host.transaction(async () => {
      const { kv } = await this.tables();
      const s = await this.load(kv, k);
      let current = 0;
      let exp: number | null = null;
      if (KeyValue.live(s)) {
        const value = KeyValue.decode(s);
        if (typeof value !== 'number') throw new TypeError(`kv.incr: "${key}" holds ${s.type === 'b' ? 'bytes' : `a ${value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value}`}, not a number`);
        current = value;
        exp = s.exp;
      } else if (s) {
        // Expired: gone, and its expiry with it
        await this.erase(k, s);
      }
      const next = current + by;
      if (!Number.isFinite(next)) throw new RangeError(`kv.incr: "${key}" would no longer be a finite number`);
      // A counter of whole numbers past 2^53 - 1 cannot count exactly any more (2^53 + 1 is
      // 2^53): refuse instead of losing increments without a word
      if (Number.isInteger(current) && Number.isInteger(by) && !Number.isSafeInteger(next)) {
        throw new RangeError(`kv.incr: "${key}" would pass ${Number.MAX_SAFE_INTEGER} (Number.MAX_SAFE_INTEGER), where whole numbers are no longer exact`);
      }
      await this.write(k, 'j', encoder.encode(JSON.stringify(next)), exp);
      return next;
    });
  }

  /** Keys of this namespace (that have not expired), in order; only those starting with `prefix` if given */
  async keys(prefix = '', opts: { limit?: number } = {}): Promise<string[]> {
    if (typeof prefix !== 'string') throw new TypeError('kv.keys(prefix): prefix must be a string');
    const limit = opts.limit ?? Infinity;
    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new RangeError('kv.keys: limit must be a whole number, not negative');
    const start = this.namespace + SEP + prefix;
    return this.host.read(async () => {
      const t = this.table();
      const out: string[] = [];
      if (!t || limit === 0) return out;
      const now = Date.now();
      for await (const entry of t.btree.scan(start)) {
        const k = String(entry.key);
        if (!k.startsWith(start)) break;
        const exp = (RecordCodec.decode(entry.value) as [string, string, Uint8Array, number | null])[3];
        if (exp != null && exp <= now) continue;
        out.push(k.slice(this.namespace.length + 1));
        if (out.length >= limit) break;
      }
      return out;
    });
  }

  /** Remove every key of this namespace (other namespaces keep theirs); returns how many were removed */
  async clear(): Promise<number> {
    const start = this.namespace + SEP;
    return this.host.transaction(async () => {
      const t = this.table();
      if (!t) return 0;
      const found: { k: string; s: Stored }[] = [];
      for await (const entry of t.btree.scan(start)) {
        const k = String(entry.key);
        if (!k.startsWith(start)) break;
        const [, type, bytes, exp] = RecordCodec.decode(entry.value) as [string, 'j' | 'b', Uint8Array, number | null];
        found.push({ k, s: { type, bytes, exp: exp ?? null } });
      }
      for (const f of found) await this.erase(f.k, f.s);
      return found.length;
    });
  }
}

/** For the background sweep: whether expired keys may be waiting (a read, no lock) */
export async function kvExpiredDue(catalog: Catalog, now = Date.now()): Promise<boolean> {
  const t = catalog.getTable(KV_TTL_TABLE);
  if (!t) return false;
  for await (const entry of t.btree.scan(undefined, undefined, { keysOnly: true })) return Number(String(entry.key).slice(0, 16)) <= now;
  return false;
}

/** Remove up to `batch` expired keys (inside a transaction); returns how many */
export async function sweepKv(catalog: Catalog, batch: number, now = Date.now()): Promise<number> {
  const ttl = catalog.getTable(KV_TTL_TABLE);
  const kv = catalog.getTable(KV_TABLE);
  if (!ttl || !kv) return 0;
  const due: { key: string; kvKey: string; exp: number }[] = [];
  for await (const entry of ttl.btree.scan()) {
    const key = String(entry.key);
    const exp = Number(key.slice(0, 16));
    if (exp > now || due.length >= batch) break;
    due.push({ key, kvKey: key.slice(17), exp });
  }
  for (const d of due) {
    await ttl.btree.delete(d.key);
    // Only if the key still has this expiry (it may have been set again since)
    const raw = await kv.btree.get(d.kvKey);
    if (raw && (RecordCodec.decode(raw) as [string, string, Uint8Array, number | null])[3] === d.exp) await kv.btree.delete(d.kvKey);
  }
  return due.length;
}
