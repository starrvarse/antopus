// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { AsyncLocalStorage } from 'node:async_hooks';
import { BufferPoolManager } from './buffer_pool.js';

export interface Transaction {
  readonly id: number;
  /** Set once committed or rolled back; a finished transaction is never joined */
  done: boolean;
  /** A write inside the transaction failed part-way: it can only be rolled back */
  failed: unknown;
  /** Work to finish just before the commit (e.g. batched search index updates) */
  beforeCommit: Map<unknown, () => Promise<void>>;
  /**
   * Run once the transaction is committed and safely on disk, after the write lock was given up
   * (never for a transaction that rolls back). Errors thrown here are reported, never rethrown:
   * the commit has happened, whatever these do.
   */
  afterCommit: (() => void)[];
  explicit: boolean;
}

type Hook = () => Promise<void>;

/** Cross-process writer exclusion: entered after the in-process lock, left before releasing it */
export interface WriteGate {
  enter(): Promise<void>;
  leave(): void;
}

/**
 * Transactions: one writer at a time, all-or-nothing commits through the page log.
 *
 * - transact(fn) runs fn in a transaction. Calls made inside it (also deep inside library code)
 *   join the same transaction, so a SQL statement, its index updates, search index updates and
 *   file chunks are committed together or not at all.
 * - BEGIN / COMMIT / ROLLBACK open a transaction that every write joins until it ends.
 * - Readers never wait.
 */
export class TransactionManager {
  private als = new AsyncLocalStorage<Transaction>();
  private lockTail: Promise<void> = Promise.resolve();
  private explicitTx: Transaction | null = null;
  private explicitRelease: (() => void) | null = null;
  private nextId = 1;
  private beforeCommitHooks: Hook[] = [];
  private rollbackHooks: Hook[] = [];
  private gate: WriteGate | null = null;

  constructor(private bpm: BufferPoolManager) {}

  /** Make writers also take turns with other processes */
  setWriteGate(gate: WriteGate): void {
    this.gate = gate;
  }

  /**
   * The database is closed: stop tracking its transactions. Node keeps every AsyncLocalStorage
   * that was ever used in a process-wide list and copies its state into each new promise, so a
   * program that opens and closes many databases would get slower with each one.
   */
  dispose(): void {
    this.als.disable();
  }

  /** Take the in-process lock, then the cross-process gate */
  private async lockAll(): Promise<() => void> {
    const release = await this.lock();
    try {
      await this.gate?.enter();
    } catch (err) {
      release();
      throw err;
    }
    return () => {
      this.gate?.leave();
      release();
    };
  }

  /** Run on every commit before pages are written (e.g. saving table metadata) */
  onBeforeCommit(hook: Hook): void {
    this.beforeCommitHooks.push(hook);
  }

  /** Run after a rollback, to reload in-memory state from the restored pages */
  onRollback(hook: Hook): void {
    this.rollbackHooks.push(hook);
  }

  /**
   * Run fn as if outside the caller's transaction: a transaction it starts is a new one (taking
   * its turn after the caller's), not part of the caller's. For bookkeeping that must not be
   * rolled back with the caller's work. (A transaction opened with SQL BEGIN is joined by every
   * caller; that one cannot be left.)
   */
  detached<T>(fn: () => T): T {
    return this.als.exit(fn);
  }

  /** The transaction the caller is in, if any */
  current(): Transaction | null {
    if (this.explicitTx && !this.explicitTx.done) return this.explicitTx;
    const tx = this.als.getStore();
    return tx && !tx.done ? tx : null;
  }

  get inExplicitTransaction(): boolean {
    return this.explicitTx !== null;
  }

  /** Run fn in a transaction: joins the caller's transaction, or starts (and commits) a new one */
  async transact<T>(fn: () => Promise<T>): Promise<T> {
    const joined = this.current();
    if (joined) return this.join(joined, fn);

    const release = await this.lockAll();
    const tx = this.newTx(false);
    let result: T;
    let committed: { durable: Promise<void> | null };
    try {
      result = await this.als.run(tx, async () => {
        const value = await fn();
        await this.prepareCommit(tx);
        return value;
      });
      committed = await this.commitPages();
      await this.maybeCheckpoint();
    } catch (err) {
      await this.rollbackTx();
      throw err;
    } finally {
      tx.done = true;
      release();
    }
    // The next writer may start now; this one returns only once its commit is safely on disk
    if (committed.durable) await committed.durable;
    runAfterCommit(tx);
    return result;
  }

