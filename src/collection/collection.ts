// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import { Catalog } from '../engine/catalog.js';
import { QueryExecutor } from '../engine/executor.js';
import { SQLParser } from '../parser/sql.js';
import { expiryMs, type SweepTarget } from '../maintenance/ttl.js';
import { SYSTEM_CONTEXT } from '../rls/rls.js';

export interface FindOptions {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
}

/** Options of db.collection(name, options) */
export interface CollectionOptions {
  /**
   * A field of the documents that holds their expiry time (ms since 1970, a Date, or date
   * text). A document whose time is up is hidden from every read at once and deleted by the
   * background sweep. Documents without the field never expire.
   */
  ttl?: string;
}

export type FilterQuery<T = any> = {
  [K in keyof T]?: any;
} & Record<string, any>;

/**
 * High-performance Document / Object-Store Collection.
 * Operates on top of the same ACID B+ Tree engine with JSON indexing.
 */
export class Collection<T extends Record<string, any> = Record<string, any>> {
  public readonly name: string;
  private executor: QueryExecutor;
  private catalog: Catalog;
  private parser: SQLParser;
  /** The expiry field (see CollectionOptions.ttl), or null */
  private ttlField: string | null = null;

  constructor(name: string, executor: QueryExecutor, catalog: Catalog, options: CollectionOptions = {}) {
    this.name = name;
    this.executor = executor;
    this.catalog = catalog;
    this.parser = new SQLParser();
    this.configure(options);
  }

  /** @internal Apply options given to db.collection() (the instance is shared between calls) */
  configure(options: CollectionOptions): void {
    if (options.ttl === undefined) return;
    if (typeof options.ttl !== 'string' || options.ttl === '' || /(^|\.)(__proto__|constructor|prototype)(\.|$)/.test(options.ttl)) {
      throw new TypeError(`Collection "${this.name}": ttl must name a field of the documents, got ${JSON.stringify(options.ttl)}`);
    }
    if (this.ttlField !== null && this.ttlField !== options.ttl) {
      throw new Error(`Collection "${this.name}" already expires documents by "${this.ttlField}"; it cannot also use "${options.ttl}"`);
    }
    this.ttlField = options.ttl;
  }

  /** The expiry field, if the collection has one */
  get ttl(): string | null {
    return this.ttlField;
  }

  /** Whether a document's time is up */
  private expired(doc: any, now = Date.now()): boolean {
    if (this.ttlField === null || doc === null || typeof doc !== 'object') return false;
    const ms = expiryMs(this.ttlField.includes('.') ? this.getNested(doc, this.ttlField) : doc[this.ttlField]);
    return ms !== null && ms <= now;
  }

  /** @internal What the background sweep calls to delete expired documents */
  sweepTarget(): SweepTarget {
    const tableName = `_doc_${this.name}`;
    const expiredRows = async (now: number, limit: number) => {
      const rows: Record<string, any>[] = [];
      if (!this.catalog.getTable(tableName)) return rows;
      for await (const row of this.executor.streamRows(tableName, SYSTEM_CONTEXT)) {
        if (this.expired(row._data, now)) rows.push(row);
        if (rows.length >= limit) break;
      }
      return rows;
    };
    return {
      name: `collection "${this.name}"`,
      due: async now => (await expiredRows(now, 1)).length > 0,
      sweep: async (batch, now) => {
        const rows = await expiredRows(now, batch);
        for (const row of rows) await this.executor.deleteRow(tableName, row);
        return rows.length;
      },
    };
  }

  private async ensureTable(): Promise<void> {
    // Checked every time: a rolled-back transaction may have removed the table again
    const tableName = `_doc_${this.name}`;
    if (!this.catalog.getTable(tableName)) {
      const ast = this.parser.parse(`
        CREATE TABLE IF NOT EXISTS ${tableName} (
          _id TEXT PRIMARY KEY,
          _data JSON NOT NULL,
          _created_at INTEGER
        );
      `);
      await this.executor.execute(ast);
    }
  }

  /**
   * Insert a document into the collection
   */
  async insert(doc: T): Promise<T & { _id: string }> {
    await this.ensureTable();
    const id = doc._id ?? crypto.randomUUID();
    const fullDoc = { ...doc, _id: id };
    const createdAt = Date.now();

    const tableName = `_doc_${this.name}`;
    const ast = this.parser.parse(`
      INSERT INTO ${tableName} (_id, _data, _created_at) VALUES (?, ?, ?);
    `);

    await this.executor.execute(ast, [id, fullDoc, createdAt]);
    return fullDoc;
  }

