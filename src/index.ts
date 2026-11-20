import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { VFS, MemoryVFS, FileVFS } from './storage/vfs.js';
import { RecordCodec } from './storage/record.js';
import { BufferPoolManager, DEFAULT_BUFFER_POOL_PAGES } from './storage/buffer_pool.js';
import { Catalog, TableSchema } from './engine/catalog.js';
import { QueryExecutor, QueryResult } from './engine/executor.js';
import { SQLParser } from './parser/sql.js';
import { RLSEngine, SecurityAction, PolicyPredicate } from './rls/rls.js';
import { Collection } from './collection/collection.js';
import { FileWal, LogChanges, MemoryLog, PageLog, StaleReadError, SyncMode, installLockExitHook } from './wal/wal.js';
import { TransactionManager } from './storage/transactions.js';
import { OrmClient, OrmEngine, OrmHost, createClient } from './orm/client.js';
import type { SchemaDef } from './orm/schema.js';
import { StudioServer, StudioOptions } from './studio/server.js';
import { BlobStorage, StorageEngine } from './blob/storage.js';
import { adoptDefaultDatabase } from './paths.js';
import { upgradeIfNeeded } from './storage/upgrade.js';
import { FLAG_ENCRYPTED } from './storage/constants.js';
import { FORMAT_VERSION, SIGNATURE } from './identity.js';
import { VERSION } from './version.js';
import { SearchEngine } from './search/engine.js';

export interface AntopusOptions {
  /**
   * File path or ':memory:'. Defaults to default.arifdb in the per-user data folder (see
   * defaultDataDir). `.arifdb` is the recommended extension, but any path is used as given: a
   * database is recognised by what is in the file, not by its name.
   */
  path?: string;
  studio?: boolean | StudioOptions; // Opt-in: run the Studio admin console (off by default). Unauthenticated local tool — see StudioOptions.
  bufferPoolSize?: number; // Number of 4KB pages in memory cache (default 16384 = 64MB)
  /**
   * How hard commits push data to the disk (see SyncMode). 'normal' (default) survives the app
   * crashing; 'full' also survives power loss at some cost in write speed.
   */
  synchronous?: SyncMode;
  /**
   * Several processes may use the same database file; writers take turns. How long a write
   * waits for another process's transaction before failing, in ms (default 5000).
   */
  busyTimeout?: number;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** What db.about() returns */
export interface AboutInfo {
  name: 'Antopus';
  /** Package version */
  version: string;
  /** The Antopus signature line */
  signature: string;
  /** On-disk format this code writes (database header and log) */
  formatVersion: number;
  /** The database file, or ':memory:' */
  path: string;
  /** Whether the database file is encrypted */
  encrypted: boolean;
}

/**
 * Antopus: Fast, Zero-Dependency, Embedded Relational & Document Database in Pure TypeScript.
 */
export class Antopus {
  private vfs: VFS;
  private bpm: BufferPoolManager;
  private catalog: Catalog;
  private rls: RLSEngine;
  private executor: QueryExecutor;
  private parser: SQLParser;
  private log: PageLog;
  private txm: TransactionManager;
  private closed = false;
  private collections: Map<string, Collection> = new Map();
  private studioServer: StudioServer | null = null;
  private refreshing: Promise<void> | null = null;
  /** A refresh failed part-way: the next one reloads everything */
  private reloadAll = false;
  public readonly path: string;
  public readonly initPromise: Promise<void>;
  /** Blob storage: buckets of files with content type and size */
  public readonly storage: BlobStorage;
  /** Full-text search indexes (Elasticsearch-style queries, BM25 ranking, highlighting, aggregations) */
  public readonly search: SearchEngine;