  /**
   * Write the transaction to the log. In 'full' sync mode the sync to disk is not waited for
   * here: the promise that is returned resolves once a sync covers this commit, and the caller
   * awaits it after giving up the write lock. Writers queued behind the lock then get their
   * commits into the log while that sync runs, and share the next one (group commit). A commit
   * is never reported as done before a sync that covers it has finished.
   */
  private async commitPages(): Promise<{ durable: Promise<void> | null }> {
    await this.bpm.commitPages(true);
    const durable = this.bpm.whenDurable();
    // If something else fails first, this error has nowhere to go; the failure is still reported through `durable` when awaited
    durable?.catch(() => {});
    // (Wrapped in an object: returning the promise itself would make the caller wait for it here, under the lock)
    return { durable };
  }

  /** Run fn while no transaction is running (e.g. a checkpoint) */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.current()) throw new Error('Not possible inside a transaction');
    const release = await this.lockAll();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** SQL BEGIN */
  async begin(): Promise<void> {
    if (this.current()) throw new Error('A transaction is already open');
    const release = await this.lockAll();
    this.explicitTx = this.newTx(true);
    this.explicitRelease = release;
  }

  /** SQL COMMIT */
  async commit(): Promise<void> {
    const tx = this.explicitTx;
    if (!tx) throw new Error('No transaction is open');
    let committed: { durable: Promise<void> | null };
    try {
      await this.als.run(tx, () => this.prepareCommit(tx));
      committed = await this.commitPages();
      await this.maybeCheckpoint();
    } catch (err) {
      await this.rollbackTx();
      throw err;
    } finally {
      this.endExplicit(tx);
    }
    if (committed.durable) await committed.durable;
    runAfterCommit(tx);
  }

  /** SQL ROLLBACK */
  async rollback(): Promise<void> {
    const tx = this.explicitTx;
    if (!tx) throw new Error('No transaction is open');
    try {
      await this.rollbackTx();
    } finally {
      this.endExplicit(tx);
    }
  }

  private endExplicit(tx: Transaction): void {
    tx.done = true;
    this.explicitTx = null;
    const release = this.explicitRelease;
    this.explicitRelease = null;
    release?.();
  }

  /**
   * Inside an existing transaction. If fn fails after it already changed something, the
   * transaction can no longer commit (its changes would be half done), like PostgreSQL.
   */
  private async join<T>(tx: Transaction, fn: () => Promise<T>): Promise<T> {
    if (tx.failed) throw abortedError(tx.failed);
    const before = this.bpm.writeSeq;
    try {
      return await fn();
    } catch (err) {
      if (this.bpm.writeSeq !== before && !tx.failed) tx.failed = err;
      throw err;
    }
  }

  private async prepareCommit(tx: Transaction): Promise<void> {
    if (tx.failed) throw abortedError(tx.failed);
    // Hooks may add more hooks (or more work); run until none are left
    while (tx.beforeCommit.size > 0) {
      const hooks = [...tx.beforeCommit.values()];
      tx.beforeCommit.clear();
      for (const hook of hooks) await hook();
    }
    for (const hook of this.beforeCommitHooks) await hook();
  }

  private async rollbackTx(): Promise<void> {
    const grown = await this.bpm.rollbackPages();
    for (const hook of this.rollbackHooks) {
      try {
        await hook();
      } catch (err) {
        console.error('Antopus: could not reload state after a rollback:', err);
      }
    }
    if (grown.length === 0) return;
    // Pages the file grew by during the rolled-back transaction are unused: put them on the free list
    try {
      for (const id of grown) await this.bpm.freePage(id);
      await this.bpm.commitPages();
    } catch {
      await this.bpm.rollbackPages().catch(() => {});
    }
  }

  private async maybeCheckpoint(): Promise<void> {
    if (this.checkpointHolds === 0 && this.bpm.needsCheckpoint) await this.bpm.checkpoint();
  }

  private checkpointHolds = 0;

  /**
   * Keep commits from starting automatic checkpoints until the returned function is called
   * (a backup copies the database file meanwhile; the log just grows). Explicit checkpoints
   * still run.
   */
  holdCheckpoints(): () => void {
    this.checkpointHolds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.checkpointHolds--;
    };
  }

  private newTx(explicit: boolean): Transaction {
    return { id: this.nextId++, done: false, failed: undefined, beforeCommit: new Map(), afterCommit: [], explicit };
  }

  /** Single-writer lock (FIFO) */
  private lock(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const prev = this.lockTail;
    this.lockTail = prev.then(() => held);
    return prev.then(() => release);
  }
}

/** The after-commit work of a transaction (see Transaction.afterCommit) */
function runAfterCommit(tx: Transaction): void {
  const hooks = tx.afterCommit;
  tx.afterCommit = [];
  for (const hook of hooks) {
    try {
      hook();
    } catch (err) {
      process.emitWarning(`Antopus: work after a commit failed: ${err instanceof Error ? err.message : String(err)}`, { type: 'AntopusWarning', code: 'ANTOPUS_AFTER_COMMIT' });
    }
  }
}

function abortedError(cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`The transaction was aborted by an earlier error (${reason}); roll it back`);
}
