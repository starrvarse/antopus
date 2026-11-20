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
    try {
      const result = await this.als.run(tx, async () => {
        const value = await fn();
        await this.prepareCommit(tx);
        return value;
      });
      await this.bpm.commitPages();
      await this.maybeCheckpoint();
      return result;
    } catch (err) {
      await this.rollbackTx();
      throw err;
    } finally {
      tx.done = true;
      release();
    }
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
    try {
      await this.als.run(tx, () => this.prepareCommit(tx));
      await this.bpm.commitPages();
      await this.maybeCheckpoint();
    } catch (err) {
      await this.rollbackTx();
      throw err;
    } finally {
      this.endExplicit(tx);
    }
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
    if (this.bpm.needsCheckpoint) await this.bpm.checkpoint();
  }

  private newTx(explicit: boolean): Transaction {
    return { id: this.nextId++, done: false, failed: undefined, beforeCommit: new Map(), explicit };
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

function abortedError(cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`The transaction was aborted by an earlier error (${reason}); roll it back`);
}
