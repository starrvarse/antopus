// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { PAGE_SIZE, PAGE_HEADER_SIZE, PageType } from './constants.js';

export interface PageHeader {
  type: PageType;
  flags: number;
  itemCount: number;
  freeSpacePointer: number; // Offset to start of lowest record
  nextPage: number;
  prevPage: number;
}

/**
 * Slotted-Page implementation for high-speed variable-length record management.
 * Zero-allocation wherever possible via direct DataView manipulation.
 */
export class Page {
  public readonly id: number;
  public readonly buffer: Uint8Array;
  public readonly view: DataView;
  public pinCount: number = 0;
  /** Called on every modification, so the buffer pool knows which pages a transaction touched */
  public onDirty: ((page: Page) => void) | null = null;
  private dirty = false;

  get isDirty(): boolean {
    return this.dirty;
  }

  set isDirty(value: boolean) {
    this.dirty = value;
    if (value && this.onDirty) this.onDirty(this);
  }

  constructor(id: number, buffer?: Uint8Array) {
    this.id = id;
    if (buffer) {
      this.buffer = buffer;
    } else {
      this.buffer = new Uint8Array(PAGE_SIZE);
      // Initialize empty leaf page by default
      this.initHeader(PageType.BTREE_LEAF);
    }
    this.view = new DataView(this.buffer.buffer, this.buffer.byteOffset, PAGE_SIZE);
  }

