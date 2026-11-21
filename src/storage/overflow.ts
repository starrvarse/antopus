// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { BufferPoolManager } from './buffer_pool.js';
import { Page } from './page.js';
import { PAGE_HEADER_SIZE, PAGE_SIZE, PageType } from './constants.js';

/**
 * Overflow chains store values too large for a B+ Tree cell.
 *
 * Each overflow page uses the standard page header with:
 * [0..0]   PageType.OVERFLOW
 * [6..9]   next overflow page in the chain (0 = last)
 * [14..15] uint16: number of payload bytes in this page
 * [16..]   payload bytes
 */
export const OVERFLOW_CHUNK_SIZE = PAGE_SIZE - PAGE_HEADER_SIZE;
const CHUNK_LEN_OFFSET = 14;

/**
 * Write data across a chain of overflow pages and return the first page id
 */
export async function writeOverflowChain(bpm: BufferPoolManager, data: Uint8Array): Promise<number> {
  let firstPageId = 0;
  let prev: Page | null = null;
  let offset = 0;

  do {
    const page = await bpm.newPage();
    page.initHeader(PageType.OVERFLOW);
    const len = Math.min(OVERFLOW_CHUNK_SIZE, data.byteLength - offset);
    page.buffer.set(data.subarray(offset, offset + len), PAGE_HEADER_SIZE);
    page.view.setUint16(CHUNK_LEN_OFFSET, len, true);
    offset += len;

    if (prev) {
      prev.nextPage = page.id;
      bpm.unpinPage(prev.id, true);
    } else {
      firstPageId = page.id;
    }
    prev = page;
  } while (offset < data.byteLength);

  bpm.unpinPage(prev!.id, true);
  return firstPageId;
}

/**
 * Reassemble a value of totalLength bytes from its overflow chain
 */
export async function readOverflowChain(
  bpm: BufferPoolManager,
  firstPageId: number,
  totalLength: number
): Promise<Uint8Array> {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  let pageId = firstPageId;

  while (offset < totalLength) {
    if (pageId === 0) {
      throw new Error(`Overflow chain starting at page ${firstPageId} is truncated (${offset}/${totalLength} bytes)`);
    }
    const page = await bpm.getPage(pageId);
    if (page.type !== PageType.OVERFLOW) {
      bpm.unpinPage(pageId);
      throw new Error(`Page ${pageId} is not an overflow page`);
    }
    const len = Math.min(page.view.getUint16(CHUNK_LEN_OFFSET, true), totalLength - offset);
    out.set(page.buffer.subarray(PAGE_HEADER_SIZE, PAGE_HEADER_SIZE + len), offset);
    offset += len;
    const next = page.nextPage;
    bpm.unpinPage(pageId);
    pageId = next;
  }

  return out;
}

/**
 * Return every page of an overflow chain to the free list
 */
export async function freeOverflowChain(bpm: BufferPoolManager, firstPageId: number): Promise<void> {
  let pageId = firstPageId;
  while (pageId !== 0) {
    const page = await bpm.getPage(pageId);
    if (page.type !== PageType.OVERFLOW) {
      bpm.unpinPage(pageId);
      return;
    }
    const next = page.nextPage;
    bpm.unpinPage(pageId);
    await bpm.freePage(pageId);
    pageId = next;
  }
}
