// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PAGE_SIZE } from './constants.js';
import type { PageCipher } from '../crypto/cipher.js';
import { EncryptionError } from '../crypto/errors.js';
import { PREAMBLE_SIZE, SEALED_PAGE_SIZE } from '../crypto/preamble.js';

export interface VFS {
  readPage(pageId: number): Promise<Uint8Array>;
  writePage(pageId: number, data: Uint8Array): Promise<void>;
  allocatePage(): Promise<number>;
  sync(): Promise<void>;
  close(): Promise<void>;
  pageCount(): number;
  /** Re-read the file size (another process may have grown it) */
  refresh?(): void;
}

/**
 * High-performance In-Memory VFS for `:memory:` databases
 */
export class MemoryVFS implements VFS {
  private pages: Map<number, Uint8Array> = new Map();
  private totalPages = 0;

  async readPage(pageId: number): Promise<Uint8Array> {
    const page = this.pages.get(pageId);
    if (!page) {
      // Return empty zero-filled 4KB buffer
      const newPage = new Uint8Array(PAGE_SIZE);
      this.pages.set(pageId, newPage);
      if (pageId >= this.totalPages) this.totalPages = pageId + 1;
      return new Uint8Array(newPage);
    }
    // A copy: the cached page is changed in place, the stored one only on commit
    return new Uint8Array(page);
  }

  async writePage(pageId: number, data: Uint8Array): Promise<void> {
    const copy = new Uint8Array(PAGE_SIZE);
    copy.set(data.subarray(0, PAGE_SIZE));
    this.pages.set(pageId, copy);
    if (pageId >= this.totalPages) this.totalPages = pageId + 1;
  }

  async allocatePage(): Promise<number> {
    // Page 0 is reserved for the database header and is never handed out
    const id = Math.max(this.totalPages, 1);
    this.totalPages = id + 1;
    this.pages.set(id, new Uint8Array(PAGE_SIZE));
    return id;
  }

  async sync(): Promise<void> {
    // No-op for in-memory
  }

  async close(): Promise<void> {
    this.pages.clear();
    this.totalPages = 0;
  }

  pageCount(): number {
    return this.totalPages;
  }
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * File-backed VFS using Node's native file system (zero dependencies)
 *
 * A plain database file is its pages, one after another. With a cipher attached (useCipher) the
 * file is an encrypted database: one plaintext preamble block, then every page sealed on its own
 * (see crypto/preamble.ts for the layout). Callers always read and write 4096-byte pages; what
 * is on disk is this class's business alone.
 */
export class FileVFS implements VFS {
  private fd: number | null = null;
  private filePath: string;
  private pagesOnDisk = 0;
  private cipher: PageCipher | null = null;
  /** Where page 0 starts in the file, and how many bytes a page takes there */
  private base = 0;
  private stride = PAGE_SIZE;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  async init(): Promise<void> {
    // Ensure parent directory exists
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Open file for read/write (create if not exists)
    this.fd = fs.openSync(this.filePath, 'r+');
    this.pagesOnDisk = this.pagesIn(fs.fstatSync(this.fd).size);
  }

  /** Number of whole pages in a file of this size */
  private pagesIn(size: number): number {
    return Math.max(0, Math.floor((size - this.base) / this.stride));
  }

  /**
   * From now on the file is read and written as an encrypted database. Must be called before
   * the first page is read or written (the database decides this while it opens).
   */
  useCipher(cipher: PageCipher): void {
    this.cipher = cipher;
    this.base = PREAMBLE_SIZE;
    this.stride = SEALED_PAGE_SIZE;
    if (this.fd !== null) this.pagesOnDisk = this.pagesIn(fs.fstatSync(this.fd).size);
  }

  get encrypted(): boolean {
    return this.cipher !== null;
  }

  private ensureOpen(): number {
    if (this.fd === null) {
      if (!fs.existsSync(this.filePath)) fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      // Create the file if it is missing, but never empty one that is there: between a check
      // and the open another process may have created it (and, for an encrypted database,
      // written the block that holds its key)
      this.fd = fs.openSync(this.filePath, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666);
      this.pagesOnDisk = this.pagesIn(fs.fstatSync(this.fd).size);
    }
    return this.fd;
  }

