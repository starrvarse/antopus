// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { Page } from './page.js';
import { VFS } from './vfs.js';
import { FREELIST_HEAD_OFFSET, PageType } from './constants.js';
import type { PageLog } from '../wal/wal.js';

/** Default cache size: 16384 pages of 4KB = 64MB */
export const DEFAULT_BUFFER_POOL_PAGES = 16384;

export interface BufferPoolOptions {
  capacity?: number; // Maximum number of 4KB pages in memory (default 16384 = 64MB)
}

// Long flushes hand control back to the event loop regularly so the app stays responsive
const FLUSH_YIELD_EVERY = 256;
const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Buffer Pool Manager with LRU replacement.
 *
 * The pool Map doubles as the LRU list: Maps iterate in insertion order, so re-inserting a page
 * on every access keeps the least recently used page first. Every operation is O(1).
 *
 * With a page log attached (every Antopus database has one), changed pages never go to the
 * database file directly: commitPages() writes them to the log, rollbackPages() restores them,
 * and checkpoint() copies committed pages into the file. Without a log, dirty pages are written
 * to the file on eviction and flushAll() (used by low-level tests).
 */
export class BufferPoolManager {
  private vfs: VFS;
  private capacity: number;
  private pool: Map<number, Page> = new Map();
  private log: PageLog | null = null;
  /** Pages changed since the last commit */
  private dirtyPages = new Set<Page>();
  /** Pages added to the file since the last commit (freed again if the transaction rolls back) */
  private grownPages: number[] = [];
  /** Counts every page modification; lets callers tell whether an operation wrote anything */
  public writeSeq = 0;

  private readonly markDirty = (page: Page) => {
    this.dirtyPages.add(page);
    this.writeSeq++;
  };

  constructor(vfs: VFS, options?: BufferPoolOptions) {
    this.vfs = vfs;
    this.capacity = options?.capacity ?? DEFAULT_BUFFER_POOL_PAGES;
  }

  attachLog(log: PageLog): void {
    this.log = log;
  }

  /**
   * Fetch a page by ID, loading from VFS if not already in pool
   */
  async getPage(pageId: number): Promise<Page> {
    const cached = this.pool.get(pageId);
    if (cached) return this.hit(cached);

    if (this.pool.size >= this.capacity) {
      await this.evict();
    }

    // Newest version first: this transaction's parked copy, then the last committed one
    let rawData = this.log?.spilled(pageId) ?? null;
    const parked = rawData !== null;
    if (!rawData) rawData = this.log?.committed(pageId) ?? (await this.vfs.readPage(pageId));
    // Another caller may have loaded the same page while we awaited: share one copy,
    // otherwise changes made through the second copy would be lost
    const raced = this.pool.get(pageId);
    if (raced) return this.hit(raced);

    const page = new Page(pageId, rawData);
    page.onDirty = this.markDirty;
    page.pinCount = 1;
    // A parked page holds uncommitted changes: it is still part of the running transaction
    if (parked) page.isDirty = true;
    this.pool.set(pageId, page);
    return page;
  }

  private hit(page: Page): Page {
    page.pinCount++;
    this.pool.delete(page.id);
    this.pool.set(page.id, page);
    return page;
  }

  /**
   * Allocate a page (reusing a freed one when available) and return it pinned
   */
  newPage(): Promise<Page> {
    return this.serializeAllocation(() => this.allocate());
  }

  // The free list head lives on page 0 and is read and written across awaits, so two
  // allocations (or frees) running at once could hand out the same page. Run them one at a time.
  private allocationQueue: Promise<unknown> = Promise.resolve();

