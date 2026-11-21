// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Live queries: row changes delivered to watchers after they are committed.
 *
 * In this process: the executor reports every row change of a watched table (ChangeTap); the
 * changes of a transaction are kept with it and handed to the watchers after the commit is on
 * disk and the write lock is free. A rolled-back transaction drops them, so a watcher never
 * sees work that did not happen.
 *
 * Other processes: a process that watches a table says so in the table _antopus_watchers (one
 * row per connection and table, with its pid). A writer that sees such a row for a table it
 * changes, from another connection that is still alive, also appends its changes to
 * _antopus_changes in the same transaction (so they are committed, or rolled back, with the
 * rows). Watchers poll: every pollMs (default 250, timers unref'ed) they pick up what other
 * processes committed (the database's refresh path) and read the change records after the last
 * one they saw. Records are kept for a few minutes, then trimmed by the writers.
 *
 * Nothing is written for tables nobody else watches: in a single process, live queries cost
 * no I/O at all.
 */
import * as crypto from 'node:crypto';
import type { Catalog, TableSchema } from '../engine/catalog.js';
import type { ChangeTap, QueryExecutor } from '../engine/executor.js';
import type { RLSEngine } from '../rls/rls.js';
import type { Transaction, TransactionManager } from '../storage/transactions.js';
import { RecordCodec, type Value } from '../storage/record.js';

export const CHANGES_TABLE = '_antopus_changes';
export const WATCHERS_TABLE = '_antopus_watchers';

/** What a watcher gets: the kind of change, the row as it is now (as it was, for remove), and the row before a set */
export interface ChangeEvent<R = Record<string, any>> {
  type: 'add' | 'set' | 'remove';
  row: R;
  /** The row before the change (set only) */
  old?: R;
  /** The table the row belongs to */
  table: string;
}

export interface WatchOptions {
  /**
   * How often changes made by other processes are looked for, in ms (default 250). The
   * shortest interval of the watchers of a database is used. Changes made in this process
   * arrive right after their commit, whatever this is.
   */
  pollMs?: number;
  /**
   * Called when a callback throws (or its promise rejects), or when changes could not be read.
   * Without it, such errors become a process warning (process.emitWarning); they never reach
   * the writer.
   */
  onError?: (err: unknown) => void;
}

/** One committed row change, as the executor saw it */
export interface RowChange {
  table: string;
  old: Record<string, any> | null;
  new: Record<string, any> | null;
}

export type ChangeHandler = (change: RowChange) => void | Promise<void>;

/** What the feed needs from the database */
export interface FeedHost {
  txm: TransactionManager;
  executor: QueryExecutor;
  catalog: Catalog;
  rls: RLSEngine;
  /** Other processes can open the file (false for ':memory:') */
  shared: boolean;
  /** Pick up what other processes committed */
  refresh(): Promise<void>;
  /** Run a read that sees one committed state */
  read<T>(fn: () => Promise<T>): Promise<T>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  isClosed(): boolean;
}

/** Longest table name a watcher may give (it is part of a key in _antopus_watchers) */
const MAX_TABLE_NAME = 256;
/** Shortest and longest poll interval accepted */
const MIN_POLL_MS = 10;
const MAX_POLL_MS = 60_000;
const DEFAULT_POLL_MS = 250;
/** Change records older than this are trimmed (a watcher that stalls longer misses changes, and is told) */
const RETAIN_MS = 5 * 60_000;
/** At most this many records are kept, whatever their age */
const MAX_RECORDS = 100_000;
/** At most this many old records are trimmed by one commit, so trimming never makes a commit slow */
const TRIM_PER_COMMIT = 500;
/** At most this many change records are read per poll */
const READ_PER_POLL = 5_000;

/** Connections of this process that are open (a registration of a closed one is ignored) */
const liveOrigins = new Set<string>();

function isAlive(origin: string, pid: number): boolean {
  if (pid === process.pid) return liveOrigins.has(origin);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function reportError(err: unknown, onError?: (err: unknown) => void): void {
  if (onError) {
    try {
      onError(err);
      return;
    } catch (inner) {
      err = inner;
    }
  }
  process.emitWarning(`Antopus watch: ${err instanceof Error ? err.message : String(err)}`, { type: 'AntopusWarning', code: 'ANTOPUS_WATCH' });
}

interface Subscriber {
  table: string;
  handler: ChangeHandler;
  pollMs: number;
  onError?: (err: unknown) => void;
  /** Deliveries run one after the other, in commit order */
  queue: Promise<void>;
  stopped: boolean;
}

const COLUMNS = {
  changes: [
    { name: 'seq', type: 'INTEGER', isPrimaryKey: true },
    { name: 'origin', type: 'TEXT' },
    { name: 'tbl', type: 'TEXT' },
    { name: 'cols', type: 'JSON' },
    { name: 'old', type: 'BLOB' },
    { name: 'new', type: 'BLOB' },
    { name: 'at', type: 'INTEGER' },
  ],
  watchers: [
    { name: 'k', type: 'TEXT', isPrimaryKey: true },
    { name: 'origin', type: 'TEXT' },
    { name: 'tbl', type: 'TEXT' },
    { name: 'pid', type: 'INTEGER' },
    { name: 'at', type: 'INTEGER' },
  ],
};

export class ChangeFeed implements ChangeTap {
  /** This connection, in the watcher registry and on its change records */
  readonly origin = crypto.randomBytes(8).toString('hex');
  private subs = new Map<string, Set<Subscriber>>();
  /** Changes of each running transaction, delivered after its commit */
  private pending = new WeakMap<Transaction, RowChange[]>();
  /** Tables other live connections watch (null: read the registry again) */
  private remote: Set<string> | null = null;
  /** Tables this connection has registered (or is registering) for other processes' changes */
  private registered = new Map<string, Promise<void>>();
  /** Last change record seen */
  private lastSeq = 0;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private stopped = false;
  private readonly flushHook: () => Promise<void>;

  constructor(private host: FeedHost) {
    liveOrigins.add(this.origin);
    this.flushHook = () => this.writeRemote();
  }

  // ---------- Subscribing ----------

  /**
   * Call handler with every committed change of a table, in commit order; returns the function
   * that stops it. The handler runs outside any transaction and lock; what it throws goes to
   * onError (or a process warning).
   */
  subscribe(table: string, handler: ChangeHandler, opts: WatchOptions = {}): () => void {
    if (this.stopped) throw new Error('The database is closed');
    if (typeof table !== 'string' || table === '') throw new TypeError('watch: the table name must be a non-empty string');
    if (table.length > MAX_TABLE_NAME) throw new RangeError(`watch: the table name is longer than ${MAX_TABLE_NAME} characters`);
    if (typeof handler !== 'function') throw new TypeError('watch: the callback must be a function');
    const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    if (typeof pollMs !== 'number' || !Number.isFinite(pollMs) || pollMs < MIN_POLL_MS || pollMs > MAX_POLL_MS) {
      throw new RangeError(`watch: pollMs must be a number of ms from ${MIN_POLL_MS} to ${MAX_POLL_MS}, got ${String(pollMs)}`);
    }
    if (opts.onError !== undefined && typeof opts.onError !== 'function') throw new TypeError('watch: onError must be a function');
    const sub: Subscriber = { table, handler, pollMs, onError: opts.onError, queue: Promise.resolve(), stopped: false };
    let set = this.subs.get(table);
    if (!set) this.subs.set(table, (set = new Set()));
    set.add(sub);
    if (this.host.shared) {
      this.register(table);
      this.schedule();
    }
    return () => {
      if (sub.stopped) return;
      sub.stopped = true;
      const current = this.subs.get(table);
      current?.delete(sub);
      if (current && current.size === 0) {
        this.subs.delete(table);
        if (this.host.shared) this.unregister(table);
      }
      // The last watcher gone: no timer is left running
      if (this.subs.size === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  /** How many watchers are active (all tables) */
  get watcherCount(): number {
    let n = 0;
    for (const set of this.subs.values()) n += set.size;
    return n;
  }

  /** Whether a poll timer is running (for tests: it must stop with the last watcher) */
  get timerActive(): boolean {
    return this.timer !== null;
  }

  // ---------- ChangeTap (called by the executor inside transactions) ----------

  wants(table: string): boolean | Promise<boolean> {
    if (this.subs.has(table)) return true;
    if (!this.host.shared || table.startsWith('_antopus_changes') || table === WATCHERS_TABLE) return false;
    if (this.remote) return this.remote.has(table);
    return this.loadRemote().then(remote => remote.has(table));
  }

  record(table: string, oldRow: Record<string, any> | null, newRow: Record<string, any> | null): void {
    const tx = this.host.txm.current();
    const change: RowChange = { table, old: oldRow, new: newRow };
    if (!tx) {
      // (Every write runs in a transaction; this is only a safety net)
      this.deliver([change]);
      return;
    }
    let list = this.pending.get(tx);
    if (!list) {
      list = [];
      this.pending.set(tx, list);
      const changes = list;
      tx.afterCommit.push(() => this.deliver(changes));
    }
    list.push(change);
    // Other connections may watch this table: checked (and written) once, just before the commit
    if (this.host.shared) tx.beforeCommit.set(this, this.flushHook);
  }

  /** Another process changed the file, or a transaction rolled back: the registry is read again on next use */
  reset(): void {
    this.remote = null;
  }

  // ---------- Delivery ----------

  /** Hand committed changes to this process's watchers, outside the writer's call (setImmediate) */
  private deliver(changes: RowChange[]): void {
    if (changes.length === 0 || this.subs.size === 0) return;
    setImmediate(() => {
      for (const change of changes) this.dispatch(change);
    });
  }

  private dispatch(change: RowChange): void {
    const set = this.subs.get(change.table);
    if (!set) return;
    for (const sub of set) {
      sub.queue = sub.queue.then(async () => {
        if (sub.stopped) return;
        try {
          await sub.handler(change);
        } catch (err) {
          reportError(err, sub.onError);
        }
      });
    }
  }

  // ---------- Other processes ----------

  private watchersTable(): TableSchema | undefined {
    return this.host.catalog.getTable(WATCHERS_TABLE);
  }

  /** Tables watched by other live connections (read inside the writer's transaction) */
  private async loadRemote(): Promise<Set<string>> {
    const out = new Set<string>();
    const t = this.watchersTable();
    if (t) {
      for await (const entry of t.btree.scan()) {
        const [, origin, tbl, pid] = RecordCodec.decode(entry.value) as [string, string, string, number];
        if (origin !== this.origin && isAlive(origin, pid)) out.add(tbl);
      }
    }
    this.remote = out;
    return out;
  }

  private register(table: string): void {
    if (this.registered.has(table)) return;
    // Not part of a transaction the caller may be in: a rollback there must not undo this
    const done = this.host.txm
      .detached(() => this.host.transaction(async () => {
        const t = this.watchersTable() ?? (await this.host.catalog.createTable(WATCHERS_TABLE, COLUMNS.watchers.map(c => ({ ...c }))));
        const k = `${this.origin}\u0000${table}`;
        await t.btree.insert(k, RecordCodec.encode([k, this.origin, table, process.pid, Date.now()]), true);
        // Changes committed from now on are new to this watcher
        if (this.lastSeq === 0) this.lastSeq = await this.newestSeq();
      }))
      .catch(err => {
        this.registered.delete(table);
        if (!this.stopped) reportError(new Error(`could not register to receive other processes' changes of "${table}": ${err instanceof Error ? err.message : String(err)}`), this.firstOnError(table));
      });
    this.registered.set(table, done);
  }

  private unregister(table: string): void {
    const registering = this.registered.get(table);
    if (!registering) return;
    this.registered.delete(table);
    registering
      .then(() => {
        // Watched again meanwhile: keep the registration
        if (this.subs.has(table) || this.host.isClosed()) return;
        return this.host.txm.detached(() =>
          this.host.transaction(async () => {
            await this.watchersTable()?.btree.delete(`${this.origin}\u0000${table}`);
          })
        );
      })
      .catch(() => {
        // A registration left behind is ignored once this connection is closed
      });
  }

  private firstOnError(table: string): ((err: unknown) => void) | undefined {
    for (const sub of this.subs.get(table) ?? []) if (sub.onError) return sub.onError;
    return undefined;
  }

  private async newestSeq(): Promise<number> {
    const t = this.host.catalog.getTable(CHANGES_TABLE);
    if (!t) return 0;
    for await (const entry of t.btree.scanReverse()) return Number(entry.key);
    return 0;
  }

  /** Before the commit: append this transaction's changes of tables other connections watch */
  private async writeRemote(): Promise<void> {
    const tx = this.host.txm.current();
    const list = tx ? this.pending.get(tx) : undefined;
    const remote = this.remote ?? (await this.loadRemote());
    if (!list) return;
    const wanted = list.filter(c => remote.has(c.table));
    if (wanted.length === 0) return;
    const t = this.host.catalog.getTable(CHANGES_TABLE) ?? (await this.host.catalog.createTable(CHANGES_TABLE, COLUMNS.changes.map(c => ({ ...c }))));
    let seq = await this.newestSeq();
    const now = Date.now();
    for (const c of wanted) {
      const cols = Object.keys(c.new ?? c.old ?? {});
      const encode = (row: Record<string, any> | null) => (row ? RecordCodec.encode(cols.map(k => row[k] as Value)) : null);
      seq++;
      await t.btree.insert(seq, RecordCodec.encode([seq, this.origin, c.table, cols as any, encode(c.old), encode(c.new), now]), true);
    }
    // Trim records nobody can still need: old ones, and the oldest beyond the cap (never the newest)
    const excess = Math.max(0, (await t.btree.count()) - MAX_RECORDS);
    const stale: number[] = [];
    for await (const entry of t.btree.scan()) {
      const key = Number(entry.key);
      if (key >= seq || stale.length >= TRIM_PER_COMMIT) break;
      const at = (RecordCodec.decode(entry.value) as Value[])[6] as number;
      if (stale.length >= excess && at > now - RETAIN_MS) break;
      stale.push(key);
    }
    for (const key of stale) await t.btree.delete(key);
  }

  private schedule(): void {
    if (this.timer || this.stopped || this.subs.size === 0) return;
    let ms = MAX_POLL_MS;
    for (const set of this.subs.values()) for (const sub of set) ms = Math.min(ms, sub.pollMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll().finally(() => this.schedule());
    }, ms);
    this.timer.unref();
  }

  /** Read change records other connections committed since the last poll, and deliver them */
  private async poll(): Promise<void> {
    if (this.polling || this.stopped || this.host.isClosed()) return;
    this.polling = true;
    try {
      // Registrations still being written: their starting point is not known yet
      await Promise.all(this.registered.values());
      await this.host.refresh();
      const after = this.lastSeq;
      const read = await this.host.read(async () => {
        const t = this.host.catalog.getTable(CHANGES_TABLE);
        const out: { seq: number; origin: string; table: string; cols: string[]; old: Uint8Array | null; new: Uint8Array | null }[] = [];
        if (!t) return out;
        for await (const entry of t.btree.scan(after + 1)) {
          const [seq, origin, table, cols, oldBytes, newBytes] = RecordCodec.decode(entry.value) as [number, string, string, string[], Uint8Array | null, Uint8Array | null];
          out.push({ seq, origin, table, cols, old: oldBytes, new: newBytes });
          if (out.length >= READ_PER_POLL) break;
        }
        return out;
      });
      if (read.length === 0) return;
      if (after > 0 && read[0].seq > after + 1) {
        const missed = read[0].seq - after - 1;
        for (const table of new Set(read.map(r => r.table))) {
          reportError(new Error(`${missed} change(s) made by other processes were trimmed before this watcher read them (it was stalled for minutes); watched rows may have changed without an event`), this.firstOnError(table));
        }
      }
      this.lastSeq = read[read.length - 1].seq;
      for (const r of read) {
        if (r.origin === this.origin || !this.subs.has(r.table)) continue;
        const decode = (bytes: Uint8Array | null) => {
          if (!bytes) return null;
          const values = RecordCodec.decode(bytes) as Value[];
          return Object.fromEntries(r.cols.map((c, i) => [c, values[i] ?? null]));
        };
        this.dispatch({ table: r.table, old: decode(r.old), new: decode(r.new) });
      }
      // More waiting: read on soon
      if (read.length >= READ_PER_POLL) setImmediate(() => void this.poll());
    } catch (err) {
      if (!this.stopped && !this.host.isClosed()) {
        const tables = [...this.subs.keys()];
        reportError(new Error(`could not read changes made by other processes: ${err instanceof Error ? err.message : String(err)}`), tables.length ? this.firstOnError(tables[0]) : undefined);
      }
    } finally {
      this.polling = false;
    }
  }

  /**
   * The database is closing: stop polling and remove this connection's registrations (inside
   * the closing database's last transaction work; a crash leaves them, and they are ignored
   * because the process is gone).
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const tables = [...this.registered.keys()];
    await Promise.all([...this.registered.values()]).catch(() => {});
    this.registered.clear();
    this.subs.clear();
    if (tables.length && this.watchersTable()) {
      await this.host
        .transaction(async () => {
          for (const table of tables) await this.watchersTable()?.btree.delete(`${this.origin}\u0000${table}`);
        })
        .catch(() => {});
    }
    liveOrigins.delete(this.origin);
  }
}

/**
 * How a watcher that sees only some rows (a filter, row-level security) turns a row change into
 * an event: a row that comes into view is an add, one that leaves it a remove, one that stays
 * in view a set. Rows it cannot see are never shown, not even as `old`.
 */
export function viewEvent<R>(change: RowChange, visible: (row: Record<string, any>) => boolean): { type: 'add' | 'set' | 'remove'; row: Record<string, any>; old?: Record<string, any> } | null {
  const before = change.old !== null && visible(change.old);
  const after = change.new !== null && visible(change.new);
  if (before && after) return { type: 'set', row: change.new!, old: change.old! };
  if (after) return { type: 'add', row: change.new! };
  if (before) return { type: 'remove', row: change.old! };
  return null;
}
