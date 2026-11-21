// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { VFS, MemoryVFS, FileVFS } from './storage/vfs.js';
import { RecordCodec } from './storage/record.js';
import { BufferPoolManager, DEFAULT_BUFFER_POOL_PAGES } from './storage/buffer_pool.js';
import { Catalog, TableSchema } from './engine/catalog.js';
import { QueryExecutor, QueryResult } from './engine/executor.js';
import { ASTStatement, SQLParser, splitStatements } from './parser/sql.js';
import type { SqlLimits } from './engine/query.js';
import type { ViewDef } from './engine/catalog.js';
import { RLSEngine, SecurityAction, PolicyPredicate } from './rls/rls.js';
import { Collection, type CollectionOptions } from './collection/collection.js';
import { ChangeFeed, viewEvent, type ChangeEvent, type ChangeHandler, type WatchOptions } from './watch/feed.js';
import { KeyValue, kvExpiredDue, sweepKv } from './kv/kv.js';
import { DEFAULT_SWEEP_INTERVAL, Sweeper, type SweepTarget } from './maintenance/ttl.js';
import { checkDatabase, type CheckProblem, type CheckResult } from './maintenance/check.js';
import { checkBackupFile, copyPrefix, openElsewhere, restoreFile, syncFolder, type RestoreOptions } from './maintenance/backup.js';
import { FileWal, LogChanges, MemoryLog, PageLog, StaleReadError, SyncMode, installLockExitHook, removeEmptyLog } from './wal/wal.js';
import { TransactionManager } from './storage/transactions.js';
import { OrmClient, OrmEngine, OrmHost, createClient } from './orm/client.js';
import type { SchemaDef } from './orm/schema.js';
import { createSimpleDb, type SimpleDb } from './orm/simple.js';
import type { CheckSchema, SimpleSchema } from './orm/simple-types.js';
// Types only: the Studio (an HTTP server with its whole web page) is loaded with import() when enabled
import type { StudioServer, StudioOptions } from './studio/server.js';
import { BlobStorage, StorageEngine } from './blob/storage.js';
import { adoptDefaultDatabase } from './paths.js';
import { upgradeIfNeeded } from './storage/upgrade.js';
import { FLAG_ENCRYPTED } from './storage/constants.js';
import { FORMAT_VERSION, SIGNATURE } from './identity.js';
import * as nodeCrypto from 'node:crypto';
import { FormatError, inspectHeader } from './storage/header.js';
import { SYSTEM_CONTEXT } from './rls/rls.js';
import { EncryptionError } from './crypto/errors.js';
import { KeyInput, ParsedKey, SCRYPT_DEFAULT, ScryptParams, checkScryptParams, createKeyFile, deriveKey, keyFilePath, parseKey, readKeyFile, removeKeyFile, stretch, wipe } from './crypto/keys.js';
import { FILE_ID_SIZE, KeySource, PREAMBLE_SIZE, PREAMBLE_USED, Preamble, buildPreamble, inspectFile, newSalt, parsePreamble, preambleMatches, unwrapDataKey } from './crypto/preamble.js';
import { LogCipher, databaseCipher } from './crypto/cipher.js';
import { FieldKeys } from './crypto/fields.js';
import { VERSION } from './version.js';
import { SearchEngine } from './search/engine.js';
import { Graph } from './graph/graph.js';
import { GraphStore } from './graph/store.js';
// Types only: the AI engine, tools and MCP server are loaded on demand with import()
import type { AiEngine, AiOptions, AiStatus } from './ai/engine.js';
import type { AskOptions, AskResult } from './ai/ask.js';
import type { SimpleBridge, ToolOptions, ToolSet } from './ai/tools.js';
import type { EmbedKind } from './ai/embedders.js';
import { AiError } from './ai/errors.js';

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
  /**
   * Encrypt the whole database: every page of the file and of its log (AES-256-GCM). Give
   * - a 32-byte key: a Uint8Array, 64 hex characters, or the base64 form of 32 bytes, or
   * - a passphrase (any other string), which is stretched with scrypt and a random salt.
   *
   * A new file is created encrypted; an existing encrypted file needs the same key again
   * (EncryptionError WRONG_KEY otherwise; KEY_REQUIRED without any). An existing file that is
   * not encrypted is refused (NOT_ENCRYPTED): convert it with Antopus.encrypt(file, key).
   * What stays readable without the key: that the file is an encrypted Antopus database, its
   * size, and in the log the numbers of the pages that changed. `:memory:` databases ignore this.
   */
  encryptionKey?: KeyInput;
  /**
   * `true` without an encryptionKey: encrypt with a random key that Antopus makes and keeps in
   * "<data folder>/keys/<id>.key" (see defaultDataDir), readable by your user only.
   *
   * Be clear about what that gives: a database file that is copied, backed up, synced or leaked
   * on its own cannot be read. Anyone who can read your files on this machine can read the key
   * file too, so it does not protect against a taken-over account or machine. For that, pass
   * an encryptionKey that is not stored on the machine. Back the key file up: without it the
   * database cannot be opened by anyone.
   */
  encryption?: boolean;
  /**
   * Key for encrypted fields (the ORM's .encrypted() fields), in the same forms as
   * encryptionKey. Without it the field key is taken from the database's own encryption key
   * (the two layers then share one secret: whoever opens the database can read the fields; a
   * warning says so once), or, for a database that is not encrypted, from an automatic key file.
   */
  fieldKey?: KeyInput;
  /**
   * Bounds that stop one SQL statement from running forever or filling the memory:
   * `recursion` (steps of a WITH RECURSIVE query, default 10 000), `recursiveRows` (rows such a
   * query may produce, default 1 000 000) and `joinRows` (row combinations the joins of one
   * statement may look at, default 10 000 000). A statement that passes one fails with an error
   * that names it.
   */
  limits?: Partial<SqlLimits>;
  /**
   * How many parsed SQL statements are kept for reuse, by their text (default 500; 0 turns the
   * cache off). A repeated statement is then not parsed again. Only the parsed text is kept,
   * never anything about tables, so the cache needs no care when the schema changes.
   */
  statementCacheSize?: number;
  /**
   * The AI layer (see README, "AI"): `embed` turns texts into vectors (default: the built-in,
   * offline embedders.basic()), `chat` answers db.ask() (any provider, or a local model),
   * `cache` keeps embeddings of texts already seen, `hnsw` tunes approximate vector search.
   * Nothing here is loaded until a feature needs it.
   */
  ai?: AiOptions;
  /**
   * How often expired rows are deleted in the background, in ms (default 60 000; 0 turns the
   * background sweep off). Expired rows ($ttl models, collections with { ttl }, key-value
   * entries with a ttl) are hidden from reads at once either way; the sweep frees their space.
   */
  sweepInterval?: number;
}

/** What db.backup() returns */
export interface BackupResult {
  /** The backup file */
  file: string;
  /** Its size in bytes */
  bytes: number;
  /** The backup is encrypted (it is, exactly when the database is): the same key opens it */
  encrypted: boolean;
  /**
   * The database is encrypted with an automatic key (encryption: true): this key file is
   * needed to open the backup, and is not part of it. Keep a copy of it apart from the backup
   * (Antopus.restore takes it as { keyFile }).
   */
  keyFile: string | null;
  /**
   * How the copy was made: 'snapshot' (copied while writers went on, no checkpoint started
   * meanwhile) or 'locked' (other processes kept checkpointing, so the copy was made under the
   * write lock).
   */
  method: 'snapshot' | 'locked' | 'memory';
}

/** Open databases of this process (backup/restore refuse to replace them; closed on exit) */
const openDatabases = new Set<Antopus>();
let closeOnExitInstalled = false;

/**
 * When the process has nothing left to do (beforeExit), open file databases are closed
 * cleanly: committed changes are checkpointed into the database file and the log is removed.
 * Installed once per process; it schedules work only while a database is still open, so it
 * runs once per database and never keeps the process alive. (process.exit() and signals skip
 * beforeExit: a lock held at process.exit() is released by the 'exit' hook, one left by a
 * killed process is detected as stale, and the next open recovers from the log as usual.)
 */
function installCloseOnExit(): void {
  if (closeOnExitInstalled) return;
  closeOnExitInstalled = true;
  process.on('beforeExit', () => {
    const open = [...openDatabases];
    openDatabases.clear();
    for (const db of open) {
      // Its files were deleted meanwhile (a temporary folder removed): there is nothing to save
      if (!fs.existsSync(db.path)) continue;
      db.close().catch(err => {
        process.emitWarning(`Antopus: closing "${db.path}" on exit failed: ${err instanceof Error ? err.message : String(err)}`, { type: 'AntopusWarning', code: 'ANTOPUS_CLOSE_ON_EXIT' });
      });
    }
  });
}