  constructor(options?: string | AntopusOptions) {
    const opts: AntopusOptions = typeof options === 'string' ? { path: options } : options ?? {};
    // The default file was called default.db before 0.3.0; it is renamed on first use
    this.path = opts.path ?? adoptDefaultDatabase();

    if (this.path === ':memory:') {
      this.vfs = new MemoryVFS();
    } else {
      this.vfs = new FileVFS(this.path);
    }

    this.bpm = new BufferPoolManager(this.vfs, { capacity: opts.bufferPoolSize ?? DEFAULT_BUFFER_POOL_PAGES });
    const bpm = this.bpm;
    // Every change goes through the log: commits are all-or-nothing, and after a crash the
    // database opens with exactly the committed transactions
    const log = this.path === ':memory:' ? new MemoryLog(this.vfs) : new FileWal(this.path, opts.synchronous ?? 'normal', opts.busyTimeout ?? 5000);
    this.log = log;
    bpm.attachLog(log);
    const txm = new TransactionManager(bpm);
    this.txm = txm;
    if (log instanceof FileWal) {
      installLockExitHook();
      // Writers in other processes take turns with ours; on taking the lock, catch up with their commits
      txm.setWriteGate({
        enter: async () => {
          await this.refreshing?.catch(() => {});
          const changes = await log.lock();
          this.vfs.refresh?.();
          if (changes || this.reloadAll) await this.applyChanges(this.reloadAll ? 'reset' : changes);
        },
        leave: () => log.unlock(),
      });
    }
    const dbPath = this.path;
    const vfs = this.vfs;
    const catalog = new Catalog(bpm, this.path);
    this.catalog = catalog;
    this.rls = new RLSEngine();
    // Statements wait for initialization (so search indexes are listening before any write) and
    // first pick up what other processes changed
    const ready = () => this.sync();
    this.executor = new QueryExecutor(catalog, this.rls, ready, txm, fn => this.consistentRead(fn));
    this.parser = new SQLParser();
    const search = new SearchEngine(catalog, this.executor, ready, txm);
    this.search = search;
    const storageEngine = new StorageEngine(catalog, this.rls, ready, fn => txm.transact(fn));

    // Table metadata (root pages, row counts) is saved with every commit; after a rollback the
    // in-memory state is re-read from the restored pages
    txm.onBeforeCommit(() => catalog.persistAll());
    txm.onRollback(() => catalog.reload());
    txm.onRollback(() => search.reload());

    this.initPromise = (async () => {
      // A file written by 0.2.x (format v1) is upgraded first, under the write lock: its log is
      // recovered with the v1 rules, a backup is kept as "<file>.v1.bak", then it is stamped v2
      if (log instanceof FileWal) await upgradeIfNeeded(dbPath, log, vfs);
      // Recovery: committed transactions still in the log are copied into the file first
      if (log instanceof FileWal && log.hasCommittedPages) await txm.exclusive(() => bpm.checkpoint());
      await txm.transact(async () => {
        await catalog.init();
        await storageEngine.maintain();
      });
      await search.init();
    })();
    this.storage = new BlobStorage(storageEngine);

    if (opts.studio) {
      const studioOpts = typeof opts.studio === 'object' ? opts.studio : {};
      this.studioServer = new StudioServer(this, studioOpts);
      this.initPromise.then(() => {
        this.studioServer?.start().then(url => {
          console.log(`\n⚡ Antopus Studio is running at: ${url}`);
          console.log(`📁 Database: ${this.path}`);
          console.log(`🔓 You enabled this console (studio: true). It has no authentication — keep it on this machine, or put your own auth in front of it.\n`);
        });
      });
    }
  }

  /** Wait for initialization, then pick up changes made by other processes */
  private async sync(): Promise<void> {
    await this.initPromise;
    await this.refresh();
  }

  /**
   * Pick up tables and rows that other processes (or other Antopus instances) committed to this
   * file. Happens automatically before every statement; cheap when nothing changed.
   */
  async refresh(): Promise<void> {
    const log = this.log;
    if (!(log instanceof FileWal) || this.closed || log.lockHeld || this.txm.current()) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          const changes = log.poll();
          if (changes || this.reloadAll) await this.applyChanges(this.reloadAll ? 'reset' : changes);
          return;
        } catch (err) {
          this.reloadAll = true;
          if (!(err instanceof StaleReadError) || attempt >= 10) throw err;
          await sleep(attempt);
        }
      }
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async applyChanges(changes: LogChanges): Promise<void> {
    this.reloadAll = true;
    await this.bpm.invalidate(changes === 'reset' || changes === null ? null : changes);
    await this.catalog.reload();
    await this.search.reload();
    this.reloadAll = false;
  }

