// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The background sweep that deletes expired rows: models with $ttl, collections opened with
 * { ttl }, and key-value entries with a ttl. Reads hide expired rows at once; this only frees
 * the space.
 *
 * Built not to get in anyone's way:
 * - the timer is unref'ed (it never keeps a process alive) and runs every `intervalMs`;
 * - each target is first asked, with a plain read, whether anything is due; only then is the
 *   write lock taken;
 * - rows are deleted in small batches, one short transaction each, with a pause for the event
 *   loop between them, so other writers (here and in other processes) get their turn;
 * - the rows to delete are looked up inside the transaction, under the write lock, so two
 *   processes sweeping the same file never fight over a row: the second finds nothing left;
 * - a sweep that finds the database locked by another process gives up quietly until the next
 *   round.
 */

export interface SweepTarget {
  /** Shown in warnings */
  name: string;
  /** Whether expired rows may be waiting (runs as a read, without the lock) */
  due(now: number): Promise<boolean>;
  /** Delete up to `batch` expired rows; runs inside a transaction. Returns how many were deleted. */
  sweep(batch: number, now: number): Promise<number>;
}

export interface SweeperHost {
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** A read that waits for the database to open and sees one committed state */
  read<T>(fn: () => Promise<T>): Promise<T>;
  isClosed(): boolean;
}

/** Rows deleted per transaction */
export const SWEEP_BATCH = 100;
/** Default time between sweeps */
export const DEFAULT_SWEEP_INTERVAL = 60_000;

const pause = () => new Promise<void>(resolve => setImmediate(resolve));

export class Sweeper {
  private targets = new Set<SweepTarget>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private stopped = false;
  private warned = new Set<string>();

  /** @param intervalMs 0 turns the background sweep off (sweepExpired() still works) */
  constructor(private host: SweeperHost, private intervalMs = DEFAULT_SWEEP_INTERVAL, private batch = SWEEP_BATCH) {}

  /** Sweep a target from now on; returns the function that stops it */
  add(target: SweepTarget): () => void {
    this.targets.add(target);
    this.schedule();
    return () => {
      this.targets.delete(target);
      if (this.targets.size === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  private schedule(): void {
    if (this.timer || this.stopped || this.intervalMs <= 0 || this.targets.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(true).finally(() => this.schedule());
    }, this.intervalMs);
    this.timer.unref();
  }

  /** Delete every expired row now (in batches); returns how many were deleted */
  run(background = false): Promise<number> {
    if (this.running) return this.running;
    const run = this.sweepAll(background).finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  private async sweepAll(background: boolean): Promise<number> {
    let total = 0;
    for (const target of [...this.targets]) {
      try {
        for (;;) {
          if (this.stopped || this.host.isClosed()) return total;
          const now = Date.now();
          if (!(await this.host.read(() => target.due(now)))) break;
          const n = await this.host.transaction(() => target.sweep(this.batch, now));
          total += n;
          if (n < this.batch) break;
          // Let other work (and other writers) in between batches
          await pause();
        }
      } catch (err) {
        if (!background) throw err;
        const message = err instanceof Error ? err.message : String(err);
        // Another process holds the lock, or the database is closing: next round
        if (/is locked by another process|database is closed/i.test(message) || this.host.isClosed()) continue;
        if (!this.warned.has(target.name)) {
          this.warned.add(target.name);
          process.emitWarning(`Antopus: the sweep of expired rows in ${target.name} failed: ${message}`, { type: 'AntopusWarning', code: 'ANTOPUS_TTL_SWEEP' });
        }
      }
    }
    return total;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => {});
  }
}

/** An expiry value as ms since 1970: a number of ms, a Date, or date text; null when there is none */
export function expiryMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}