  async readPage(pageId: number): Promise<Uint8Array> {
    const fd = this.ensureOpen();
    if (this.cipher) return this.readSealed(fd, pageId, this.cipher);
    const buffer = Buffer.alloc(PAGE_SIZE);
    const offset = pageId * PAGE_SIZE;

    const bytesRead = fs.readSync(fd, buffer, 0, PAGE_SIZE, offset);
    if (bytesRead < PAGE_SIZE) {
      // If reading beyond EOF, return zeroed page
      buffer.fill(0, bytesRead);
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, PAGE_SIZE);
  }

  /**
   * Read and decrypt one page of an encrypted file. A page that does not pass its integrity
   * check is never returned: the caller gets an EncryptionError (TAMPERED) instead of bytes.
   */
  private async readSealed(fd: number, pageId: number, cipher: PageCipher): Promise<Uint8Array> {
    const offset = this.base + pageId * SEALED_PAGE_SIZE;
    let previous: Buffer | null = null;
    for (let attempt = 0; ; attempt++) {
      const block = Buffer.alloc(SEALED_PAGE_SIZE);
      const read = fs.readSync(fd, block, 0, SEALED_PAGE_SIZE, offset);
      // Only page 0 may be missing: a database that was created and holds nothing yet
      if (read === 0 && pageId === 0) return new Uint8Array(PAGE_SIZE);
      const page = read === SEALED_PAGE_SIZE ? cipher.open(pageId, block) : null;
      if (page) return page;
      // Another process may be writing this very page (a checkpoint): what we read is then half
      // old, half new, and looks exactly like tampering. Such a state passes in a moment, so
      // read again; bytes that stay the same and still fail are a real failure.
      const same: boolean = previous !== null && previous.equals(block.subarray(0, read));
      if (same || attempt >= 5) {
        throw new EncryptionError('TAMPERED', read < SEALED_PAGE_SIZE
          ? `Page ${pageId} of "${this.filePath}" is missing or cut short: the encrypted file was truncated or damaged`
          : `Page ${pageId} of "${this.filePath}" failed its integrity check: the encrypted file was changed, a page was moved, or it is damaged`);
      }
      previous = Buffer.from(block.subarray(0, read));
      await pause(1);
    }
  }

  async writePage(pageId: number, data: Uint8Array): Promise<void> {
    const fd = this.ensureOpen();
    if (this.cipher) {
      // A fresh nonce on every write, also when the same page is written again
      const block = Buffer.alloc(SEALED_PAGE_SIZE);
      this.cipher.seal(pageId, data, block);
      fs.writeSync(fd, block, 0, SEALED_PAGE_SIZE, this.base + pageId * SEALED_PAGE_SIZE);
      if (pageId >= this.pagesOnDisk) this.pagesOnDisk = pageId + 1;
      return;
    }
    const offset = pageId * PAGE_SIZE;
    const buf = Buffer.from(data.buffer, data.byteOffset, PAGE_SIZE);
    fs.writeSync(fd, buf, 0, PAGE_SIZE, offset);

    if (pageId >= this.pagesOnDisk) {
      this.pagesOnDisk = pageId + 1;
    }
  }

  async allocatePage(): Promise<number> {
    this.ensureOpen();
    // Page 0 is reserved for the database header. On a brand-new file it may be
    // cached in the buffer pool but not yet written, so never allocate it here.
    const pageId = Math.max(this.pagesOnDisk, 1);
    this.pagesOnDisk = pageId + 1;
    const empty = new Uint8Array(PAGE_SIZE);
    await this.writePage(pageId, empty);
    return pageId;
  }

  async sync(): Promise<void> {
    if (this.fd !== null) {
      fs.fsyncSync(this.fd);
    }
  }

  async close(): Promise<void> {
    if (this.fd !== null) {
      fs.fsyncSync(this.fd);
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }

  pageCount(): number {
    this.ensureOpen();
    return this.pagesOnDisk;
  }

  refresh(): void {
    const fd = this.ensureOpen();
    this.pagesOnDisk = Math.max(this.pagesOnDisk, this.pagesIn(fs.fstatSync(fd).size));
  }
}