  /**
   * Run a read so its result reflects one committed state: if another process committed or
   * checkpointed while it ran, catch up and run it again.
   */
  private async consistentRead<T>(fn: () => Promise<T>): Promise<T> {
    const log = this.log;
    if (!(log instanceof FileWal)) return fn();
    for (let attempt = 1; ; attempt++) {
      if (this.txm.current() || this.closed) return fn();
      const before = log.changeToken();
      let result: T;
      try {
        result = await fn();
      } catch (err) {
        if (attempt >= 10 || (!(err instanceof StaleReadError) && log.changeToken() === before)) throw err;
        await sleep(attempt);
        await this.refresh();
        continue;
      }
      if (attempt >= 10 || log.changeToken() === before) return result;
      await this.refresh();
    }
  }

  /**
   * Execute one or multiple SQL statements
   */
  async exec(sql: string, securityContext?: any): Promise<void> {
    const statements = sql
      .split(';')
      .map(s => s.trim())
      .filter(s => s.length > 0);

    for (const stmtSql of statements) {
      const ast = this.parser.parse(stmtSql);
      await this.executor.execute(ast, [], securityContext);
    }
  }

  /**
   * Execute parameterized SQL query and return results
   */
  async query<T = Record<string, any>>(
    sql: string,
    params: any[] = [],
    securityContext?: any
  ): Promise<QueryResult<T>> {
    const ast = this.parser.parse(sql);
    return this.executor.execute(ast, params, securityContext) as Promise<QueryResult<T>>;
  }

  /**
   * Alias for query()
   */
  async run<T = Record<string, any>>(
    sql: string,
    params: any[] = [],
    securityContext?: any
  ): Promise<QueryResult<T>> {
    return this.query<T>(sql, params, securityContext);
  }