  /**
   * Insert multiple documents in a fast batch
   */
  async insertMany(docs: T[]): Promise<(T & { _id: string })[]> {
    // All or nothing
    return this.executor.transact(async () => {
      const results: (T & { _id: string })[] = [];
      for (const d of docs) {
        results.push(await this.insert(d));
      }
      return results;
    });
  }

  /**
   * Find document by primary ID in O(1) / O(log N)
   */
  async findById(id: string): Promise<(T & { _id: string }) | null> {
    await this.ensureTable();
    const tableName = `_doc_${this.name}`;
    const ast = this.parser.parse(`
      SELECT _data FROM ${tableName} WHERE _id = ?;
    `);

    const result = await this.executor.execute(ast, [id]);
    if (result.rows.length === 0) return null;
    const doc = result.rows[0]._data;
    return this.expired(doc) ? null : doc;
  }

  /**
   * Find documents matching filter criteria
   */
  async find(filter: FilterQuery<T> = {}, options?: FindOptions): Promise<(T & { _id: string })[]> {
    await this.ensureTable();
    const tableName = `_doc_${this.name}`;

    // Optimize: if filtering by _id directly
    if (filter._id && typeof filter._id === 'string' && Object.keys(filter).length === 1) {
      const doc = await this.findById(filter._id);
      if (!doc || (options?.skip ?? 0) > 0 || options?.limit === 0) return [];
      return [doc];
    }

    const skip = options?.skip ?? 0;
    const wanted = options?.limit ? skip + options.limit : Infinity;
    const sort = options?.sort ? Object.entries(options.sort)[0] : undefined;
    const cmp = sort
      ? (a: any, b: any) => {
          const [field, dir] = sort;
          if (a[field] < b[field]) return dir === 1 ? -1 : 1;
          if (a[field] > b[field]) return dir === 1 ? 1 : -1;
          return 0;
        }
      : undefined;

    // Stream documents instead of loading the whole collection. Without a sort we can stop
    // once we have enough; with a sort and a limit only the best documents are kept.
    let matched: (T & { _id: string })[] = [];
    const now = Date.now();
    for await (const row of this.executor.streamRows(tableName)) {
      const doc = row._data;
      if (!this.matchDoc(doc, filter) || this.expired(doc, now)) continue;
      matched.push(doc);
      if (!cmp && matched.length >= wanted) break;
      if (cmp && matched.length > wanted * 2 + 64) {
        matched.sort(cmp);
        matched.length = wanted;
      }
    }
    if (cmp) matched.sort(cmp);

    return matched.slice(skip, wanted === Infinity ? undefined : wanted);
  }

  async findOne(filter: FilterQuery<T>): Promise<(T & { _id: string }) | null> {
    const list = await this.find(filter, { limit: 1 });
    return list[0] ?? null;
  }

  async delete(filter: FilterQuery<T>): Promise<number> {
    await this.ensureTable();
    const tableName = `_doc_${this.name}`;
    const ast = this.parser.parse(`DELETE FROM ${tableName} WHERE _id = ?;`);
    return this.executor.transact(async () => {
      const matched = await this.find(filter);
      for (const doc of matched) await this.executor.execute(ast, [doc._id]);
      return matched.length;
    });
  }

  async count(filter: FilterQuery<T> = {}): Promise<number> {
    await this.ensureTable();
    const tableName = `_doc_${this.name}`;
    // No filter: the stored row count answers instantly (unless expired documents must be left out)
    if (Object.keys(filter).length === 0 && this.ttlField === null) return this.executor.countRows(tableName);

    let n = 0;
    const now = Date.now();
    for await (const row of this.executor.streamRows(tableName)) {
      if (this.matchDoc(row._data, filter) && !this.expired(row._data, now)) n++;
    }
    return n;
  }

  private matchDoc(doc: any, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
      // Support nested key notation "user.profile.age"
      const val = key.includes('.') ? this.getNested(doc, key) : doc[key];

      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        // Query operators like { $gt: 10, $in: [...] }
        if ('$gt' in expected && !(val > expected.$gt)) return false;
        if ('$gte' in expected && !(val >= expected.$gte)) return false;
        if ('$lt' in expected && !(val < expected.$lt)) return false;
        if ('$lte' in expected && !(val <= expected.$lte)) return false;
        if ('$ne' in expected && val === expected.$ne) return false;
        if ('$in' in expected && !expected.$in.includes(val)) return false;
      } else {
        if (val !== expected) return false;
      }
    }
    return true;
  }

  private getNested(obj: any, path: string): any {
    const parts = path.split('.');
    let curr = obj;
    for (const p of parts) {
      if (curr === null || curr === undefined) return undefined;
      curr = curr[p];
    }
    return curr;
  }
}
