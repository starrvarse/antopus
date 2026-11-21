// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { BufferPoolManager } from '../storage/buffer_pool.js';
import { Page } from '../storage/page.js';
import { PageType } from '../storage/constants.js';
import { freeOverflowChain, readOverflowChain, writeOverflowChain } from '../storage/overflow.js';

export type BTreeKey = number | string;

export interface BTreeEntry {
  key: BTreeKey;
  value: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Longest key (in bytes) that can be stored */
export const MAX_KEY_BYTES = 1024;

/**
 * Cells larger than this move their value to an overflow chain. Together with
 * MAX_KEY_BYTES this keeps every cell small enough that a page always holds
 * several cells, so a split can never produce a half that does not fit.
 */
const MAX_INLINE_CELL = 1040;

const KEY_NUMBER = 1;
const KEY_STRING = 2;
const OVERFLOW_FLAG = 0x80;
const EMPTY = new Uint8Array(0);

// Long scans hand control back to the event loop regularly so the rest of the app stays responsive
const SCAN_YIELD_EVERY = 64;
const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Total order over keys: numbers (numerically) before strings (by code point).
 * Code-point order keeps keys sharing a prefix contiguous, which prefix scans rely on.
 */
export function compareKeys(a: BTreeKey, b: BTreeKey): number {
  const aNum = typeof a === 'number';
  const bNum = typeof b === 'number';
  if (aNum && bNum) return (a as number) - (b as number);
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeKey(key: BTreeKey): Uint8Array {
  if (typeof key === 'number') {
    if (Number.isNaN(key)) throw new Error('B+ Tree keys cannot be NaN');
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, key, true);
    return bytes;
  }
  const bytes = encoder.encode(key);
  if (bytes.byteLength > MAX_KEY_BYTES) {
    throw new Error(`Key too large: ${bytes.byteLength} bytes (max ${MAX_KEY_BYTES})`);
  }
  return bytes;
}

/**
 * Cell format:
 * [0..0] flags: low bits = key type (1=number, 2=string), 0x80 = value in overflow chain
 * [1..4] keyLength: uint32
 * [key bytes]
 * [4 bytes] valueLength: uint32 (full value length, even when in overflow)
 * inline:   [value bytes]
 * overflow: [4 bytes] first overflow page id
 */
function buildCell(keyBytes: Uint8Array, keyType: number, value: Uint8Array, overflowPageId = 0): Uint8Array {
  const body = overflowPageId ? 4 : value.byteLength;
  const totalLen = 1 + 4 + keyBytes.byteLength + 4 + body;
  const buffer = new Uint8Array(totalLen);
  const view = new DataView(buffer.buffer, buffer.byteOffset, totalLen);

  buffer[0] = keyType | (overflowPageId ? OVERFLOW_FLAG : 0);
  view.setUint32(1, keyBytes.byteLength, true);
  buffer.set(keyBytes, 5);

  const valOffset = 5 + keyBytes.byteLength;
  view.setUint32(valOffset, value.byteLength, true);
  if (overflowPageId) {
    view.setUint32(valOffset + 4, overflowPageId, true);
  } else {
    buffer.set(value, valOffset + 4);
  }
  return buffer;
}

/** Key-only cell used as a separator in internal nodes */
function separatorCell(key: BTreeKey): Uint8Array {
  return buildCell(encodeKey(key), typeof key === 'number' ? KEY_NUMBER : KEY_STRING, EMPTY);
}

function readKey(cell: Uint8Array): BTreeKey {
  const view = new DataView(cell.buffer, cell.byteOffset, cell.byteLength);
  const keyLen = view.getUint32(1, true);
  if ((cell[0] & ~OVERFLOW_FLAG) === KEY_NUMBER) {
    return view.getFloat64(5, true);
  }
  return decoder.decode(cell.subarray(5, 5 + keyLen));
}

/** Location of a cell's value: inline bytes, or an overflow chain */
type CellValue = { inline: Uint8Array } | { overflowPageId: number; length: number };

function readCellValue(cell: Uint8Array): CellValue {
  const view = new DataView(cell.buffer, cell.byteOffset, cell.byteLength);
  const keyLen = view.getUint32(1, true);
  const valOffset = 5 + keyLen;
  const valLen = view.getUint32(valOffset, true);
  if (cell[0] & OVERFLOW_FLAG) {
    return { overflowPageId: view.getUint32(valOffset + 4, true), length: valLen };
  }
  return { inline: cell.slice(valOffset + 4, valOffset + 4 + valLen) };
}

function overflowPageOf(cell: Uint8Array): number {
  const v = readCellValue(cell);
  return 'overflowPageId' in v ? v.overflowPageId : 0;
}

function childOf(record: Uint8Array): number {
  return new DataView(record.buffer, record.byteOffset, 4).getUint32(0, true);
}

function setChild(record: Uint8Array, pageId: number): void {
  new DataView(record.buffer, record.byteOffset, 4).setUint32(0, pageId, true);
}

/**
 * Pick the split point so the left half holds at most half the bytes.
 * Splitting by bytes (not count) matters because cell sizes vary widely.
 */
function chooseSplit(cells: Uint8Array[], insertIndex: number, internal = false): number {
  // Appending (auto-increment keys, bulk loads): keep the full page full and start the new
  // page with just the new entry, instead of leaving every page half empty.
  // Leaves keep [0, mid); internal nodes also push cells[mid] up to the parent.
  if (insertIndex === cells.length - 1) {
    if (!internal && cells.length >= 2) return cells.length - 1;
    if (internal && cells.length >= 3) return cells.length - 2;
  }
  const sizes = cells.map(c => c.byteLength + 4);
  const total = sizes.reduce((a, b) => a + b, 0);
  let acc = 0;
  let mid = cells.length - 1;
  for (let i = 0; i < sizes.length; i++) {
    if (acc + sizes[i] > total / 2) {
      mid = i;
      break;
    }
    acc += sizes[i];
  }
  return Math.min(Math.max(mid, 1), cells.length - 1);
}

function mustInsert(page: Page, cell: Uint8Array): void {
  if (page.insertRecord(cell) < 0) {
    throw new Error(`B+ Tree page ${page.id} overflowed during split`);
  }
}

/**
 * On-disk B+ Tree with Slotted-Page nodes, dynamic splitting, and fast range scans.
 *
 * Internal node records are [leftChild: uint32][separator cell]; the child holds
 * keys below the separator. The page's nextPage field is the rightmost child.
 */
export class BTree {
  private bpm: BufferPoolManager;
  public rootPageId: number;
  // Serializes point operations: an insert awaits I/O mid-split, so interleaving would corrupt nodes
  private queue: Promise<unknown> = Promise.resolve();
  // Number of entries, maintained on insert/delete (null = unknown until counted once)
  private entries: number | null;