  /**
   * Access high-performance Document / Object-Store Collection
   */
  collection<T extends Record<string, any> = Record<string, any>>(name: string): Collection<T> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Collection<T>(name, this.executor, this.catalog);
      this.collections.set(name, col);
    }
    return col as Collection<T>;
  }

  /**
   * Define Row-Level Security (RLS) Policy for a table
   */
  policy<C = any, R = any>(
    table: string,
    policy: {
      name?: string;
      for: SecurityAction[];
      using: PolicyPredicate<C, R>;
    }
  ): void {
    this.rls.definePolicy(
      table,
      policy.name ?? `rls_${table}_${Date.now()}`,
      policy.for,
      policy.using
    );
  }

  /**
   * Create a tenant / user scoped instance with auto-injected security context
   */
  as(securityContext: any): ScopedDB {
    return new ScopedDB(this, securityContext);
  }

  async getTables(): Promise<string[]> {
    await this.sync();
    return this.catalog.listTables();
  }

  async getTableSchema(name: string): Promise<TableSchema | undefined> {
    await this.sync();
    return this.catalog.getTable(name);
  }

  /**
   * What this database is and who made the engine: name, package version, the signature line,
   * the file format, the path, and whether the file is encrypted (known once it has been opened;
   * await db.initPromise first if you call this right after the constructor).
   */
  about(): AboutInfo {
    return {
      name: 'Antopus',
      version: VERSION,
      signature: SIGNATURE,
      formatVersion: FORMAT_VERSION,
      path: this.path,
      encrypted: (this.catalog.headerFlags & FLAG_ENCRYPTED) !== 0,
    };
  }

  getRLSEngine(): RLSEngine {
    return this.rls;
  }

  getBufferPool(): BufferPoolManager {
    return this.bpm;
  }

  /**
   * Run fn as one transaction: every write inside it (SQL, collections, storage, search
   * indexes, the ORM) is saved together when it returns, or not at all if it throws.
   * Calls inside fn join automatically; nested transaction() calls join the outer one.
   *
   * ```ts
   * await db.transaction(async () => {
   *   await db.run('UPDATE accounts SET balance = balance - 10 WHERE id = ?', [1]);
   *   await db.run('UPDATE accounts SET balance = balance + 10 WHERE id = ?', [2]);
   * });
   * ```
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.initPromise;
    return this.txm.transact(fn);
  }

  /**
   * A typed ORM over this database. The schema is plain TypeScript; tables, columns, indexes,
   * link tables, storage buckets and search indexes are created or updated automatically
   * (nothing is ever dropped). No code generation, no migration commands.
   *
   * ```ts
   * const orm = db.orm({
   *   User: { id: t.id(), email: t.string().unique(), posts: t.hasMany('Post') },
   *   Post: { id: t.id(), title: t.string().search(), author: t.belongsTo('User') },
   * });
   * await orm.user.create({ data: { email: 'ada@x.io', posts: { create: { title: 'Hello' } } } });
   * const posts = await orm.post.findMany({ where: { author: { email: 'ada@x.io' } }, include: { author: true } });
   * ```
   */
  orm<S extends SchemaDef>(schema: S): OrmClient<S> {
    const host: OrmHost = {
      catalog: this.catalog,
      executor: this.executor,
      storage: this.storage,
      search: this.search,
      ready: () => this.sync(),
      transaction: fn => this.transaction(fn),
      hasSelectPolicy: table => (this.rls.listPolicies(table)[0]?.policies ?? []).some(p => p.actions.includes('SELECT')),
    };
    return createClient<S>(new OrmEngine(host, schema), host, undefined);
  }

  /** Whether the caller is inside a transaction */
  get inTransaction(): boolean {
    return this.txm.current() !== null;
  }

  /**
   * Copy committed changes from the log into the database file (happens automatically as the
   * log grows, and on close). Does nothing inside a transaction.
   */
  async checkpoint(): Promise<void> {
    await this.initPromise;
    if (this.txm.current() || this.closed) return;
    await this.txm.exclusive(() => this.bpm.checkpoint());
  }

  /**
   * Rewrite a database file so it only takes the space its data needs. The file never shrinks
   * by itself after deletes (freed space is reused instead), so run this to reclaim it.
   *
   * The database must not be open anywhere else while this runs (close it first).
   * Pieces of interrupted uploads are dropped along the way.
   */
  static async compact(filePath: string): Promise<{ before: number; after: number }> {
    const file = nodePath.resolve(filePath);
    if (!fs.existsSync(file)) throw new Error(`Database file "${file}" does not exist`);
    const tmp = `${file}.compact`;
    for (const leftover of [tmp, `${tmp}.wal`]) fs.rmSync(leftover, { force: true });
    const before = fs.statSync(file).size;

    const src = new Antopus(file);
    const dst = new Antopus(tmp);
    try {
      await src.initPromise;
      await dst.initPromise;

      // Storage chunks are only worth copying if a file still points at them
      const liveBlobs = new Set<string>();
      const objects = src.catalog.getTable('_storage_objects');
      if (objects) {
        const blobCol = objects.columns.findIndex(c => c.name === 'blob_id');
        for await (const entry of objects.btree.scan()) {
          const blobId = RecordCodec.decode(entry.value)[blobCol];
          if (typeof blobId === 'string') liveBlobs.add(blobId);
        }
      }

      // Copy in transactions of a bounded size, so memory use stays flat for any file size
      const copy = async (entries: AsyncIterable<{ key: any; value: Uint8Array }>, insert: (key: any, value: Uint8Array) => Promise<void>, keep = (_key: any) => true) => {
        let batch: { key: any; value: Uint8Array }[] = [];
        const flush = async () => {
          const items = batch;
          batch = [];
          await dst.txm.transact(async () => {
            for (const item of items) await insert(item.key, item.value);
          });
        };
        for await (const entry of entries) {
          if (!keep(entry.key)) continue;
          batch.push({ key: entry.key, value: entry.value });
          if (batch.length >= 2000) await flush();
        }
        await flush();
      };

      for (const schema of src.catalog.allTables()) {
        const target = await dst.txm.transact(() => dst.catalog.createTable(schema.name, schema.columns.map(c => ({ ...c }))));
        const isChunks = schema.name === '_storage_chunks';
        // Keys arrive in order, so the new tree packs its pages full
        await copy(schema.btree.scan(), (key, value) => target.btree.insert(key, value), key => {
          if (!isChunks) return true;
          const id = String(key);
          return liveBlobs.has(id.slice(0, id.lastIndexOf(':')));
        });
        for (const [column, index] of schema.indexes) {
          const targetIndex = target.indexes.get(column) ?? (await dst.txm.transact(() => dst.catalog.addIndex(schema.name, index.name, column, index.isUnique)));
          // Entries are copied as they are, so keep the encoding they were written with
          targetIndex.sortable = index.sortable;
          await copy(index.btree.scan(), (key, value) => targetIndex.btree.insert(key, value, true));
        }
        await dst.txm.transact(async () => {
          target.nextAutoIncId = schema.nextAutoIncId;
        });
      }
    } catch (err) {
      await dst.close().catch(() => {});
      await src.close().catch(() => {});
      for (const leftover of [tmp, `${tmp}.wal`]) fs.rmSync(leftover, { force: true });
      throw err;
    }
    await dst.close();
    await src.close();

    // Swap files; keep the original until the new one is in place
    const backup = `${file}.old`;
    fs.rmSync(backup, { force: true });
    fs.renameSync(file, backup);
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.renameSync(backup, file);
      throw err;
    }
    fs.rmSync(backup, { force: true });
    fs.rmSync(`${tmp}.wal`, { force: true });
    return { before, after: fs.statSync(file).size };
  }

  /**
   * Graceful database shutdown
   */
  async close(): Promise<void> {
    if (this.closed) return;
    if (this.studioServer) {
      await this.studioServer.stop();
      this.studioServer = null;
    }
    await this.initPromise.catch(() => {});
    await this.storage.idle();
    // A transaction left open with BEGIN is rolled back, like any database connection closing
    if (this.txm.inExplicitTransaction) await this.txm.rollback();
    this.closed = true;
    await this.txm.exclusive(async () => {
      await this.bpm.checkpoint();
      await this.vfs.close();
      // Everything is in the database file now; the empty log is removed
      this.log.close(true);
    });
  }
}