/** db.ai: the AI layer's maintenance and building blocks */
export interface AiApi {
  /**
   * Embed every pending row now, and rebuild indexes made with another embedding model.
   * `{ index }` limits it to one index; `{ all: true }` re-embeds everything.
   */
  reindex(opts?: { index?: string; all?: boolean }): Promise<{ indexes: number; embedded: number; pending: number }>;
  /** Vector indexes, their model, size and pending rows, and the configured embedder and chat model */
  status(): Promise<AiStatus>;
  /** Vectors for texts, with the configured embedder */
  embed(texts: string[], opts?: { kind?: EmbedKind }): Promise<number[][]>;
  /** The tool set db.ask() and the MCP server use, for your own agent loop */
  tools(opts?: ToolOptions): Promise<ToolSet>;
}

/** Statements longer than this are parsed every time rather than kept (bounds the cache's memory) */
const MAX_CACHED_SQL_LENGTH = 16 * 1024;
/** Kinds of statement whose parsed form is never changed by running it, so it can be reused */
const REUSABLE_STATEMENTS: ReadonlySet<ASTStatement['type']> = new Set(['SELECT', 'QUERY', 'INSERT', 'UPDATE', 'DELETE', 'EXPLAIN']);

/** @internal Lets compact() give the rewritten file the identity (file id and data key) of the old one */
const ADOPT = Symbol('antopus.adopt');

interface EncryptionState {
  fileId: Buffer;
  /** The file id as text (names the automatic key file) */
  id: string;
  /** The key everything in the file is encrypted under (through derived keys). Never leaves this object. */
  dataKey: Buffer;
  source: KeySource;
}

/** How the field key of a database is found again; kept in the table _antopus_keys (nothing in it is secret) */
interface FieldKeyRecord {
  /** 'option': the fieldKey option. 'database': derived from the data key. 'file': an automatic key file. */
  source: 'option' | 'database' | 'file';
  /** Recognises the right key (see FieldKeys.check) */
  check: string;
  /** source 'file': id of the key file */
  id?: string;
  /** source 'option' with a passphrase: its salt (base64) and scrypt settings */
  salt?: string;
  scrypt?: ScryptParams;
}

