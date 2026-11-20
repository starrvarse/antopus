import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { PAGE_SIZE } from '../storage/constants.js';
import { VFS } from '../storage/vfs.js';
import { WAL_CHECKSUM_SEED } from '../identity.js';

/**
 * How hard commits push data to the disk:
 * - 'normal' (default): a commit is written to the log before it returns, which survives the
 *   app crashing or being killed; the log is synced to the disk at checkpoints.
 * - 'full': the log is also synced on every commit, which survives power loss (slower).
 * - 'off': never sync; fastest, for data that can be rebuilt.
 */
export type SyncMode = 'off' | 'normal' | 'full';

/**
 * Where committed page images live until they are copied into the database file, and where a
 * transaction parks changed pages when memory runs low. Nothing reaches the database file before
 * its transaction has committed, so a crash or rollback never leaves half a change behind.
 */
export interface PageLog {
  /** This transaction's parked copy of a page, if any */
  spilled(pageId: number): Uint8Array | null;
  /** The last committed image of a page not yet copied into the database file, if any */
  committed(pageId: number): Uint8Array | null;
  /** Park a changed page of the running transaction */
  spill(pageId: number, data: Uint8Array): void;
  /** Make the running transaction's changes durable: parked pages plus these */
  commit(pages: { id: number; buffer: Uint8Array }[]): Promise<void>;
  /** Forget the running transaction's parked pages */
  discard(): void;
  /** True when it is time to copy committed pages into the database file */
  readonly needsCheckpoint: boolean;
  /** Copy committed pages into the database file and empty the log */
  checkpoint(vfs: VFS, live: (pageId: number) => Uint8Array | null): Promise<void>;
  close(remove?: boolean): void;
}

/** Log for in-memory databases: commits go straight into the memory "file" */
export class MemoryLog implements PageLog {
  private parked = new Map<number, Uint8Array>();
  readonly needsCheckpoint = false;

  constructor(private vfs: VFS) {}

  spilled(pageId: number): Uint8Array | null {
    const data = this.parked.get(pageId);
    return data ? new Uint8Array(data) : null;
  }

  committed(): Uint8Array | null {
    return null;
  }

  spill(pageId: number, data: Uint8Array): void {
    this.parked.set(pageId, new Uint8Array(data));
  }

  async commit(pages: { id: number; buffer: Uint8Array }[]): Promise<void> {
    for (const [id, data] of this.parked) await this.vfs.writePage(id, data);
    this.parked.clear();
    for (const page of pages) await this.vfs.writePage(page.id, page.buffer);
  }

  discard(): void {
    this.parked.clear();
  }

  async checkpoint(): Promise<void> {}

  close(): void {
    this.parked.clear();
  }
}

// File layout: 16-byte header ("ANTWAL02" + [checkpoint generation u32][commit counter u32]), then
// records. Every record starts with a 16-byte header: [type u8][3 reserved][txId u32][pageId u32][crc32 u32].
// Page records are followed by the page image. The CRC covers the first 12 header bytes and the image,
// so a torn write at the end of the log is detected and ignored. A transaction counts only once its
// COMMIT record is intact.
//
// Log format v2 (magic "ANTWAL02") starts every CRC from a seed derived from the Antopus signature,
// so records written by other software, or by format v1, never pass as valid. Format v1 (magic
// "LWAL0002", plain CRC32, otherwise the same layout) is still read, with its own rules, for one
// purpose: recovering a 0.2.x database before it is upgraded (storage/upgrade.ts). Nothing is ever
// appended to a v1 log.
//
// Several processes may open the same database. Writers take turns through a lock file
// ("<file>.lock"); every commit bumps the commit counter and every checkpoint bumps the generation
// (to an odd number while it runs, even when done). Other processes compare the two counters before
// each statement and read only what changed.
const MAGIC = 'ANTWAL02';
const MAGIC_V1 = 'LWAL0002';
/** CRC start value of format v1 (a plain CRC32) */
const SEED_V1 = 0;
const FILE_HEADER = 16;
const REC_HEADER = 16;
const REC_PAGE = 1;
const REC_COMMIT = 2;
const PAGE_RECORD = REC_HEADER + PAGE_SIZE;
/** Copy committed pages into the database file once the log holds about 16MB */
const CHECKPOINT_BYTES = 4096 * PAGE_RECORD;
/** Keep the write lock this long after a transaction, so back-to-back writes do not re-take it */
const LOCK_LINGER_MS = 10;
const LOCK_POLL_MS = 5;