  initHeader(type: PageType, nextPage = 0, prevPage = 0): void {
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, PAGE_SIZE);
    view.setUint8(0, type);                     // type
    view.setUint8(1, 0);                        // flags
    view.setUint16(2, 0, true);                 // itemCount = 0
    view.setUint16(4, PAGE_SIZE, true);         // freeSpacePointer = 4096 (bottom of page)
    view.setUint32(6, nextPage, true);          // nextPage
    view.setUint32(10, prevPage, true);         // prevPage
    view.setUint16(14, 0, true);                // reserved
    this.isDirty = true;
  }

  get type(): PageType {
    return this.view.getUint8(0);
  }

  set type(t: PageType) {
    this.view.setUint8(0, t);
    this.isDirty = true;
  }

  get itemCount(): number {
    return this.view.getUint16(2, true);
  }

  private set itemCount(count: number) {
    this.view.setUint16(2, count, true);
    this.isDirty = true;
  }

  get freeSpacePointer(): number {
    return this.view.getUint16(4, true);
  }

  private set freeSpacePointer(ptr: number) {
    this.view.setUint16(4, ptr, true);
    this.isDirty = true;
  }

  get nextPage(): number {
    return this.view.getUint32(6, true);
  }

  set nextPage(p: number) {
    this.view.setUint32(6, p, true);
    this.isDirty = true;
  }

  get prevPage(): number {
    return this.view.getUint32(10, true);
  }

  set prevPage(p: number) {
    this.view.setUint32(10, p, true);
    this.isDirty = true;
  }

  /**
   * Available continuous free space between slot array and lowest record payload
   */
  get availableSpace(): number {
    const slotArrayEnd = PAGE_HEADER_SIZE + (this.itemCount * 4);
    const space = this.freeSpacePointer - slotArrayEnd;
    return space > 4 ? space - 4 : 0; // 4 bytes needed for the new slot entry
  }

  /**
   * Insert a record payload into the slotted page
   * @returns slot index, or -1 if not enough space
   */
  insertRecord(data: Uint8Array): number {
    const len = data.byteLength;
    const required = len + 4; // payload + 4 bytes slot directory entry

    if (this.availableSpace < required) {
      return -1; // Page full
    }

    const slotIndex = this.itemCount;
    const newRecordOffset = this.freeSpacePointer - len;

    // Copy payload to the bottom of the page
    this.buffer.set(data, newRecordOffset);

    // Write slot entry: [offset: uint16, length: uint16]
    const slotOffset = PAGE_HEADER_SIZE + (slotIndex * 4);
    this.view.setUint16(slotOffset, newRecordOffset, true);
    this.view.setUint16(slotOffset + 2, len, true);

    this.freeSpacePointer = newRecordOffset;
    this.itemCount = slotIndex + 1;
    this.isDirty = true;

    return slotIndex;
  }

  /**
   * Insert record at a specific slot index, shifting subsequent slots
   * (useful for maintaining sorted order in B+ Tree nodes)
   */
  insertRecordAt(slotIndex: number, data: Uint8Array): boolean {
    const len = data.byteLength;
    const required = len + 4;

    if (this.availableSpace < required) {
      return false;
    }

    const count = this.itemCount;
    if (slotIndex < 0 || slotIndex > count) {
      return false;
    }

    const newRecordOffset = this.freeSpacePointer - len;
    this.buffer.set(data, newRecordOffset);

    // Shift slot pointers to the right to make room for new slot
    for (let i = count - 1; i >= slotIndex; i--) {
      const srcOffset = PAGE_HEADER_SIZE + (i * 4);
      const dstOffset = PAGE_HEADER_SIZE + ((i + 1) * 4);
      const off = this.view.getUint16(srcOffset, true);
      const l = this.view.getUint16(srcOffset + 2, true);
      this.view.setUint16(dstOffset, off, true);
      this.view.setUint16(dstOffset + 2, l, true);
    }

    // Set target slot
    const targetSlotOffset = PAGE_HEADER_SIZE + (slotIndex * 4);
    this.view.setUint16(targetSlotOffset, newRecordOffset, true);
    this.view.setUint16(targetSlotOffset + 2, len, true);

    this.freeSpacePointer = newRecordOffset;
    this.itemCount = count + 1;
    this.isDirty = true;

    return true;
  }

  /**
   * Read raw record data by slot index without allocation (returns Uint8Array subarray)
   */
  getRecord(slotIndex: number): Uint8Array | null {
    if (slotIndex < 0 || slotIndex >= this.itemCount) {
      return null;
    }
    const slotOffset = PAGE_HEADER_SIZE + (slotIndex * 4);
    const offset = this.view.getUint16(slotOffset, true);
    const length = this.view.getUint16(slotOffset + 2, true);

    if (offset === 0 && length === 0) {
      return null; // Deleted slot
    }

    return this.buffer.subarray(offset, offset + length);
  }

  /**
   * Whether a record of this size would fit once space left behind by deleted or replaced
   * records is reclaimed with compact()
   */
  fitsAfterCompact(len: number): boolean {
    let live = 0;
    for (let i = 0; i < this.itemCount; i++) {
      live += this.view.getUint16(PAGE_HEADER_SIZE + i * 4 + 2, true);
    }
    // Mirrors availableSpace/insertRecord: slots for existing records + the new one, plus the 4-byte margin
    return PAGE_SIZE - live - (PAGE_HEADER_SIZE + this.itemCount * 4) - 4 >= len + 4;
  }

  /**
   * Rewrite the records contiguously, reclaiming space left by deleted or replaced records
   */
  compact(): void {
    const records: Uint8Array[] = [];
    for (let i = 0; i < this.itemCount; i++) {
      records.push(new Uint8Array(this.getRecord(i) ?? new Uint8Array(0)));
    }
    this.initHeader(this.type, this.nextPage, this.prevPage);
    for (const record of records) {
      this.insertRecord(record);
    }
  }

  /**
   * Mark a slot as deleted
   */
  deleteRecord(slotIndex: number): boolean {
    if (slotIndex < 0 || slotIndex >= this.itemCount) {
      return false;
    }

    // Shift slot pointers left
    const count = this.itemCount;
    for (let i = slotIndex; i < count - 1; i++) {
      const nextOffset = PAGE_HEADER_SIZE + ((i + 1) * 4);
      const currOffset = PAGE_HEADER_SIZE + (i * 4);
      const off = this.view.getUint16(nextOffset, true);
      const l = this.view.getUint16(nextOffset + 2, true);
      this.view.setUint16(currOffset, off, true);
      this.view.setUint16(currOffset + 2, l, true);
    }

    this.itemCount = count - 1;
    this.isDirty = true;
    return true;
  }
}