  constructor(bpm: BufferPoolManager, rootPageId: number, entryCount: number | null = null) {
    this.bpm = bpm;
    this.rootPageId = rootPageId;
    this.entries = entryCount;
  }

  static async create(bpm: BufferPoolManager): Promise<BTree> {
    const rootPage = await bpm.newPage();
    rootPage.initHeader(PageType.BTREE_LEAF);
    bpm.unpinPage(rootPage.id, true);
    return new BTree(bpm, rootPage.id, 0);
  }

  /** Point at a (restored) root and count, e.g. after a transaction rolled back */
  reset(rootPageId: number, entryCount: number | null): void {
    this.rootPageId = rootPageId;
    this.entries = entryCount;
  }

  /** Entry count if it is known without scanning */
  get knownCount(): number | null {
    return this.entries;
  }

  /** Number of entries. O(1) once known; trees from older files are counted once. */
  async count(): Promise<number> {
    if (this.entries === null) {
      let n = 0;
      for await (const _ of this.scan(undefined, undefined, { keysOnly: true })) n++;
      // An insert/delete may have happened during the scan; only adopt the count if still unknown
      if (this.entries === null) this.entries = n;
    }
    return this.entries;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Search for a key in the B+ Tree
   */
  get(key: BTreeKey): Promise<Uint8Array | null> {
    return this.exclusive(async () => {
      const leaf = await this.findLeafPage(key);
      try {
        const idx = this.binarySearchLeaf(leaf, key);
        if (!idx.found) return null;
        return await this.materialize(leaf.getRecord(idx.index)!);
      } finally {
        this.bpm.unpinPage(leaf.id);
      }
    });
  }

  /**
   * Look up several keys in one pass. The keys must be in key order (see compareKeys); a leaf
   * is searched for every key that falls in it before the tree is walked down again, so keys
   * that lie close together cost one descent between them.
   */
  getMany(keys: BTreeKey[]): Promise<(Uint8Array | null)[]> {
    return this.exclusive(async () => {
      const out: (Uint8Array | null)[] = new Array(keys.length).fill(null);
      let leaf: Page | null = null;
      // Highest key of the leaf at hand: a later key up to it can only be in this leaf
      let last: BTreeKey | undefined;
      try {
        for (let k = 0; k < keys.length; k++) {
          const key = keys[k];
          if (!leaf || last === undefined || compareKeys(key, last) > 0) {
            if (leaf) this.bpm.unpinPage(leaf.id);
            leaf = null;
            leaf = await this.findLeafPage(key);
            last = undefined;
            for (let i = leaf.itemCount - 1; i >= 0 && last === undefined; i--) {
              const raw = leaf.getRecord(i);
              if (raw) last = readKey(raw);
            }
          }
          const idx = this.binarySearchLeaf(leaf, key);
          if (idx.found) out[k] = await this.materialize(leaf.getRecord(idx.index)!);
        }
      } finally {
        if (leaf) this.bpm.unpinPage(leaf.id);
      }
      return out;
    });
  }

  /**
   * Insert key-value pair with unique constraint verification
   */
  insert(key: BTreeKey, value: Uint8Array, overwrite = false): Promise<void> {
    return this.exclusive(() => this.doInsert(key, value, overwrite));
  }

  private async doInsert(key: BTreeKey, value: Uint8Array, overwrite: boolean): Promise<void> {
    const keyBytes = encodeKey(key);
    const keyType = typeof key === 'number' ? KEY_NUMBER : KEY_STRING;

    const ancestors: Page[] = [];
    const leaf = await this.findLeafPageWithAncestors(key, ancestors);
    try {
      const search = this.binarySearchLeaf(leaf, key);
      if (search.found && !overwrite) {
        throw new Error(`Unique constraint violation: duplicate key "${key}"`);
      }

      let cell = buildCell(keyBytes, keyType, value);
      if (cell.byteLength > MAX_INLINE_CELL) {
        const firstPage = await writeOverflowChain(this.bpm, value);
        cell = buildCell(keyBytes, keyType, value, firstPage);
      }

      let oldOverflow = 0;
      if (search.found) {
        oldOverflow = overflowPageOf(leaf.getRecord(search.index)!);
        leaf.deleteRecord(search.index);
      }

      let placed = leaf.insertRecordAt(search.index, cell);
      if (!placed && leaf.fitsAfterCompact(cell.byteLength)) {
        // Reuse space left by deleted/replaced records instead of splitting (an often-rewritten
        // record, like a table's catalog entry, would otherwise grow the file on every update)
        leaf.compact();
        placed = leaf.insertRecordAt(search.index, cell);
      }
      if (!placed) {
        await this.splitLeafWithAncestors(leaf, ancestors, cell, search.index);
      }
      leaf.isDirty = true;
      if (!search.found && this.entries !== null) this.entries++;

      if (oldOverflow) {
        await freeOverflowChain(this.bpm, oldOverflow);
      }
    } finally {
      this.bpm.unpinPage(leaf.id);
      this.cleanupAncestors(ancestors);
    }
  }

  /**
   * Range scan from minKey to maxKey inclusive.
   * With keysOnly, values are not read (entries carry an empty value).
   */
  async *scan(
    minKey?: BTreeKey,
    maxKey?: BTreeKey,
    options?: { keysOnly?: boolean }
  ): AsyncGenerator<BTreeEntry> {
    let leaf: Page;
    if (minKey !== undefined) {
      leaf = await this.findLeafPage(minKey);
    } else {
      leaf = await this.findLeftmostLeaf();
    }

    let leaves = 0;
    try {
      while (true) {
        for (let i = 0; i < leaf.itemCount; i++) {
          const raw = leaf.getRecord(i);
          if (!raw) continue;
          const key = readKey(raw);

          if (minKey !== undefined && compareKeys(key, minKey) < 0) {
            continue;
          }
          if (maxKey !== undefined && compareKeys(key, maxKey) > 0) {
            return;
          }

          yield { key, value: options?.keysOnly ? EMPTY : await this.materialize(raw) };
        }

        if (leaf.nextPage === 0) return;

        const nextLeaf = await this.bpm.getPage(leaf.nextPage);
        this.bpm.unpinPage(leaf.id);
        leaf = nextLeaf;
        if (++leaves % SCAN_YIELD_EVERY === 0) await yieldToEventLoop();
      }
    } finally {
      this.bpm.unpinPage(leaf.id);
    }
  }

  /**
   * Range scan in descending key order, from maxKey down to minKey inclusive
   */
  async *scanReverse(
    maxKey?: BTreeKey,
    minKey?: BTreeKey,
    options?: { keysOnly?: boolean }
  ): AsyncGenerator<BTreeEntry> {
    let leaf = maxKey !== undefined ? await this.findLeafPage(maxKey) : await this.findRightmostLeaf();
    let leaves = 0;
    try {
      while (true) {
        for (let i = leaf.itemCount - 1; i >= 0; i--) {
          const raw = leaf.getRecord(i);
          if (!raw) continue;
          const key = readKey(raw);

          if (maxKey !== undefined && compareKeys(key, maxKey) > 0) {
            continue;
          }
          if (minKey !== undefined && compareKeys(key, minKey) < 0) {
            return;
          }

          yield { key, value: options?.keysOnly ? EMPTY : await this.materialize(raw) };
        }

        if (leaf.prevPage === 0) return;

        const prevLeaf = await this.bpm.getPage(leaf.prevPage);
        this.bpm.unpinPage(leaf.id);
        leaf = prevLeaf;
        if (++leaves % SCAN_YIELD_EVERY === 0) await yieldToEventLoop();
      }
    } finally {
      this.bpm.unpinPage(leaf.id);
    }
  }

  /**
   * Delete a key from the B+ Tree
   */
  delete(key: BTreeKey): Promise<boolean> {
    return this.exclusive(async () => {
      const leaf = await this.findLeafPage(key);
      const search = this.binarySearchLeaf(leaf, key);
      let overflow = 0;
      let deleted = false;

      if (search.found) {
        overflow = overflowPageOf(leaf.getRecord(search.index)!);
        deleted = leaf.deleteRecord(search.index);
      }
      this.bpm.unpinPage(leaf.id, deleted);
      if (deleted && this.entries !== null) this.entries--;

      if (deleted && overflow) {
        await freeOverflowChain(this.bpm, overflow);
      }
      return deleted;
    });
  }

  private async materialize(cell: Uint8Array): Promise<Uint8Array> {
    const v = readCellValue(cell);
    if ('inline' in v) return v.inline;
    return readOverflowChain(this.bpm, v.overflowPageId, v.length);
  }

  private cleanupAncestors(ancestors: Page[]): void {
    while (ancestors.length > 0) {
      const p = ancestors.pop()!;
      this.bpm.unpinPage(p.id);
    }
  }

  private async findLeafPageWithAncestors(key: BTreeKey, ancestors: Page[]): Promise<Page> {
    let curr = await this.bpm.getPage(this.rootPageId);
    while (curr.type === PageType.BTREE_INTERNAL) {
      ancestors.push(curr);
      const childId = this.findChildPage(curr, key);
      curr = await this.bpm.getPage(childId);
    }
    return curr;
  }

  private async findLeafPage(key: BTreeKey): Promise<Page> {
    let curr = await this.bpm.getPage(this.rootPageId);
    while (curr.type === PageType.BTREE_INTERNAL) {
      const childId = this.findChildPage(curr, key);
      const next = await this.bpm.getPage(childId);
      this.bpm.unpinPage(curr.id);
      curr = next;
    }
    return curr;
  }

  private async findRightmostLeaf(): Promise<Page> {
    let curr = await this.bpm.getPage(this.rootPageId);
    while (curr.type === PageType.BTREE_INTERNAL) {
      const next = await this.bpm.getPage(curr.nextPage);
      this.bpm.unpinPage(curr.id);
      curr = next;
    }
    return curr;
  }

  private async findLeftmostLeaf(): Promise<Page> {
    let curr = await this.bpm.getPage(this.rootPageId);
    while (curr.type === PageType.BTREE_INTERNAL) {
      const record = curr.getRecord(0);
      const childId = record ? childOf(record) : curr.nextPage;
      const next = await this.bpm.getPage(childId);
      this.bpm.unpinPage(curr.id);
      curr = next;
    }
    return curr;
  }

  /**
   * Child to descend into: the first separator greater than key, else the rightmost child
   */
  private findChildPage(page: Page, key: BTreeKey): number {
    let low = 0;
    let high = page.itemCount;
    while (low < high) {
      const mid = (low + high) >> 1;
      const raw = page.getRecord(mid)!;
      if (compareKeys(key, readKey(raw.subarray(4))) < 0) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    return low < page.itemCount ? childOf(page.getRecord(low)!) : page.nextPage;
  }

  private binarySearchLeaf(page: Page, key: BTreeKey): { found: boolean; index: number } {
    let low = 0;
    let high = page.itemCount - 1;

    while (low <= high) {
      const mid = (low + high) >> 1;
      const cmp = compareKeys(key, readKey(page.getRecord(mid)!));
      if (cmp === 0) {
        return { found: true, index: mid };
      } else if (cmp < 0) {
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }

    return { found: false, index: low };
  }

  /**
   * Split full leaf node and insert split key into parent (or create new root)
   */
  private async splitLeafWithAncestors(
    leaf: Page,
    ancestors: Page[],
    newCell: Uint8Array,
    insertIndex: number
  ): Promise<void> {
    const cells: Uint8Array[] = [];
    for (let i = 0; i < leaf.itemCount; i++) {
      cells.push(new Uint8Array(leaf.getRecord(i)!));
    }
    cells.splice(insertIndex, 0, newCell);

    const newLeaf = await this.bpm.newPage();
    try {
      const oldNext = leaf.nextPage;
      newLeaf.initHeader(PageType.BTREE_LEAF, oldNext, leaf.id);
      if (oldNext !== 0) {
        const nextLeaf = await this.bpm.getPage(oldNext);
        nextLeaf.prevPage = newLeaf.id;
        this.bpm.unpinPage(nextLeaf.id, true);
      }

      leaf.initHeader(PageType.BTREE_LEAF, newLeaf.id, leaf.prevPage);

      const mid = chooseSplit(cells, insertIndex);
      for (let i = 0; i < mid; i++) mustInsert(leaf, cells[i]);
      for (let i = mid; i < cells.length; i++) mustInsert(newLeaf, cells[i]);

      // Right leaf holds keys >= separator
      await this.insertIntoParent(ancestors, leaf.id, newLeaf.id, separatorCell(readKey(cells[mid])));
    } finally {
      this.bpm.unpinPage(newLeaf.id, true);
    }
  }

  /**
   * Register a split of leftChildId into (leftChildId, rightChildId) at separator
   */
  private async insertIntoParent(
    ancestors: Page[],
    leftChildId: number,
    rightChildId: number,
    separator: Uint8Array
  ): Promise<void> {
    if (ancestors.length === 0) {
      const newRoot = await this.bpm.newPage();
      newRoot.initHeader(PageType.BTREE_INTERNAL, rightChildId);
      mustInsert(newRoot, this.internalRecord(leftChildId, separator));
      this.rootPageId = newRoot.id;
      this.bpm.unpinPage(newRoot.id, true);
      return;
    }

    const parent = ancestors[ancestors.length - 1];
    const sepKey = readKey(separator);

    // Position of the first separator greater than the new one
    let insertIndex = parent.itemCount;
    for (let i = 0; i < parent.itemCount; i++) {
      if (compareKeys(sepKey, readKey(parent.getRecord(i)!.subarray(4))) < 0) {
        insertIndex = i;
        break;
      }
    }

    // Whatever pointed at the split child (the next separator or the rightmost
    // pointer) now covers only keys >= separator, which live in the right child.
    if (insertIndex === parent.itemCount) {
      parent.nextPage = rightChildId;
    } else {
      setChild(parent.getRecord(insertIndex)!, rightChildId);
    }
    parent.isDirty = true;

    const record = this.internalRecord(leftChildId, separator);
    if (parent.insertRecordAt(insertIndex, record)) {
      return;
    }

    // Parent is full: split it and push the middle separator up
    const records: Uint8Array[] = [];
    for (let i = 0; i < parent.itemCount; i++) {
      records.push(new Uint8Array(parent.getRecord(i)!));
    }
    records.splice(insertIndex, 0, record);

    const mid = chooseSplit(records, insertIndex, true);
    const midRecord = records[mid];

    const newInternal = await this.bpm.newPage();
    try {
      newInternal.initHeader(PageType.BTREE_INTERNAL, parent.nextPage);
      parent.initHeader(PageType.BTREE_INTERNAL, childOf(midRecord));
      for (let i = 0; i < mid; i++) mustInsert(parent, records[i]);
      for (let i = mid + 1; i < records.length; i++) mustInsert(newInternal, records[i]);

      await this.insertIntoParent(ancestors.slice(0, -1), parent.id, newInternal.id, midRecord.slice(4));
    } finally {
      this.bpm.unpinPage(newInternal.id, true);
    }
  }

  private internalRecord(childId: number, separator: Uint8Array): Uint8Array {
    const record = new Uint8Array(4 + separator.byteLength);
    setChild(record, childId);
    record.set(separator, 4);
    return record;
  }
}