function crc(seed: number, header: Buffer, data?: Uint8Array): number {
  const head = zlib.crc32(header.subarray(0, 12), seed);
  return data ? zlib.crc32(data, head) : head;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** What changed in the log since it was last read: page ids, or everything ('reset') */
export type LogChanges = Set<number> | 'reset' | null;

/** Thrown when a page read from the log is not what the index promised (another process checkpointed) */
export class StaleReadError extends Error {
  constructor() {
    super('The database changed while it was being read; retry');
  }
}

// Connections of this process, to tell a live lock or registration of ours from a leftover
const liveTokens = new Set<string>();
const heldLocks = new Set<string>();
let exitHookInstalled = false;

function isAlive(owner: string): boolean {
  const [pidText, token] = owner.split(':');
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return liveTokens.has(token);
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Write-ahead log stored next to the database file as "<file>.wal" */
export class FileWal implements PageLog {
  private fd: number;
  private walPath: string;
  private lockPath: string;
  private waitPath: string;
  private connsPath: string;
  private dbPath: string;
  private token = crypto.randomBytes(8).toString('hex');
  private size = FILE_HEADER;
  /** End of the records read so far */
  private scanned = FILE_HEADER;
  /** Offset of the newest committed image of each page */
  private index = new Map<number, number>();
  /** Pages of transactions whose COMMIT record has not been read yet */
  private pending = new Map<number, Map<number, number>>();
  /** Offsets of pages parked by the running transaction */
  private parked = new Map<number, number>();
  private txId = 0;
  private lastTxId = 0;
  private gen = 0;
  private commits = 0;
  private locked = false;
  private registered = false;
  private closed = false;
  /** CRC start value of the log file that is open: the v2 seed, or 0 while it is a v1 log */
  private seed = WAL_CHECKSUM_SEED;
  private lingerTimer: NodeJS.Timeout | null = null;
  /** After handing the lock to a waiting process, give it a moment before taking it back */
  private yieldUntil = 0;

  constructor(dbPath: string, private sync: SyncMode = 'normal', private busyTimeout = 5000) {
    this.dbPath = path.resolve(dbPath);
    const walPath = `${this.dbPath}.wal`;
    this.walPath = walPath;
    this.lockPath = `${this.dbPath}.lock`;
    this.waitPath = `${this.dbPath}.lock-wait`;
    this.connsPath = `${this.dbPath}.conns`;
    fs.mkdirSync(path.dirname(walPath), { recursive: true });
    liveTokens.add(this.token);
    this.fd = this.openLog();
    this.readHeader();
    this.parse();
  }

  private openLog(): number {
    let fd: number;
    try {
      fd = fs.openSync(this.walPath, 'r+');
    } catch {
      fd = fs.openSync(this.walPath, 'w+');
    }
    const header = Buffer.alloc(FILE_HEADER);
    let magic = '';
    // Read the magic a few times before deciding it is unknown: another process may be in the
    // middle of rewriting those 8 bytes (the v1 to v2 switch)
    for (let attempt = 0; attempt < 5; attempt++) {
      const size = fs.fstatSync(fd).size;
      magic = size >= FILE_HEADER && fs.readSync(fd, header, 0, FILE_HEADER, 0) >= FILE_HEADER ? header.toString('latin1', 0, 8) : '';
      if (magic === MAGIC || magic === MAGIC_V1) break;
    }
    if (magic === MAGIC_V1) {
      // The log of a 0.2.x database: read with the v1 rules, left exactly as it is until the
      // upgrade (under the write lock) has copied its commits into the database file
      this.seed = SEED_V1;
    } else {
      this.seed = WAL_CHECKSUM_SEED;
      if (magic !== MAGIC) {
        // New file, or the unused log of much older versions (which never held any data)
        fs.ftruncateSync(fd, 0);
        header.fill(0);
        header.write(MAGIC, 0, 'latin1');
        fs.writeSync(fd, header, 0, FILE_HEADER, 0);
      }
    }
    return fd;
  }

  /** Current [generation, commit counter] from the file header */
  private header(): [number, number] {
    const buf = Buffer.alloc(8);
    fs.readSync(this.fd, buf, 0, 8, 8);
    return [buf.readUInt32LE(0), buf.readUInt32LE(4)];
  }

  private readHeader(): void {
    [this.gen, this.commits] = this.header();
  }

  private writeHeader(): void {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(this.gen >>> 0, 0);
    buf.writeUInt32LE(this.commits >>> 0, 4);
    fs.writeSync(this.fd, buf, 0, 8, 8);
  }

  /**
   * Read records from where the last read stopped. Pages of a transaction count once its intact
   * COMMIT record is read; a record that is incomplete or fails its CRC ends the read (a write in
   * progress in another process, or a torn write from a crash). Returns the committed page ids.
   */
  private parse(): Set<number> {
    const changed = new Set<number>();
    const fileSize = fs.fstatSync(this.fd).size;
    const rec = Buffer.alloc(PAGE_RECORD);
    let offset = this.scanned;
    while (offset + REC_HEADER <= fileSize) {
      if (fs.readSync(this.fd, rec, 0, REC_HEADER, offset) < REC_HEADER) break;
      const type = rec[0];
      const txId = rec.readUInt32LE(4);
      const pageId = rec.readUInt32LE(8);
      const sum = rec.readUInt32LE(12);
      if (type === REC_PAGE) {
        if (offset + PAGE_RECORD > fileSize) break;
        fs.readSync(this.fd, rec, REC_HEADER, PAGE_SIZE, offset + REC_HEADER);
        if (crc(this.seed, rec, rec.subarray(REC_HEADER, PAGE_RECORD)) !== sum) break;
        let pages = this.pending.get(txId);
        if (!pages) this.pending.set(txId, (pages = new Map()));
        pages.set(pageId, offset);
        offset += PAGE_RECORD;
      } else if (type === REC_COMMIT) {
        if (crc(this.seed, rec) !== sum) break;
        for (const [id, off] of this.pending.get(txId) ?? []) {
          this.index.set(id, off);
          changed.add(id);
        }
        this.pending.delete(txId);
        offset += REC_HEADER;
      } else {
        break;
      }
      this.lastTxId = Math.max(this.lastTxId, txId);
    }
    this.scanned = offset;
    this.size = Math.max(offset, this.size);
    return changed;
  }

  /** Forget everything read from the log and read it again from the start */
  private reread(): void {
    this.index.clear();
    this.pending.clear();
    this.scanned = FILE_HEADER;
    this.size = FILE_HEADER;
    this.parse();
  }

  /**
   * Pick up commits and checkpoints made by other processes since the last call. Cheap when
   * nothing changed (one 8-byte read). Never called while this process holds the write lock.
   */
  poll(): LogChanges {
    if (this.closed) return null;
    const [gen, commits] = this.header();
    if (gen !== this.gen) {
      this.gen = gen;
      this.commits = commits;
      this.reread();
      return 'reset';
    }
    if (commits === this.commits) return null;
    this.commits = commits;
    const changed = this.parse();
    return changed.size > 0 ? changed : null;
  }

  /** Changes whenever another process commits or checkpoints; used to validate reads */
  changeToken(): string {
    if (this.closed) return '';
    const [gen, commits] = this.header();
    return `${gen}:${commits}`;
  }

  get lockHeld(): boolean {
    return this.locked;
  }

  /** True while the open log file is a format-v1 log (of a 0.2.x database not upgraded yet) */
  get legacy(): boolean {
    return this.seed === SEED_V1;
  }

  /**
   * While this connection still reads the log as v1: has another process upgraded it meanwhile
   * (same file, new magic)? Then switch to the v2 rules and read it again. Called under the lock.
   */
  private formatChanged(): boolean {
    if (!this.legacy) return false;
    const magic = Buffer.alloc(8);
    fs.readSync(this.fd, magic, 0, 8, 0);
    if (magic.toString('latin1') !== MAGIC) return false;
    this.seed = WAL_CHECKSUM_SEED;
    this.readHeader();
    this.lastTxId = 0;
    this.reread();
    return true;
  }

  /**
   * Last step of upgrading a v1 log: once a checkpoint has emptied it, give it the v2 magic so
   * new commits (with seeded checksums) can be appended. Needs the write lock.
   */
  adoptCurrentFormat(): void {
    if (!this.legacy) return;
    if (!this.locked) throw new Error('The log can only change format under the write lock');
    if (this.index.size > 0 || this.parked.size > 0 || this.size > FILE_HEADER) {
      throw new Error('The v1 log must be checkpointed before it changes format');
    }
    // 8 bytes at the start of the file: one sector, so the write is all-or-nothing
    fs.writeSync(this.fd, Buffer.from(MAGIC, 'latin1'), 0, 8, 0);
    fs.fsyncSync(this.fd);
    this.seed = WAL_CHECKSUM_SEED;
    this.pending.clear();
    this.lastTxId = 0;
  }

  /**
   * Take the write lock (waiting for other processes up to busyTimeout), then catch up with what
   * they committed. Returns those changes.
   */
  async lock(): Promise<LogChanges> {
    if (this.closed) throw new Error('The database is closed');
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    // Still held since the last transaction: nobody else can have written
    if (this.locked) return null;
    await this.acquireLockFile();
    this.locked = true;
    heldLocks.add(this.lockPath);
    try {
      // The format check comes before anything is parsed or cut: v2 records read with the v1
      // rules would look like a torn write
      const changes: LogChanges = this.reopenIfReplaced() || this.formatChanged() ? 'reset' : this.poll();
      // Nobody else is writing now, so anything after the last intact record is a torn write
      const fileSize = fs.fstatSync(this.fd).size;
      if (fileSize > this.scanned) fs.ftruncateSync(this.fd, this.scanned);
      this.size = this.scanned;
      if (!this.registered) this.register();
      return changes;
    } catch (err) {
      this.releaseLock();
      throw err;
    }
  }

  /** End of a write transaction: release the lock soon (right away if another process waits) */
  unlock(): void {
    if (!this.locked || this.closed) return;
    if (fs.existsSync(this.waitPath)) {
      this.releaseLock();
      this.yieldUntil = Date.now() + LOCK_POLL_MS * 4;
      return;
    }
    if (!this.lingerTimer) {
      this.lingerTimer = setTimeout(() => {
        this.lingerTimer = null;
        this.releaseLock();
      }, LOCK_LINGER_MS);
      this.lingerTimer.unref();
    }
  }

  private async acquireLockFile(): Promise<void> {
    const wait = this.yieldUntil - Date.now();
    if (wait > 0) await sleep(wait);
    const deadline = Date.now() + this.busyTimeout;
    let waiting = false;
    const owner = `${process.pid}:${this.token}`;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
        try {
          fs.writeSync(fd, owner);
        } finally {
          fs.closeSync(fd);
        }
        if (waiting) fs.rmSync(this.waitPath, { force: true });
        return;
      } catch (err: any) {
        if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      }
      const holder = readText(this.lockPath);
      if (holder && !isAlive(holder)) {
        // Left behind by a process that crashed: remove it (unless someone took it meanwhile)
        if (readText(this.lockPath) === holder) fs.rmSync(this.lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        if (waiting) fs.rmSync(this.waitPath, { force: true });
        const pid = holder?.split(':')[0];
        throw new Error(`Database "${this.dbPath}" is locked by another process${pid ? ` (pid ${pid})` : ''}; gave up after ${this.busyTimeout}ms`);
      }
      // Tell the holder someone is waiting, so it hands the lock over after its transaction
      waiting = true;
      try {
        fs.writeFileSync(this.waitPath, '');
      } catch {}
      await sleep(LOCK_POLL_MS);
    }
  }

  private releaseLock(): void {
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    if (!this.locked) return;
    this.locked = false;
    heldLocks.delete(this.lockPath);
    if (readText(this.lockPath) === `${process.pid}:${this.token}`) fs.rmSync(this.lockPath, { force: true });
  }

  /**
   * The last connection to close deletes the log. A process that opened it just before then still
   * holds the deleted file; switch to the current one (everything was checkpointed before deletion).
   */
  private reopenIfReplaced(): boolean {
    let current: fs.Stats | null = null;
    try {
      current = fs.statSync(this.walPath);
    } catch {}
    const own = fs.fstatSync(this.fd);
    if (current && current.ino === own.ino && current.dev === own.dev) return false;
    fs.closeSync(this.fd);
    this.fd = this.openLog();
    this.readHeader();
    this.lastTxId = 0;
    this.reread();
    return true;
  }

  // Open connections are listed in "<file>.conns" (changed only under the write lock), so the
  // log is deleted only by the last one to close.
  private connections(): string[] {
    const text = readText(this.connsPath);
    return text ? text.split('\n').filter(line => line && isAlive(line)) : [];
  }

  private register(): void {
    const me = `${process.pid}:${this.token}`;
    const list = this.connections().filter(c => c !== me);
    list.push(me);
    fs.writeFileSync(this.connsPath, list.join('\n'));
    this.registered = true;
  }

  /** Remove this connection from the list; true if no other connection is open */
  private unregister(): boolean {
    const me = `${process.pid}:${this.token}`;
    const others = this.connections().filter(c => c !== me);
    if (others.length === 0) fs.rmSync(this.connsPath, { force: true });
    else fs.writeFileSync(this.connsPath, others.join('\n'));
    this.registered = false;
    return others.length === 0;
  }

  get needsCheckpoint(): boolean {
    return this.size >= CHECKPOINT_BYTES;
  }

  /** Whether the log holds committed pages the database file does not have yet */
  get hasCommittedPages(): boolean {
    return this.index.size > 0;
  }

  spilled(pageId: number): Uint8Array | null {
    const off = this.parked.get(pageId);
    return off === undefined ? null : this.readImage(off, pageId);
  }

  committed(pageId: number): Uint8Array | null {
    const off = this.index.get(pageId);
    return off === undefined ? null : this.readImage(off, pageId);
  }

  private readImage(offset: number, pageId: number): Uint8Array {
    const buf = Buffer.alloc(PAGE_RECORD);
    const read = fs.readSync(this.fd, buf, 0, PAGE_RECORD, offset);
    // Another process may have checkpointed and reused the log since this offset was read
    if (read < PAGE_RECORD || buf[0] !== REC_PAGE || buf.readUInt32LE(8) !== pageId || crc(this.seed, buf, buf.subarray(REC_HEADER)) !== buf.readUInt32LE(12)) {
      throw new StaleReadError();
    }
    return new Uint8Array(buf.buffer, buf.byteOffset + REC_HEADER, PAGE_SIZE);
  }

  private currentTx(): number {
    if (this.txId === 0) this.txId = ++this.lastTxId;
    return this.txId;
  }

  private encodePage(out: Buffer, at: number, txId: number, pageId: number, data: Uint8Array): void {
    out.fill(0, at, at + REC_HEADER);
    out[at] = REC_PAGE;
    out.writeUInt32LE(txId, at + 4);
    out.writeUInt32LE(pageId, at + 8);
    out.set(data.subarray(0, PAGE_SIZE), at + REC_HEADER);
    const header = out.subarray(at, at + REC_HEADER);
    out.writeUInt32LE(crc(this.seed, header, out.subarray(at + REC_HEADER, at + PAGE_RECORD)), at + 12);
  }

  spill(pageId: number, data: Uint8Array): void {
    const buf = Buffer.alloc(PAGE_RECORD);
    this.encodePage(buf, 0, this.currentTx(), pageId, data);
    const offset = this.append(buf);
    this.parked.set(pageId, offset);
  }

  async commit(pages: { id: number; buffer: Uint8Array }[]): Promise<void> {
    if (pages.length === 0 && this.parked.size === 0) {
      this.txId = 0;
      return;
    }
    const txId = this.currentTx();
    const buf = Buffer.alloc(pages.length * PAGE_RECORD + REC_HEADER);
    pages.forEach((page, i) => this.encodePage(buf, i * PAGE_RECORD, txId, page.id, page.buffer));
    const end = pages.length * PAGE_RECORD;
    buf[end] = REC_COMMIT;
    buf.writeUInt32LE(txId, end + 4);
    buf.writeUInt32LE(pages.length, end + 8);
    buf.writeUInt32LE(crc(this.seed, buf.subarray(end, end + REC_HEADER)), end + 12);

    const start = this.append(buf);
    if (this.sync === 'full') fs.fsyncSync(this.fd);
    for (const [id, off] of this.parked) this.index.set(id, off);
    pages.forEach((page, i) => this.index.set(page.id, start + i * PAGE_RECORD));
    this.parked.clear();
    this.txId = 0;
    // Tell other processes there is something new
    this.commits = (this.commits + 1) >>> 0;
    this.writeHeader();
  }

  discard(): void {
    // The parked records stay in the file, but without a COMMIT record they are never used
    this.parked.clear();
    this.txId = 0;
  }

  private append(buf: Buffer): number {
    if (this.legacy) throw new Error(`"${this.dbPath}" still has a format-v1 log; it must be upgraded before anything is written`);
    const offset = this.size;
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(this.fd, buf, written, buf.length - written, offset + written);
    }
    this.size += buf.length;
    this.scanned = this.size;
    return offset;
  }

  /** @param durable sync the log and the database file even in 'off' mode (used by the format upgrade) */
  async checkpoint(vfs: VFS, live: (pageId: number) => Uint8Array | null, durable = this.sync !== 'off'): Promise<void> {
    if (this.parked.size > 0) throw new Error('Cannot checkpoint while a transaction is running');
    if (this.index.size > 0) {
      // Odd generation: readers in other processes know the file is being rewritten
      this.gen = (this.gen + 1) >>> 0;
      this.writeHeader();
      // The log must be safely on disk before the database file is overwritten from it
      if (durable) fs.fsyncSync(this.fd);
      const ids = [...this.index.keys()].sort((a, b) => a - b);
      for (const id of ids) {
        await vfs.writePage(id, live(id) ?? this.readImage(this.index.get(id)!, id));
      }
      if (durable) await vfs.sync();
      this.index.clear();
      this.pending.clear();
    }
    if (this.size > FILE_HEADER) {
      fs.ftruncateSync(this.fd, FILE_HEADER);
      this.size = FILE_HEADER;
      this.scanned = FILE_HEADER;
    }
    if (this.gen % 2 === 1) {
      this.gen = (this.gen + 1) >>> 0;
      this.writeHeader();
    }
  }

  /** @param remove delete the file too (only after a checkpoint emptied it, by the last connection) */
  close(remove = false): void {
    if (this.closed) return;
    this.closed = true;
    let alone = false;
    // Without the lock the connection list cannot be changed safely; the entry then goes stale
    if (remove && this.locked && this.registered) alone = this.unregister();
    else if (remove && this.locked) alone = this.connections().every(c => c === `${process.pid}:${this.token}`);
    fs.closeSync(this.fd);
    if (remove && alone && this.index.size === 0) fs.rmSync(this.walPath, { force: true });
    liveTokens.delete(this.token);
    this.releaseLock();
  }
}

/** A process that exits while holding a write lock releases it (a crash leaves it for the stale check) */
export function installLockExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const file of heldLocks) {
      try {
        fs.rmSync(file, { force: true });
      } catch {}
    }
  });
}