  private serializeAllocation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.allocationQueue.then(fn);
    this.allocationQueue = run.catch(() => {});
    return run;
  }

  private async allocate(): Promise<Page> {
    const reused = await this.popFreePage();
    if (reused) return reused;

    if (this.pool.size >= this.capacity) {
      await this.evict();
    }

    const pageId = await this.vfs.allocatePage();
    if (this.log) this.grownPages.push(pageId);
    const page = new Page(pageId);
    page.onDirty = this.markDirty;
    page.pinCount = 1;
    page.isDirty = true;
    this.pool.set(pageId, page);
    return page;
  }

  /**
   * Return a page to the free list so newPage() can hand it out again.
   * The caller must not hold any reference to the page afterwards.
   */
  freePage(pageId: number): Promise<void> {
    return this.serializeAllocation(() => this.release(pageId));
  }

  private async release(pageId: number): Promise<void> {
    if (pageId === 0) return;
    const header = await this.getPage(0);
    const head = header.view.getUint32(FREELIST_HEAD_OFFSET, true);

    const page = await this.getPage(pageId);
    page.buffer.fill(0);
    page.initHeader(PageType.FREELIST, head);
    this.unpinPage(pageId, true);

    header.view.setUint32(FREELIST_HEAD_OFFSET, pageId, true);
    this.unpinPage(0, true);
  }

  private async popFreePage(): Promise<Page | null> {
    const header = await this.getPage(0);
    const head = header.view.getUint32(FREELIST_HEAD_OFFSET, true);
    if (head === 0) {
      this.unpinPage(0);
      return null;
    }

    const page = await this.getPage(head);
    if (page.type !== PageType.FREELIST) {
      // Corrupt list: drop it rather than hand out a live page
      this.unpinPage(head);
      header.view.setUint32(FREELIST_HEAD_OFFSET, 0, true);
      this.unpinPage(0, true);
      return null;
    }

    header.view.setUint32(FREELIST_HEAD_OFFSET, page.nextPage, true);
    this.unpinPage(0, true);

    page.buffer.fill(0);
    page.initHeader(PageType.BTREE_LEAF);
    return page;
  }

  /**
   * Unpin a page so it can eventually be evicted when memory is needed
   */
  unpinPage(pageId: number, isDirty: boolean = false): void {
    const page = this.pool.get(pageId);
    if (!page) return;

    if (isDirty) {
      page.isDirty = true;
    }

    if (page.pinCount > 0) {
      page.pinCount--;
    }
  }

  // ---------- Transactions (with a page log) ----------

  /** Whether anything changed since the last commit */
  get hasChanges(): boolean {
    return this.dirtyPages.size > 0 || this.grownPages.length > 0;
  }

  /** Make every change since the last commit durable in the log */
  async commitPages(deferSync = false): Promise<void> {
    if (!this.log) return this.flushAll();
    const pages = [...this.dirtyPages];
    await this.log.commit(pages, deferSync);
    for (const page of pages) page.isDirty = false;
    this.dirtyPages.clear();
    this.grownPages = [];
  }

  /** After commitPages(true): resolves once the commit is as safe on disk as the sync mode promises */
  whenDurable(): Promise<void> | null {
    return this.log?.whenDurable?.() ?? null;
  }

  /**
   * Undo every change since the last commit: changed pages get their committed contents back
   * (in place, so anyone holding a page sees the restored data). Returns the pages that were
   * added to the file meanwhile; they are unused now and can go back on the free list.
   */
  async rollbackPages(): Promise<number[]> {
    if (!this.log) throw new Error('Rollback needs a page log');
    const pages = [...this.dirtyPages];
    this.dirtyPages.clear();
    this.log.discard();
    for (const page of pages) {
      const committed = this.log.committed(page.id) ?? (await this.vfs.readPage(page.id));
      page.buffer.set(committed.subarray(0, page.buffer.byteLength));
      page.isDirty = false;
    }
    // Restoring in place must not count as a change
    this.dirtyPages.clear();
    const grown = this.grownPages;
    this.grownPages = [];
    return grown;
  }

  /**
   * Another process committed these pages (null: possibly any page). Cached copies are dropped,
   * or refreshed in place when someone holds them. Only call between transactions.
   */
  async invalidate(pageIds: Set<number> | null): Promise<void> {
    for (const [id, page] of [...this.pool]) {
      if (pageIds && !pageIds.has(id)) continue;
      if (page.isDirty) continue;
      if (page.pinCount === 0) {
        this.pool.delete(id);
        continue;
      }
      const fresh = this.log?.committed(id) ?? (await this.vfs.readPage(id));
      page.buffer.set(fresh.subarray(0, page.buffer.byteLength));
      page.isDirty = false;
    }
    // Refreshing in place must not count as a change
    this.dirtyPages.clear();
  }

  get needsCheckpoint(): boolean {
    return this.log?.needsCheckpoint ?? false;
  }

  /** Copy committed pages from the log into the database file. Only call between transactions. */
  async checkpoint(): Promise<void> {
    if (!this.log) return this.flushAll();
    await this.log.checkpoint(this.vfs, id => {
      const page = this.pool.get(id);
      return page && !page.isDirty ? page.buffer : null;
    });
  }

  // Note on ordering: VFS writes copy the page synchronously when called. Clearing the dirty
  // flag (or dropping the page from the pool) before awaiting means a change made while the
  // write is in flight marks the page dirty again instead of being silently lost.

  /**
   * Write all dirty pages to the file and sync (without a page log). With a log this is a
   * checkpoint: changes only reach the file through commits.
   */
  async flushAll(): Promise<void> {
    if (this.log) return this.checkpoint();
    let written = 0;
    for (const page of [...this.dirtyPages]) {
      this.dirtyPages.delete(page);
      if (!page.isDirty) continue;
      page.isDirty = false;
      await this.vfs.writePage(page.id, page.buffer);
      if (++written % FLUSH_YIELD_EVERY === 0) await yieldToEventLoop();
    }
    await this.vfs.sync();
  }

  /**
   * Evict the least recently used unpinned page
   */
  private async evict(): Promise<boolean> {
    for (const [pageId, page] of this.pool) {
      if (page.pinCount === 0) {
        this.pool.delete(pageId);
        if (page.isDirty) {
          this.dirtyPages.delete(page);
          // Uncommitted changes are parked in the log, never written to the database file
          if (this.log) this.log.spill(pageId, page.buffer);
          else await this.vfs.writePage(pageId, page.buffer);
        }
        return true;
      }
    }
    // All pages are pinned! Cannot evict
    return false;
  }

  get cachedPageCount(): number {
    return this.pool.size;
  }

  get capacityPages(): number {
    return this.capacity;
  }
}