const KEYS_TABLE = '_antopus_keys';
let sharedSecretWarned = false;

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
  /** studio option: whether the Studio should (still) run, and its start while it is loading */
  private studioWanted = false;
  private studioStarting: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  /** A refresh failed part-way: the next one reloads everything */
  private reloadAll = false;
  /** Set while the database is encrypted and open */
  private encryption: EncryptionState | null = null;
  /** Opening failed: close() then leaves every file as it is */
  private initFailed = false;
  private fieldKeyOption: KeyInput | undefined;
  /** Parsed statements by SQL text, least recently used first */
  private statements = new Map<string, ASTStatement>();
  private statementCacheSize: number;
  private fieldKeysPromise: Promise<FieldKeys> | null = null;
  private aiOptions: AiOptions | undefined;
  private aiPromise: Promise<AiEngine> | null = null;
  /** Run after a rollback and when another process changed the file (AI layer caches) */
  private resetHooks: (() => void)[] = [];
  /** Live queries (db.watch, db.<model>.watch) */
  private feed: ChangeFeed;
  /** The background sweep of expired rows */
  private sweeper: Sweeper;
  private kvStore: KeyValue | null = null;
  public readonly path: string;
  public readonly initPromise: Promise<void>;
  /** Blob storage: buckets of files with content type and size */
  public readonly storage: BlobStorage;
  /** Full-text search indexes (Elasticsearch-style queries, BM25 ranking, highlighting, aggregations) */
  public readonly search: SearchEngine;
  /** The property graph: push JSON, find by property and relationship, traverse, paths (see Graph) */
  public readonly graph: Graph;

  constructor(options?: string | AntopusOptions) {
    const opts: AntopusOptions = typeof options === 'string' ? { path: options } : options ?? {};
    const inMemory = opts.path === ':memory:';
    // A key that cannot be a key is a mistake in the call: say so before any file is touched.
    // (In-memory databases are never encrypted; the options are ignored there.)
    let key: ParsedKey | null = !inMemory && opts.encryptionKey !== undefined ? parseKey(opts.encryptionKey, 'encryptionKey') : null;
    if (opts.fieldKey !== undefined) parseKey(opts.fieldKey, 'fieldKey');
    this.fieldKeyOption = opts.fieldKey;
    if (opts.ai !== undefined && (opts.ai === null || typeof opts.ai !== 'object' || Array.isArray(opts.ai))) {
      throw new AiError('VALIDATION', 'The ai option must be an object: { embed?, chat?, cache?, hnsw? }');
    }
    this.aiOptions = opts.ai;
    const sweepInterval = opts.sweepInterval ?? DEFAULT_SWEEP_INTERVAL;
    if (typeof sweepInterval !== 'number' || !Number.isFinite(sweepInterval) || sweepInterval < 0) throw new Error(`sweepInterval must be a number of ms, 0 or more, got ${String(sweepInterval)}`);
    const cacheSize = opts.statementCacheSize ?? 500;
    if (!Number.isInteger(cacheSize) || cacheSize < 0) throw new Error(`statementCacheSize must be a whole number that is not negative, got ${cacheSize}`);
    this.statementCacheSize = cacheSize;
    for (const [name, value] of Object.entries(opts.limits ?? {})) {
      if (!['recursion', 'recursiveRows', 'joinRows'].includes(name)) throw new Error(`Unknown limit "${name}" (limits are recursion, recursiveRows and joinRows)`);
      if (typeof value !== 'number' || !(value >= 1)) throw new Error(`limits.${name} must be a number of at least 1, got ${value}`);
    }
    const wantEncryption = !inMemory && (key !== null || opts.encryption === true);
    const adopt = (opts as { [ADOPT]?: { fileId: Buffer; dataKey: Buffer } })[ADOPT];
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
    this.executor = new QueryExecutor(catalog, this.rls, ready, txm, fn => this.consistentRead(fn), opts.limits);
    this.parser = new SQLParser();
    const search = new SearchEngine(catalog, this.executor, ready, txm);
    this.search = search;
    const storageEngine = new StorageEngine(catalog, this.rls, ready, fn => txm.transact(fn));

    // Table metadata (root pages, row counts) is saved with every commit; after a rollback the
    // in-memory state is re-read from the restored pages
    txm.onBeforeCommit(() => catalog.persistAll());
    txm.onRollback(() => catalog.reload());
    txm.onRollback(() => search.reload());
    const graphStore = new GraphStore({
      catalog,
      executor: this.executor,
      rls: this.rls,
      ready,
      transaction: fn => this.transaction(fn),
      read: async fn => {
        await this.sync();
        return this.consistentRead(fn);
      },
    });
    this.graph = new Graph(graphStore);
    graphStore.aiLoader = () => this.aiEngine();
    txm.onRollback(async () => {
      for (const hook of this.resetHooks) hook();
    });
    // Live queries: the executor reports row changes of watched tables; they are delivered after the commit
    this.feed = new ChangeFeed({
      txm,
      executor: this.executor,
      catalog,
      rls: this.rls,
      shared: log instanceof FileWal,
      refresh: () => this.sync(),
      read: async fn => {
        await this.sync();
        return this.consistentRead(fn);
      },
      transaction: fn => this.transaction(fn),
      isClosed: () => this.closed,
    });
    this.executor.setChangeTap(this.feed);
    this.resetHooks.push(() => this.feed.reset());
    this.sweeper = new Sweeper(
      {
        transaction: fn => this.transaction(fn),
        read: async fn => {
          await this.sync();
          return this.consistentRead(fn);
        },
        isClosed: () => this.closed,
      },
      sweepInterval
    );
    // Key-value entries with a ttl
    this.sweeper.add({
      name: 'the key-value store',
      due: now => kvExpiredDue(catalog, now),
      sweep: (batch, now) => sweepKv(catalog, batch, now),
    });
    if (log instanceof FileWal) {
      openDatabases.add(this);
      installCloseOnExit();
    }
    // Property ids cached by the graph may belong to the rolled-back transaction
    txm.onRollback(async () => graphStore.reset());
    // The record of the field key may have been part of what was rolled back: look again next time
    txm.onRollback(async () => {
      this.fieldKeysPromise = null;
    });

    this.initPromise = (async () => {
      try {
        // A file written by 0.2.x (format v1) is upgraded first, under the write lock: its log is
        // recovered with the v1 rules, a backup is kept as "<file>.v1.bak", then it is stamped v2
        if (log instanceof FileWal) await upgradeIfNeeded(dbPath, log, vfs);
        // Encrypted or not is settled next, before a single page is read: the key is checked,
        // and from then on the file and the log are read and written through it
        if (log instanceof FileWal && vfs instanceof FileVFS) await this.unlock(log, vfs, key, wantEncryption, adopt);
        // Recovery: committed transactions still in the log are copied into the file first
        if (log instanceof FileWal && log.hasCommittedPages) await txm.exclusive(() => bpm.checkpoint());
        await txm.transact(async () => {
          await catalog.init();
          await storageEngine.maintain();
        });
        await search.init();
        // Vector indexes recorded in the file are followed from the start, so no write (SQL,
        // graph) slips past them before the app's schema is loaded
        if (catalog.getTable('_antopus_vectors')) await this.loadAi();
      } catch (err) {
        this.initFailed = true;
        // The key the app passed is not kept: only the keys derived from it are
        if (key?.kind === 'raw') wipe(key.key);
        key = null;
        // A database that did not open releases its files at once, without waiting for a
        // close() the app may never call: otherwise the empty log it created (or one a later
        // open sealed because this connection was still listed) stays behind and blocks a later
        // Antopus.decrypt / open. A log with records or one another connection uses is kept.
        await this.releaseFailedOpen().catch(() => {});
        throw err;
      } finally {
        if (key?.kind === 'raw') wipe(key.key);
        key = null;
      }
    })();
    this.storage = new BlobStorage(storageEngine);

    if (opts.studio) {
      const studioOpts = typeof opts.studio === 'object' ? opts.studio : {};
      this.studioWanted = true;
      // The Studio module is loaded only now, and only once the database is open: an app that
      // never enables it never loads its code
      this.studioStarting = this.initPromise.then(
        async () => {
          const { StudioServer } = await import('./studio/server.js');
          if (!this.studioWanted) return;
          const server = new StudioServer(this, studioOpts);
          this.studioServer = server;
          try {
            const url = await server.start();
            console.log(`\n⚡ Antopus Studio is running at: ${url}`);
            console.log(`📁 Database: ${this.path}`);
            console.log(`🔓 You enabled this console (studio: true). It has no authentication — keep it on this machine, or put your own auth in front of it.\n`);
          } catch (err) {
            // A Studio that cannot start (port taken ...) does not take the app down with it
            if (this.studioServer === server) this.studioServer = null;
            console.error(`Antopus Studio could not start: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
        () => {
          // The database did not open, so there is nothing to show; the reason reaches the app
          // through initPromise and every query
        }
      );
    }
  }

  /**
   * Settle whether the database is encrypted, and if it is, check the key and route the file
   * and the log through it. Runs once while opening, before any page is read.
   *
   * What the file itself says decides (its first block is readable without a key): an existing
   * file is never re-interpreted because of an option. Creating an encrypted file, and loading
   * the key of one, happen under the write lock, so two processes opening the same new file end
   * up with one preamble and one data key.
   */
  private async unlock(log: FileWal, vfs: FileVFS, key: ParsedKey | null, wanted: boolean, adopt?: { fileId: Buffer; dataKey: Buffer }): Promise<void> {
    const file = nodePath.resolve(this.path);
    const refuse = (info: { state: string }): void => {
      if (info.state !== 'other') return;
      // Give the reason the header check gives; a header that passes it has an "encrypted" flag
      // and key block that contradict each other
      const head = Buffer.alloc(128);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, head, 0, 128, 0);
      } finally {
        fs.closeSync(fd);
      }
      inspectHeader(head, this.path);
      throw new FormatError(`"${this.path}" has a damaged header: it is marked as ${head.readUInt32LE(20) & FLAG_ENCRYPTED ? 'encrypted but has no key block' : 'not encrypted but has a key block'}`);
    };
    const notEncrypted = () =>
      new EncryptionError('NOT_ENCRYPTED', `"${this.path}" is not encrypted, but ${key ? 'an encryptionKey was given' : 'encryption was asked for'}. Open it without, or encrypt it first with Antopus.encrypt(file, key)`);

    let info = inspectFile(file);
    refuse(info);
    // The log of an encrypted database next to a file that is not one: they do not belong together
    const strayLog = (what: string) =>
      new FormatError(`"${this.path}.wal" is the log of an encrypted database, but "${this.path}" is ${what}. If the log is a leftover, delete it`);
    if (info.state === 'v2' && !info.encrypted) {
      if (wanted) throw notEncrypted();
      if (log.sealedWithoutKey) throw strayLog('not encrypted');
      return;
    }
    if (info.state === 'blank' && !wanted) {
      // A new, plain database
      if (log.sealedWithoutKey) throw strayLog('empty');
      return;
    }
    // No key at all for an encrypted file: say so at once, without waiting for the lock
    if (info.encrypted && !key) this.keyFromFile(parsePreamble(info.block!, this.path));

    await log.lock(true);
    try {
      // Look again: another process may have created (or encrypted) the file while we waited
      info = inspectFile(file);
      refuse(info);
      if (info.state === 'v2' && !info.encrypted) throw notEncrypted();

      let state: EncryptionState;
      if (info.encrypted) {
        const preamble = parsePreamble(info.block!, this.path);
        const master = await this.masterKey(preamble, key);
        try {
          state = { fileId: Buffer.from(preamble.fileId), id: preamble.id, dataKey: unwrapDataKey(preamble, master, this.path), source: preamble.source };
        } finally {
          wipe(master);
        }
      } else {
        // The file is empty. A plain database that has only written to its log so far looks
        // the same from the file alone: its committed pages give it away
        if (!wanted) return;
        if (log.sealedWithoutKey) throw strayLog('empty');
        if (log.hasCommittedPages) throw notEncrypted();
        state = await this.createEncrypted(file, key, adopt);
      }
      vfs.useCipher(databaseCipher(state.dataKey, state.fileId));
      log.useCipher(new LogCipher(state.dataKey, state.fileId));
      this.catalog.fileFlags = FLAG_ENCRYPTED;
      this.encryption = state;
    } finally {
      log.unlock();
    }
  }

  /** The key kept in the automatic key file of an encrypted database; KEY_REQUIRED if there is none */
  private keyFromFile(preamble: Preamble): Buffer {
    const fromFile = readKeyFile(preamble.id);
    if (fromFile) return fromFile;
    throw new EncryptionError('KEY_REQUIRED', preamble.source === KeySource.KeyFile
      ? `"${this.path}" is encrypted with an automatic key, and its key file "${keyFilePath(preamble.id)}" is not on this machine. Restore the key file, or pass the key as encryptionKey`
      : `"${this.path}" is encrypted: an encryption key is required (pass encryptionKey${preamble.source === KeySource.Passphrase ? ', the passphrase it was encrypted with' : ''})`);
  }

  /** The master key for an existing encrypted file, from the key given or the automatic key file */
  private async masterKey(preamble: Preamble, key: ParsedKey | null): Promise<Buffer> {
    if (!key) return this.keyFromFile(preamble);
    if (key.kind === 'raw') return Buffer.from(key.key);
    if (preamble.source !== KeySource.Passphrase) {
      // The file was not encrypted with a passphrase, so no passphrase can be right
      throw new EncryptionError('WRONG_KEY', `Wrong encryption key for "${this.path}" (it was encrypted with a 32-byte key, not a passphrase)`);
    }
    return stretch(key.text, preamble.salt, preamble.scrypt);
  }

  /**
   * Make the (empty) file an encrypted database: write its preamble, safely on disk before
   * anything else is written. Called under the write lock.
   */
  private async createEncrypted(file: string, key: ParsedKey | null, adopt?: { fileId: Buffer; dataKey: Buffer }): Promise<EncryptionState> {
    const fileId = adopt ? Buffer.from(adopt.fileId) : nodeCrypto.randomBytes(FILE_ID_SIZE);
    const id = fileId.toString('hex');
    const dataKey = adopt ? Buffer.from(adopt.dataKey) : nodeCrypto.randomBytes(32);
    let master: Buffer;
    let source: KeySource;
    let salt: Buffer | undefined;
    if (key?.kind === 'raw') {
      master = Buffer.from(key.key);
      source = KeySource.Key;
    } else if (key) {
      salt = newSalt();
      master = await stretch(key.text, salt, SCRYPT_DEFAULT);
      source = KeySource.Passphrase;
    } else {
      // No key given: a random one, kept in a key file. The key file is on disk before the
      // database says it is encrypted, so there is never an encrypted file without its key
      source = KeySource.KeyFile;
      const existing = readKeyFile(id);
      master = existing ?? nodeCrypto.randomBytes(32);
      if (!existing) createKeyFile(id, master);
    }
    const block = buildPreamble({ fileId, source, salt, scrypt: SCRYPT_DEFAULT, master, dataKey });
    wipe(master);
    const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666);
    try {
      fs.writeSync(fd, block, 0, PREAMBLE_SIZE, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { fileId, id, dataKey, source };
  }

  /**
   * Change the key of an encrypted database. Instant, whatever the size of the database: the
   * data stays encrypted under the same internal data key, and only the small block that wraps
   * that key is rewritten for the new key. Give a 32-byte key or a passphrase, as for
   * encryptionKey.
   *
   * From then on only the new key opens the file. Connections that are open (here or in other
   * processes) keep working. Note what rekey cannot do: someone who has BOTH the old key and a
   * copy of the file made before the rekey can still read that copy (and, since the data key
   * is unchanged, later copies too). After a key was exposed, use Antopus.decrypt and
   * Antopus.encrypt to re-encrypt the data under a new data key.
   */
  async rekey(newKey: KeyInput): Promise<void> {
    const parsed = parseKey(newKey, 'rekey: the new key');
    await this.initPromise;
    const state = this.encryption;
    const log = this.log;
    if (!state || !(log instanceof FileWal)) {
      throw new EncryptionError('NOT_ENCRYPTED', `"${this.path}" is not encrypted, so it has no key to change${this.path === ':memory:' ? ' (in-memory databases are never encrypted)' : '. Encrypt it with Antopus.encrypt(file, key)'}`);
    }
    if (this.closed) throw new Error('The database is closed');
    if (this.txm.current()) throw new Error('rekey() is not possible inside a transaction');
    const file = nodePath.resolve(this.path);
    let salt: Buffer | undefined;
    const master = parsed.kind === 'raw' ? Buffer.from(parsed.key) : await stretch(parsed.text, (salt = newSalt()), SCRYPT_DEFAULT);
    try {
      // Under the write lock: no other process changes the preamble or opens the file meanwhile
      await this.txm.exclusive(async () => {
        const info = inspectFile(file);
        const current = info.encrypted && info.block ? parsePreamble(info.block, this.path) : null;
        if (!current || !preambleMatches(current, state.dataKey)) {
          throw new EncryptionError('TAMPERED', `"${this.path}" no longer holds the key block of the database that is open: the file was replaced or changed`);
        }
        const source = parsed.kind === 'raw' ? KeySource.Key : KeySource.Passphrase;
        const block = buildPreamble({ fileId: state.fileId, source, salt, scrypt: SCRYPT_DEFAULT, master, dataKey: state.dataKey });
        const fd = fs.openSync(file, 'r+');
        try {
          // The used bytes all lie in the first disk sector: the old key block or the new one
          // is on disk, never a mix
          fs.writeSync(fd, block, 0, PREAMBLE_USED, 0);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        // The automatic key no longer opens anything
        if (state.source === KeySource.KeyFile) removeKeyFile(state.id);
        state.source = source;
      });
    } finally {
      wipe(master);
      if (parsed.kind === 'raw') wipe(parsed.key);
    }
  }

  /**
   * @internal The keys for encrypted fields (see the fieldKey option), found or made on first
   * use. How the key is found again is recorded in the table _antopus_keys, together with a
   * check value, so a wrong fieldKey is reported as WRONG_KEY instead of as damaged values.
   */
  fieldKeys(): Promise<FieldKeys> {
    if (!this.fieldKeysPromise) {
      const promise: Promise<FieldKeys> = this.initPromise.then(() => this.txm.transact(() => this.loadFieldKeys()));
      this.fieldKeysPromise = promise;
      promise.catch(() => {
        if (this.fieldKeysPromise === promise) this.fieldKeysPromise = null;
      });
    }
    return this.fieldKeysPromise;
  }

  private async fieldKeyRecord(): Promise<FieldKeyRecord | null> {
    if (!this.catalog.getTable(KEYS_TABLE)) return null;
    const stored = (await this.executor.execute(this.parser.parse(`SELECT value FROM ${KEYS_TABLE} WHERE name = ?`), ['field-key'], SYSTEM_CONTEXT)).rows[0]?.value;
    if (typeof stored !== 'string') return null;
    let record: any;
    try {
      record = JSON.parse(stored);
    } catch {
      record = null;
    }
    if (!record || typeof record !== 'object' || !['option', 'database', 'file'].includes(record.source) || typeof record.check !== 'string') {
      throw new EncryptionError('TAMPERED', `The record of the field key in "${this.path}" (table ${KEYS_TABLE}) is damaged`);
    }
    return { source: record.source, check: record.check, id: typeof record.id === 'string' ? record.id : undefined, salt: typeof record.salt === 'string' ? record.salt : undefined, scrypt: record.scrypt && typeof record.scrypt === 'object' ? { logN: Number(record.scrypt.logN), r: Number(record.scrypt.r), p: Number(record.scrypt.p) } : undefined };
  }

  private async saveFieldKeyRecord(record: FieldKeyRecord): Promise<void> {
    if (!this.catalog.getTable(KEYS_TABLE)) {
      await this.catalog.createTable(KEYS_TABLE, [
        { name: 'name', type: 'TEXT', isPrimaryKey: true },
        { name: 'value', type: 'TEXT', isNotNull: true },
      ]);
    }
    await this.executor.execute(this.parser.parse(`DELETE FROM ${KEYS_TABLE} WHERE name = ?`), ['field-key'], SYSTEM_CONTEXT);
    await this.executor.execute(this.parser.parse(`INSERT INTO ${KEYS_TABLE} (name, value) VALUES (?, ?)`), ['field-key', JSON.stringify(record)], SYSTEM_CONTEXT);
  }

  /** The root key of the field layer derived from this database's data key */
  private databaseFieldRoot(state: EncryptionState): Buffer {
    return deriveKey(state.dataKey, state.fileId, 'field-root/v1');
  }

  private async loadFieldKeys(): Promise<FieldKeys> {
    const record = await this.fieldKeyRecord();
    const where = `"${this.path}"`;
    let root: Buffer;
    let next: Omit<FieldKeyRecord, 'check'>;
    if (this.fieldKeyOption !== undefined) {
      const parsed = parseKey(this.fieldKeyOption, 'fieldKey');
      if (parsed.kind === 'raw') {
        root = parsed.key;
        next = { source: 'option' };
      } else {
        // A passphrase needs a salt that stays with the database
        const known = record?.source === 'option' && record.salt && record.scrypt ? record : null;
        const scrypt = known?.scrypt ?? SCRYPT_DEFAULT;
        checkScryptParams(scrypt, where);
        const salt = known ? Buffer.from(known.salt!, 'base64') : newSalt();
        root = await stretch(parsed.text, salt, scrypt);
        next = { source: 'option', salt: salt.toString('base64'), scrypt };
      }
    } else if (record?.source === 'option') {
      throw new EncryptionError('KEY_REQUIRED', `The encrypted fields of ${where} were written with a fieldKey; pass the same fieldKey to read or write them`);
    } else if (record?.source === 'file') {
      const fromFile = record.id ? readKeyFile(record.id) : null;
      if (!fromFile) throw new EncryptionError('KEY_REQUIRED', `The key file for the encrypted fields of ${where}${record.id ? ` ("${keyFilePath(record.id)}")` : ''} is not on this machine. Restore it, or pass the key as fieldKey`);
      root = fromFile;
      next = { source: 'file', id: record.id };
    } else if (this.encryption) {
      root = this.databaseFieldRoot(this.encryption);
      next = { source: 'database' };
      if (!sharedSecretWarned) {
        sharedSecretWarned = true;
        process.emitWarning(
          'Encrypted fields use a key derived from the database encryption key: the two layers share one secret, so whoever can open the database can also read the encrypted fields. Pass a separate fieldKey to keep them apart.',
          { type: 'AntopusWarning', code: 'ANTOPUS_SHARED_FIELD_KEY' }
        );
      }
    } else if (record?.source === 'database') {
      throw new EncryptionError('KEY_REQUIRED', `The encrypted fields of ${where} were written while the database was encrypted, with a key derived from it; that key is gone with the encryption. Pass the field key as fieldKey`);
    } else if (this.path === ':memory:') {
      // Nothing outlives the process: a random key that is never stored
      root = nodeCrypto.randomBytes(32);
      next = { source: 'option' };
    } else {
      // A plain database and no key given: a random key in an automatic key file
      const id = nodeCrypto.randomBytes(16).toString('hex');
      root = nodeCrypto.randomBytes(32);
      createKeyFile(id, root);
      next = { source: 'file', id };
    }
    const keys = new FieldKeys(root);
    wipe(root);
    if (record) {
      if (!keys.matches(record.check)) {
        keys.destroy();
        throw new EncryptionError('WRONG_KEY', `Wrong field key for ${where}: its encrypted fields were written with another key`);
      }
    } else {
      await this.saveFieldKeyRecord({ ...next, check: keys.check() });
    }
    return keys;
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
    for (const hook of this.resetHooks) hook();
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
    // Split by the lexer: a ; inside a string, a quoted name or a comment does not end a statement
    const statements = splitStatements(sql);

    for (const stmtSql of statements) {
      await this.executor.execute(this.parse(stmtSql), [], securityContext);
    }
  }

  /**
   * The parsed form of a statement, from the statement cache when its text was seen before.
   * What is cached is only the parse of the text: tables, columns and indexes are looked up
   * each time a statement runs, so a schema change (here or in another process) cannot leave a
   * stale plan behind.
   */
  private parse(sql: string): ASTStatement {
    const cached = this.statements.get(sql);
    if (cached) {
      // Used again: move to the young end
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const ast = this.parser.parse(sql);
    if (this.statementCacheSize > 0 && sql.length <= MAX_CACHED_SQL_LENGTH && REUSABLE_STATEMENTS.has(ast.type)) {
      if (this.statements.size >= this.statementCacheSize) {
        this.statements.delete(this.statements.keys().next().value as string);
      }
      this.statements.set(sql, ast);
    }
    return ast;
  }

  /**
   * Prepare a statement once and run it many times with different parameters:
   *
   * ```ts
   * const byEmail = db.prepare('SELECT * FROM users WHERE email = ?');
   * const user = await byEmail.get(['ada@x.io']);    // first row, or undefined
   * const rows = await byEmail.all(['ada@x.io']);    // every row
   * await db.prepare('UPDATE users SET name = ? WHERE id = ?').run(['Ada', 1]);   // { rowCount, ... }
   * ```
   *
   * The SQL is checked now (a syntax error is thrown here); tables and columns are looked up on
   * every run, so a prepared statement keeps working after ALTER TABLE, and fails with a clear
   * error if its table was dropped.
   */
  prepare<T = Record<string, any>>(sql: string, securityContext?: any): PreparedStatement<T> {
    const ast = this.parser.parse(sql);
    // Statements that create things are parsed afresh on each run (running them changes their parsed form)
    const reusable = REUSABLE_STATEMENTS.has(ast.type) ? ast : null;
    // A context given here is fixed (ScopedDB.prepare); without one, each run may pass its own
    const bound = securityContext !== undefined;
    return new PreparedStatement<T>(sql, (params, context) => this.executor.execute(reusable ?? this.parser.parse(sql), params, bound ? securityContext : context) as Promise<QueryResult<T>>);
  }

  /**
   * Execute parameterized SQL query and return results
   */
  async query<T = Record<string, any>>(
    sql: string,
    params: any[] = [],
    securityContext?: any
  ): Promise<QueryResult<T>> {
    return this.executor.execute(this.parse(sql), params, securityContext) as Promise<QueryResult<T>>;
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
  collection<T extends Record<string, any> = Record<string, any>>(name: string, options: CollectionOptions = {}): Collection<T> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Collection<T>(name, this.executor, this.catalog, options);
      this.collections.set(name, col);
      if (col.ttl !== null) this.sweeper.add(col.sweepTarget());
    } else if (options.ttl !== undefined && col.ttl === null) {
      col.configure(options);
      this.sweeper.add(col.sweepTarget());
    } else {
      col.configure(options);
    }
    return col as Collection<T>;
  }

  // ---------- Live queries ----------

  /**
   * Watch a table: `callback` gets every committed change of its rows, as
   * `{ type: 'add' | 'set' | 'remove', row, old?, table }` (old: the row before a set).
   * Returns the function that stops watching.
   *
   * - Called only after the change is committed (never for work that is rolled back), outside
   *   the transaction and the write lock, in commit order. A slow callback holds up only later
   *   events of this watcher, never a writer; what it throws goes to `onError` (or a process
   *   warning).
   * - Changes made by other processes arrive too, through polling every `pollMs` (default 250;
   *   the timer never keeps the process alive, and stops with the last watcher).
   * - With `context` (or through db.as(ctx).watch), only rows the context may SELECT under
   *   row-level security are delivered: a row that comes into view is an add, one that goes out
   *   of view a remove.
   */
  watch<R extends Record<string, any> = Record<string, any>>(table: string, callback: (event: ChangeEvent<R>) => void | Promise<void>, opts: WatchOptions & { context?: unknown } = {}): () => void {
    if (typeof callback !== 'function') throw new TypeError('watch(table, callback): the callback must be a function');
    const context = opts.context;
    const rls = this.rls;
    return this.subscribe(
      table,
      change => {
        const event = viewEvent(change, row => rls.authorize(change.table, 'SELECT', context, row));
        if (event) return callback({ ...event, table: change.table } as ChangeEvent<R>);
      },
      opts
    );
  }

  /** @internal Raw committed row changes of a table (the ORM's watch builds on this) */
  subscribe(table: string, handler: ChangeHandler, opts: WatchOptions = {}): () => void {
    if (this.closed) throw new Error('The database is closed');
    return this.feed.subscribe(table, handler, opts);
  }

  /** @internal Watchers active and whether the poll timer runs (tests) */
  get watchState(): { watchers: number; polling: boolean } {
    return { watchers: this.feed.watcherCount, polling: this.feed.timerActive };
  }

  // ---------- Key-value store ----------

  /**
   * The key-value store (table _antopus_kv): set / get / has / del / incr / keys / clear,
   * namespaces with kv.ns(name), a time to live per key. Row-level security does not apply to
   * it; db.as(ctx).kv is the same store. See KeyValue.
   */
  get kv(): KeyValue {
    if (!this.kvStore) {
      this.kvStore = new KeyValue({
        catalog: this.catalog,
        transaction: fn => this.transaction(fn),
        read: async fn => {
          await this.sync();
          return this.consistentRead(fn);
        },
      });
    }
    return this.kvStore;
  }

  // ---------- Expiry ----------

  /** @internal Have the background sweep delete expired rows of something (the ORM's $ttl models) */
  addSweepTarget(target: SweepTarget): () => void {
    return this.sweeper.add(target);
  }

  /**
   * Delete expired rows now ($ttl models, collections with { ttl }, key-value entries with a
   * ttl), in small transactions; returns how many were deleted. The background sweep does the
   * same every sweepInterval ms.
   */
  async sweepExpired(): Promise<number> {
    await this.initPromise;
    if (this.closed) throw new Error('The database is closed');
    if (this.txm.current()) throw new Error('sweepExpired() is not possible inside a transaction');
    return this.sweeper.run();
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

  /** The views of the database (CREATE VIEW): name, the SELECT as written, and column names if the view gives its own */
  async getViews(): Promise<ViewDef[]> {
    await this.sync();
    return this.catalog.listViews().map(v => ({ ...v }));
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
      encrypted: this.encryption !== null || (this.catalog.headerFlags & FLAG_ENCRYPTED) !== 0,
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
    const host = this.ormHost();
    return createClient<S>(new OrmEngine(host, schema), host, undefined);
  }

  /** @internal What the ORM engines (builder and simple API) need from this database */
  ormHost(): OrmHost {
    return {
      catalog: this.catalog,
      executor: this.executor,
      storage: this.storage,
      search: this.search,
      ready: () => this.sync(),
      transaction: fn => this.transaction(fn),
      hasSelectPolicy: table => (this.rls.listPolicies(table)[0]?.policies ?? []).some(p => p.actions.includes('SELECT')),
      fieldKeys: () => this.fieldKeys(),
      ai: () => this.aiEngine(),
    };
  }

  // ---------- AI ----------

  /** The AI engine, made (and its module loaded) on first use */
  private loadAi(): Promise<AiEngine> {
    if (!this.aiPromise) {
      const promise = import('./ai/engine.js').then(async m => {
        const engine = new m.AiEngine(
          {
            catalog: this.catalog,
            executor: this.executor,
            search: this.search,
            graph: this.graph,
            transaction: fn => this.transaction(fn),
            read: async fn => {
              await this.sync();
              return this.consistentRead(fn);
            },
            inTransaction: () => this.txm.current() !== null,
            isClosed: () => this.closed,
            onReset: fn => this.resetHooks.push(fn),
            beforeCommit: (key, fn) => {
              const tx = this.txm.current();
              if (!tx) return false;
              tx.beforeCommit.set(key, fn);
              return true;
            },
          },
          this.aiOptions
        );
        await engine.start();
        return engine;
      });
      this.aiPromise = promise;
      promise.catch(() => {
        if (this.aiPromise === promise) this.aiPromise = null;
      });
    }
    return this.aiPromise;
  }

  /** @internal The AI engine (waits for the database to open) */
  async aiEngine(): Promise<AiEngine> {
    await this.initPromise;
    if (this.closed) throw new Error('The database is closed');
    return this.loadAi();
  }

  /** The AI layer: reindex(), status(), embed(), tools() (see AiApi) */
  get ai(): AiApi {
    return {
      reindex: opts => this.aiEngine().then(e => e.reindex(opts)),
      status: () => this.aiEngine().then(e => e.status()),
      embed: (texts, opts) => this.aiEngine().then(e => e.embedder(texts, opts)),
      tools: opts => this.toolsFor(opts ?? {}, null),
    };
  }

  /** @internal */
  async toolsFor(opts: ToolOptions, bridge: SimpleBridge | null): Promise<ToolSet> {
    await this.initPromise;
    const { createTools } = await import('./ai/tools.js');
    return createTools(this, opts, bridge);
  }

  /**
   * Ask a question about the data in plain language: the configured chat model (ai.chat) looks
   * things up with read-only tools (or, with { write: true }, may also change data), and answers.
   * Returns the answer and every tool call it made. Bounded by maxSteps (default 8) and
   * timeoutMs (default 120 000).
   */
  ask(question: string, opts: AskOptions & { context?: unknown } = {}): Promise<AskResult> {
    return this.askWith(question, opts, opts.context, null);
  }

  /** @internal */
  async askWith(question: string, opts: AskOptions, context: unknown, bridge: SimpleBridge | null): Promise<AskResult> {
    const engine = await this.aiEngine();
    if (!engine.chat) throw new AiError('NO_CHAT_MODEL', 'db.ask needs a chat model: pass ai: { chat: chatModels.deepseek({ apiKey }) } (or openai, anthropic, gemini, ollama, openaiCompatible, or your own function)');
    const tools = await this.toolsFor({ context, write: opts.write === true, labels: opts.labels ?? null, maxRows: opts.maxRows, maxBytes: opts.maxBytes }, bridge);
    const { runAsk } = await import('./ai/ask.js');
    return runAsk(engine.chat, tools, question, opts);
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

  // ---------- Backup, restore, check ----------

  /**
   * Copy the database into a backup file while the app keeps reading and writing. The backup
   * is a complete database on its own (open it like any other), holding every transaction
   * committed when the backup started.
   *
   * How: under the write lock, a checkpoint moves every committed change into the database
   * file; the lock is then given back and the file is copied while writers go on (their
   * commits only append to the log, and automatic checkpoints in this process wait until the
   * copy is done). If another process checkpoints during the copy, the copy is made again; after
   * three tries it is made under the write lock. The copy is written next to the target and
   * renamed into place, so `file` is never half written.
   *
   * An encrypted database gives an encrypted backup that the same key opens. With an automatic
   * key (encryption: true) the backup also needs the key file "<data folder>/keys/<id>.key",
   * which is NOT copied into it (that would defeat the encryption): `keyFile` in the result
   * says where it is; keep a copy of it apart from the backup.
   *
   * `file` may not be this database, nor a database that is open; an existing file is replaced.
   */
  async backup(file: string): Promise<BackupResult> {
    if (typeof file !== 'string' || file === '') throw new TypeError('backup(file): file must be a path');
    await this.initPromise;
    if (this.closed) throw new Error('The database is closed');
    if (this.txm.current()) throw new Error('backup() is not possible inside a transaction');
    const target = nodePath.resolve(file);
    if (this.path !== ':memory:') {
      const own = nodePath.resolve(this.path);
      if ([own, `${own}.wal`, `${own}.lock`, `${own}.conns`, `${own}.lock-wait`].includes(target)) {
        throw new Error(`backup(file): "${target}" is this database (or one of its files); choose another file`);
      }
    }
    Antopus.refuseOpen(target, 'backup(file)');
    fs.mkdirSync(nodePath.dirname(target), { recursive: true });
    const tmp = `${target}.${nodeCrypto.randomBytes(4).toString('hex')}.tmp`;
    let method: BackupResult['method'];
    try {
      if (!(this.log instanceof FileWal) || !(this.vfs instanceof FileVFS)) {
        // In memory: the committed pages, written out as a plain database file
        method = 'memory';
        await this.txm.exclusive(async () => {
          const fd = fs.openSync(tmp, 'w', 0o600);
          try {
            const n = this.vfs.pageCount();
            for (let id = 0; id < n; id++) fs.writeSync(fd, await this.vfs.readPage(id), 0, 4096, id * 4096);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        });
      } else {
        const log = this.log;
        const source = nodePath.resolve(this.path);
        const generation = () => log.changeToken().split(':')[0];
        const snapshot = () =>
          this.txm.exclusive(async () => {
            await this.bpm.checkpoint();
            return { gen: generation(), size: fs.statSync(source).size };
          });
        const hold = this.txm.holdCheckpoints();
        try {
          method = 'locked';
          for (let attempt = 0; attempt < 3; attempt++) {
            const { gen, size } = await snapshot();
            if (await copyPrefix(source, tmp, size, () => generation() === gen && !this.closed)) {
              if (generation() === gen) {
                method = 'snapshot';
                break;
              }
            }
          }
          if (method !== 'snapshot') {
            // Other processes keep checkpointing: copy while holding the write lock
            await this.txm.exclusive(async () => {
              await this.bpm.checkpoint();
              await copyPrefix(source, tmp, fs.statSync(source).size);
            });
          }
        } finally {
          hold();
        }
      }
      if (this.closed) throw new Error('The database was closed during the backup');
      fs.renameSync(tmp, target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    syncFolder(nodePath.dirname(target));
    const keyFile = this.encryption?.source === KeySource.KeyFile ? keyFilePath(this.encryption.id) : null;
    return { file: target, bytes: fs.statSync(target).size, encrypted: this.encryption !== null, keyFile, method };
  }

  /** A database that is open (here or in another process) must not be replaced */
  private static refuseOpen(target: string, what: string): void {
    for (const db of openDatabases) {
      if (!db.closed && db.path !== ':memory:' && nodePath.resolve(db.path) === target) {
        throw new Error(`${what}: "${target}" is a database that is open in this process; close it first`);
      }
    }
    const pid = openElsewhere(target);
    if (pid !== null) throw new Error(`${what}: "${target}" is a database that is open in another process (pid ${pid}); close it first`);
  }

  /**
   * Put a backup (made by db.backup(), or a copy of a closed database file) in place of a
   * database file. The target must not be open anywhere (close it first; this refuses
   * otherwise). The backup is checked to be an Antopus database first; the copy is written
   * next to the target and renamed over it, and the target's old log is removed (it belongs to
   * the old file).
   *
   * Encrypted backups stay encrypted (open the target with the same key). A backup of a
   * database with an automatic key needs that key file on this machine: if it is missing, pass
   * a copy as { keyFile } and it is checked against the backup and installed.
   */
  static async restore(backup: string, target: string, opts: RestoreOptions = {}): Promise<{ file: string; bytes: number; encrypted: boolean }> {
    if (typeof backup !== 'string' || backup === '' || typeof target !== 'string' || target === '') throw new TypeError('Antopus.restore(backup, target): both are file paths');
    const from = nodePath.resolve(backup);
    const to = nodePath.resolve(target);
    if (from === to) throw new Error('Antopus.restore: the backup and the target are the same file');
    Antopus.refuseOpen(to, 'Antopus.restore');
    const { encrypted } = checkBackupFile(from, opts);
    const bytes = await restoreFile(from, to);
    return { file: to, bytes, encrypted };
  }

  /**
   * Read the whole database and report problems: header and identity stamp, every page
   * (encrypted: its authentication tag), every B-tree (page types, key order, child and leaf
   * links, overflow chains, entry counts), pages used twice, the free list, rows that do not
   * decode, and index entries against rows (missing, extra, pointing at the wrong row).
   * Returns `{ ok, problems, stats }`; a healthy database gives `{ ok: true, problems: [] }`.
   *
   * Nothing is written. It reads what is committed; writers go on meanwhile (if one commits
   * during the check, the check runs again, and after two tries under the write lock).
   */
  async check(): Promise<CheckResult> {
    await this.initPromise;
    if (this.closed) throw new Error('The database is closed');
    if (this.txm.current()) throw new Error('check() is not possible inside a transaction');
    const log = this.log;
    const vfs = this.vfs;
    const encryption = this.encryption;
    const file = nodePath.resolve(this.path);
    const run = () => {
      vfs.refresh?.();
      return checkDatabase({
        pageCount: vfs.pageCount(),
        encrypted: encryption !== null,
        read: async id => log.committed(id) ?? (await vfs.readPage(id)),
        extra: () => {
          if (!encryption) return [];
          const problems: CheckProblem[] = [];
          try {
            const info = inspectFile(file);
            const current = info.encrypted && info.block ? parsePreamble(info.block, this.path) : null;
            if (!current || !preambleMatches(current, encryption.dataKey)) {
              problems.push({ kind: 'header', page: 0, message: 'The key block at the start of the file is not the one of this database (it was replaced or changed)' });
            }
          } catch (err) {
            problems.push({ kind: 'header', page: 0, message: `The key block at the start of the file is damaged: ${err instanceof Error ? err.message : String(err)}` });
          }
          return problems;
        },
      });
    };
    if (!(log instanceof FileWal)) return this.txm.exclusive(run);
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.refresh();
      const before = log.changeToken();
      const result = await run();
      if (log.changeToken() === before) return result;
    }
    return this.txm.exclusive(run);
  }

  /**
   * Check a database file (see db.check()): it is opened, checked and closed. A file that
   * cannot even be opened gives one problem saying why. Pass encryptionKey for an encrypted
   * file (not needed when its key is in an automatic key file).
   */
  static async check(filePath: string, options: { encryptionKey?: KeyInput } = {}): Promise<CheckResult> {
    if (!fs.existsSync(filePath)) throw new Error(`Database file "${nodePath.resolve(filePath)}" does not exist`);
    const db = new Antopus({ path: filePath, sweepInterval: 0, ...(options.encryptionKey !== undefined ? { encryptionKey: options.encryptionKey } : {}) });
    try {
      await db.initPromise;
    } catch (err) {
      await db.close().catch(() => {});
      if (err instanceof EncryptionError && (err.code === 'WRONG_KEY' || err.code === 'KEY_REQUIRED')) throw err;
      return {
        ok: false,
        problems: [{ kind: 'header', message: `The database cannot be opened: ${err instanceof Error ? err.message : String(err)}` }],
        stats: { pages: 0, usedPages: 0, freePages: 0, unusedPages: 0, tables: 0, indexes: 0, rows: 0, encrypted: inspectFile(filePath).encrypted },
      };
    }
    try {
      return await db.check();
    } finally {
      await db.close();
    }
  }

  /**
   * Rewrite a database file so it only takes the space its data needs. The file never shrinks
   * by itself after deletes (freed space is reused instead), so run this to reclaim it.
   *
   * The database must not be open anywhere else while this runs (close it first).
   * Pieces of interrupted uploads are dropped along the way.
   *
   * An encrypted database stays encrypted, with the same key: pass it as encryptionKey (not
   * needed when the key is in an automatic key file).
   */
  static compact(filePath: string, options: { encryptionKey?: KeyInput } = {}): Promise<{ before: number; after: number }> {
    return Antopus.rewrite(filePath, 'compact', options.encryptionKey);
  }

  /**
   * Encrypt an existing database file in place (see the encryptionKey option for what a key can
   * be; leave the key out to use an automatic key file, with the limits described at the
   * `encryption` option). The file is rewritten into a new encrypted file, which then takes the
   * place of the old one, exactly as compact() does; a file written by 0.2.x is upgraded first.
   *
   * The database must not be open anywhere else while this runs.
   *
   * What this cannot do: the old, unencrypted file is deleted, not wiped. Its bytes may stay
   * on the disk until they are overwritten, and copies made earlier (backups, "<file>.v1.bak"
   * left by a format upgrade) are not touched. Delete those yourself.
   */
  static encrypt(filePath: string, key?: KeyInput): Promise<{ before: number; after: number }> {
    return Antopus.rewrite(filePath, 'encrypt', key);
  }

  /**
   * Remove the encryption from a database file: it is rewritten as a plain file, which then
   * takes the place of the encrypted one. Needs the key (not when it is in an automatic key
   * file). The database must not be open anywhere else while this runs.
   *
   * Encrypted fields stay encrypted (they are a separate layer). If their key was derived from
   * the database key, it is saved to an automatic key file first, so they stay readable on this
   * machine.
   */
  static decrypt(filePath: string, key?: KeyInput): Promise<{ before: number; after: number }> {
    return Antopus.rewrite(filePath, 'decrypt', key);
  }

  /** compact, encrypt and decrypt: copy everything into a new file, then swap the files */
  private static async rewrite(filePath: string, mode: 'compact' | 'encrypt' | 'decrypt', key?: KeyInput): Promise<{ before: number; after: number }> {
    const file = nodePath.resolve(filePath);
    if (!fs.existsSync(file)) throw new Error(`Database file "${file}" does not exist`);
    if (key !== undefined) parseKey(key, mode === 'encrypt' ? 'encrypt: the key' : 'encryptionKey');
    const info = inspectFile(file);
    if (mode === 'encrypt' && info.encrypted) {
      throw new EncryptionError('ALREADY_ENCRYPTED', `"${file}" is encrypted already. To change its key, open it and call rekey(newKey)`);
    }
    if (mode === 'decrypt' && !info.encrypted && info.state !== 'other') {
      throw new EncryptionError('NOT_ENCRYPTED', `"${file}" is not encrypted: there is nothing to decrypt`);
    }
    const tmp = `${file}.compact`;
    for (const leftover of [tmp, `${tmp}.wal`]) fs.rmSync(leftover, { force: true });
    // An empty log nobody uses, left by a connection that ended without closing, may be of the
    // other kind (the sealed log of an encrypted database next to a plain file, or the other way
    // round): it holds nothing, and opening the file next to it would refuse it
    removeEmptyLog(file);
    const before = fs.statSync(file).size;

    const src = new Antopus({ path: file, ...(mode !== 'encrypt' && key !== undefined ? { encryptionKey: key } : {}) });
    try {
      await src.initPromise;
    } catch (err) {
      await src.close().catch(() => {});
      throw err;
    }
    const from = src.encryption;
    const dstOptions: AntopusOptions & { [ADOPT]?: { fileId: Buffer; dataKey: Buffer } } = { path: tmp };
    if (mode === 'encrypt') {
      if (key !== undefined) dstOptions.encryptionKey = key;
      else dstOptions.encryption = true;
    } else if (mode === 'compact' && from) {
      // Same key, and the same identity inside: everything derived from the data key (the
      // automatic key file's name, a field key derived from the database key) stays valid
      if (key !== undefined) dstOptions.encryptionKey = key;
      else dstOptions.encryption = true;
      dstOptions[ADOPT] = { fileId: from.fileId, dataKey: from.dataKey };
    }
    const dst = new Antopus(dstOptions);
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
      // Views are stored text: they come along as they are
      for (const view of src.catalog.listViews()) await dst.txm.transact(() => dst.catalog.createView(view));

      if (mode === 'decrypt' && from) {
        // Fields encrypted under a key derived from the database key would be lost with it:
        // keep that key in an automatic key file and point the plain database at it
        const record = await dst.fieldKeyRecord();
        if (record?.source === 'database') {
          const id = nodeCrypto.randomBytes(16).toString('hex');
          const root = src.databaseFieldRoot(from);
          createKeyFile(id, root);
          wipe(root);
          await dst.txm.transact(() => dst.saveFieldKeyRecord({ source: 'file', id, check: record.check }));
        }
      }
    } catch (err) {
      await dst.close().catch(() => {});
      await src.close().catch(() => {});
      for (const leftover of [tmp, `${tmp}.wal`]) fs.rmSync(leftover, { force: true });
      throw err;
    }
    const oldKeyFile = mode === 'decrypt' && from?.source === KeySource.KeyFile ? from.id : null;
    await dst.close();
    await src.close();
    // The (empty) log of the old file must not end up next to the new one: after encrypt or
    // decrypt it is of the wrong kind, and the new file would refuse it
    removeEmptyLog(file);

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
    // The automatic key of the encrypted file opens nothing any more
    if (oldKeyFile) removeKeyFile(oldKeyFile);
    return { before, after: fs.statSync(file).size };
  }

  private closing: Promise<void> | null = null;
  private failedRelease: Promise<void> | null = null;

  /**
   * The database never opened (wrong or missing key, not a database, ...): nothing was changed,
   * and nothing is changed now. Its log is not checkpointed or cut by a connection that could
   * not read it; it is deleted only when it holds no record and no other connection is open
   * (FileWal.closeUnopened). Runs once, as soon as opening fails; close() then has nothing left
   * to do.
   */
  private releaseFailedOpen(): Promise<void> {
    if (!this.failedRelease) {
      this.failedRelease = (async () => {
        this.closed = true;
        openDatabases.delete(this);
        await this.sweeper.stop();
        await this.feed.stop();
        await this.vfs.close().catch(() => {});
        if (this.log instanceof FileWal) await this.log.closeUnopened();
        else this.log.close();
        this.txm.dispose();
      })();
    }
    return this.failedRelease;
  }

  /**
   * Graceful database shutdown: watchers and the expiry sweep stop, a transaction left open
   * with BEGIN is rolled back, committed changes are checkpointed into the database file and
   * the log is removed. Calling it again (also while it runs) does nothing more.
   */
  close(): Promise<void> {
    if (this.closed && !this.closing) return Promise.resolve();
    if (!this.closing) {
      const closing = this.closeNow();
      this.closing = closing;
      // A close that failed may be tried again
      closing.catch(() => {
        if (this.closing === closing) this.closing = null;
      });
    }
    return this.closing;
  }

  private async closeNow(): Promise<void> {
    if (this.closed) return;
    this.studioWanted = false;
    if (this.studioStarting) await this.studioStarting.catch(() => {});
    if (this.studioServer) {
      await this.studioServer.stop();
      this.studioServer = null;
    }
    await this.initPromise.catch(() => {});
    openDatabases.delete(this);
    if (this.initFailed) {
      await this.releaseFailedOpen();
      return;
    }
    await this.storage.idle();
    if (this.aiPromise) await (await this.aiPromise.catch(() => null))?.stop();
    await this.sweeper.stop();
    // A transaction left open with BEGIN is rolled back, like any database connection closing
    if (this.txm.inExplicitTransaction) await this.txm.rollback();
    // Watchers stop; this connection's registrations for other processes' changes are removed
    await this.feed.stop();
    this.closed = true;
    await this.txm.exclusive(async () => {
      await this.bpm.checkpoint();
      await this.vfs.close();
      // Everything is in the database file now; the empty log is removed
      this.log.close(true);
    });
    this.txm.dispose();
    // Keys do not outlive the connection
    if (this.encryption) wipe(this.encryption.dataKey);
    this.encryption = null;
    this.fieldKeysPromise?.then(keys => keys.destroy()).catch(() => {});
    this.fieldKeysPromise = null;
  }
}

/**
 * Open a database with the simple API. Returns at once; the first call waits until the
 * database is open and matches the schema (a bad schema or a wrong key is reported by that
 * call, and by db.ready).
 *
 * ```ts
 * const db = antopus('./shop.arifdb', {
 *   User: { email: 'string unique', name: 'string?', posts: 'Post[]' },
 *   Post: { title: 'string search', views: 'int = 0', author: 'User' },
 * });
 * const ada = await db.user.add({ email: 'ada@x.io', posts: [{ title: 'Hello' }] });
 * const posts = await db.post.where({ author: { email: 'ada@x.io' } }).with('author').sort('-views');
 * ```
 *
 * @param path the database file (default: default.arifdb in the data folder), or ':memory:'
 * @param schema models: fields as schema strings ('string unique', 'User', 'Post[]' ...) or t.* fields
 * @param options the same options as new Antopus() (encryption, synchronous ...), without path
 */
export function antopus<const S extends SimpleSchema = {}>(path?: string, schema?: S & CheckSchema<S>, options: SimpleOptions = {}): SimpleDb<S> {
  if (path !== undefined && typeof path !== 'string') throw new TypeError('antopus(path, schema, options): path must be a string (or left out for the default file)');
  const { mcp, ...rest } = options;
  if (mcp !== undefined && mcp !== true && mcp !== false && mcp !== 'write') throw new TypeError(`antopus(): the mcp option is true, false or 'write', got ${JSON.stringify(mcp)}`);
  const db = new Antopus({ ...rest, ...(path !== undefined ? { path } : {}) });
  if (mcp) registerMcp(db, mcp === 'write');
  return createSimpleDb(db, db.ormHost(), schema) as SimpleDb<S>;
}

/** Options of antopus(): those of new Antopus() without path, plus mcp */
export interface SimpleOptions extends Omit<AntopusOptions, 'path'> {
  /**
   * Register this database as an MCP server with Claude Code, Cursor and VS Code: their config
   * files (.mcp.json, .cursor/mcp.json, .vscode/mcp.json) in the project root (the nearest
   * folder with a package.json) get an "antopus" entry; other servers there are kept. Does
   * nothing when NODE_ENV=production. 'write' lets the tools change data. No key is ever
   * written to those files.
   */
  mcp?: boolean | 'write';
}

/** Write the MCP config files in the background; a failure is a warning, never an error of the database */
function registerMcp(db: Antopus, write: boolean): void {
  if (process.env.NODE_ENV === 'production' || db.path === ':memory:') return;
  import('./ai/mcp-config.js')
    .then(m => m.installMcpConfig({ dbPath: db.path, write }))
    .then(results => {
      for (const r of results) if (r.status === 'skipped' && r.file) process.emitWarning(`Antopus MCP: ${r.file} was not changed: ${r.reason}`, { type: 'AntopusWarning', code: 'ANTOPUS_MCP_CONFIG' });
    })
    .catch(err => process.emitWarning(`Antopus MCP: could not write the MCP config files: ${(err as Error).message}`, { type: 'AntopusWarning', code: 'ANTOPUS_MCP_CONFIG' }));
}

/**
 * A statement prepared with db.prepare(sql): parsed once, run as often as needed.
 */
export class PreparedStatement<T = Record<string, any>> {
  /** @internal Made by Antopus.prepare */
  constructor(
    /** The SQL text */
    public readonly sql: string,
    private execute: (params: any[], securityContext?: any) => Promise<QueryResult<T>>
  ) {}

  /** Run the statement and return every row */
  async all(params: any[] = [], securityContext?: any): Promise<T[]> {
    return (await this.execute(params, securityContext)).rows;
  }

  /** Run the statement and return the first row, or undefined when there is none */
  async get(params: any[] = [], securityContext?: any): Promise<T | undefined> {
    return (await this.execute(params, securityContext)).rows[0];
  }

  /** Run the statement and return the full result: rows (also of RETURNING), rowCount, insertId */
  run(params: any[] = [], securityContext?: any): Promise<QueryResult<T>> {
    return this.execute(params, securityContext);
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

  /** A prepared statement that runs with this context (see Antopus.prepare) */
  prepare<T = Record<string, any>>(sql: string): PreparedStatement<T> {
    return this.db.prepare<T>(sql, this.context);
  }

  /** Blob storage with storage policies checked against this context */
  get storage(): BlobStorage {
    return this.db.storage.as(this.context);
  }

  /** The property graph with graph policies checked against this context */
  get graph(): Graph {
    return this.db.graph.as(this.context);
  }

  /** db.ask() with every tool running under this context */
  ask(question: string, opts: AskOptions = {}): Promise<AskResult> {
    return this.db.askWith(question, opts, this.context, null);
  }

  /** Watch a table; only rows this context may SELECT are delivered (see Antopus.watch) */
  watch<R extends Record<string, any> = Record<string, any>>(table: string, callback: (event: ChangeEvent<R>) => void | Promise<void>, opts: WatchOptions = {}): () => void {
    return this.db.watch<R>(table, callback, { ...opts, context: this.context });
  }

  /** The key-value store: the same as db.kv (row-level security does not apply to it) */
  get kv(): KeyValue {
    return this.db.kv;
  }
}

export * from './storage/constants.js';
export * from './storage/record.js';
export * from './btree/btree.js';
export * from './rls/rls.js';
export * from './collection/collection.js';
export { KeyValue, KV_TABLE, KV_TTL_TABLE, MAX_KV_KEY_BYTES, MAX_KV_NAMESPACE, MAX_KV_VALUE_BYTES } from './kv/kv.js';
export type { KvValue, KvSetOptions } from './kv/kv.js';
export { CHANGES_TABLE, WATCHERS_TABLE } from './watch/feed.js';
export type { ChangeEvent, WatchOptions } from './watch/feed.js';
export type { CheckResult, CheckProblem, CheckProblemKind } from './maintenance/check.js';
export type { RestoreOptions } from './maintenance/backup.js';
export * from './parser/sql.js';
export * from './blob/storage.js';
export * from './blob/http.js';
export * from './paths.js';
export * from './identity.js';
export { VERSION } from './version.js';
export { FormatError } from './storage/header.js';
export { EncryptionError } from './crypto/errors.js';
export { inspectFile } from './crypto/preamble.js';
export type { FileInfo } from './crypto/preamble.js';
export type { EncryptionErrorCode } from './crypto/errors.js';
export type { KeyInput } from './crypto/keys.js';
export { FieldKeys, encryptValue, decryptValue, blindIndex, hashPassword, verifyPassword, isEncryptedValue, isPasswordHash } from './crypto/fields.js';
export type { FieldContext } from './crypto/fields.js';
export * from './search/engine.js';
export * from './search/analyzer.js';
export * from './search/http.js';
export type { SyncMode } from './wal/wal.js';
export type { PlanRow, SqlLimits } from './engine/query.js';
export type { ViewDef } from './engine/catalog.js';
export { t, Field, Relation } from './orm/schema.js';
export type * from './orm/schema.js';
export { OrmError, ModelClient } from './orm/client.js';
export type { OrmClient, OrmErrorCode } from './orm/client.js';
export { sqlTemplate } from './orm/simple.js';
export type { SimpleDb, SimpleDbBase, SimpleModel, Query, FindOptions, UpsertInput } from './orm/simple.js';
export type {
  Json, FieldSpec, ModelSpec, SimpleSchema, SimpleRow, AddInput, SetInput, Filter, FilterOps, FieldFilter, WithPath, WithResult, Selected,
  SortKey, SelectKey, IdOrUnique, LinkInput, ListInput, LinkRef, UniqueRef, NumberOp, HistoryEntry, PkOf, CheckSchema, TypeWord,
} from './orm/simple-types.js';
export { RESERVED_MODEL_NAMES } from './orm/simple-schema.js';
export { Graph } from './graph/graph.js';
export type {
  GraphRecord, GraphValue, GraphEdge, GraphFilter, GraphPath, GraphExport, GraphPolicy, FindQuery as GraphFindQuery, AggregateSpec,
  NeighboursOptions, Neighbour, PathOptions, PushOptions, ImportOptions, OrderTerm, PropType, Direction,
} from './graph/graph.js';
export { GraphError } from './graph/values.js';
export type { GraphErrorCode, GraphScalar } from './graph/values.js';
export { GRAPH_TABLE_PREFIX } from './graph/store.js';
export { embedders } from './ai/embedders.js';
export { chatModels } from './ai/chat.js';
export { AiError } from './ai/errors.js';
export type { Embedder, EmbedderInput, EmbedKind } from './ai/embedders.js';
export type { ChatModel, ChatMessage, ChatReply, ChatRequest, ToolCall, ToolSpec } from './ai/chat.js';
export type { AiErrorCode } from './ai/errors.js';
export type { HttpOptions } from './ai/http.js';
export type { AiOptions, AiStatus, IndexStatus, GraphSearchQuery } from './ai/engine.js';
export type { AskOptions, AskResult, AskStep } from './ai/ask.js';
export type { ToolOptions, ToolResult, ToolSet } from './ai/tools.js';
export { parseGeoPoint, haversine, geohashEncode, geohashDecode } from './search/geo.js';
export type { GeoPoint } from './search/geo.js';