/**
 * Scoped Database Facade with Row-Level Security context pre-bound
 */
export class ScopedDB {
  private db: Antopus;
  private context: any;

  constructor(db: Antopus, context: any) {
    this.db = db;
    this.context = context;
  }

  async query<T = Record<string, any>>(sql: string, params: any[] = []): Promise<QueryResult<T>> {
    return this.db.query<T>(sql, params, this.context);
  }

  async run<T = Record<string, any>>(sql: string, params: any[] = []): Promise<QueryResult<T>> {
    return this.db.run<T>(sql, params, this.context);
  }

  async exec(sql: string): Promise<void> {
    return this.db.exec(sql, this.context);
  }

  /** Blob storage with storage policies checked against this context */
  get storage(): BlobStorage {
    return this.db.storage.as(this.context);
  }
}

export * from './storage/constants.js';
export * from './storage/record.js';
export * from './btree/btree.js';
export * from './rls/rls.js';
export * from './collection/collection.js';
export * from './parser/sql.js';
export * from './blob/storage.js';
export * from './blob/http.js';
export * from './paths.js';
export * from './identity.js';
export { VERSION } from './version.js';
export { FormatError } from './storage/header.js';
export * from './search/engine.js';
export * from './search/analyzer.js';
export * from './search/http.js';
export type { SyncMode } from './wal/wal.js';
export { t, Field, Relation } from './orm/schema.js';
export type * from './orm/schema.js';
export { OrmError, ModelClient } from './orm/client.js';
export type { OrmClient, OrmErrorCode } from './orm/client.js';
export { parseGeoPoint, haversine, geohashEncode, geohashDecode } from './search/geo.js';
export type { GeoPoint } from './search/geo.js';
