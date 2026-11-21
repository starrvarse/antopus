// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import { Page } from './page.js';
import { PageType, PAGE_SIZE } from './constants.js';
import { MemoryVFS, FileVFS } from './vfs.js';
import { BufferPoolManager } from './buffer_pool.js';
import * as fs from 'node:fs';

describe('Slotted Page Engine', () => {
  test('initializes empty leaf page with correct free space', () => {
    const page = new Page(1);
    assert.strictEqual(page.id, 1);
    assert.strictEqual(page.type, PageType.BTREE_LEAF);
    assert.strictEqual(page.itemCount, 0);
    assert.strictEqual(page.freeSpacePointer, PAGE_SIZE);
    // 4096 - 16 header - 4 for new slot = 4076 bytes
    assert.strictEqual(page.availableSpace, 4076);
  });

  test('inserts and retrieves multiple variable-length records', () => {
    const page = new Page(1);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const rec1 = encoder.encode('Hello World!');
    const rec2 = encoder.encode('Second record with more data...');
    const rec3 = encoder.encode(JSON.stringify({ user: 'Alice', age: 30 }));

    const slot0 = page.insertRecord(rec1);
    const slot1 = page.insertRecord(rec2);
    const slot2 = page.insertRecord(rec3);

    assert.strictEqual(slot0, 0);
    assert.strictEqual(slot1, 1);
    assert.strictEqual(slot2, 2);
    assert.strictEqual(page.itemCount, 3);

    assert.strictEqual(decoder.decode(page.getRecord(0)!), 'Hello World!');
    assert.strictEqual(decoder.decode(page.getRecord(1)!), 'Second record with more data...');
    assert.deepStrictEqual(JSON.parse(decoder.decode(page.getRecord(2)!)), { user: 'Alice', age: 30 });
  });

  test('deletes record and shifts slot directory properly', () => {
    const page = new Page(1);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    page.insertRecord(encoder.encode('Item 0'));
    page.insertRecord(encoder.encode('Item 1'));
    page.insertRecord(encoder.encode('Item 2'));

    assert.strictEqual(page.itemCount, 3);

    // Delete Item 1
    const success = page.deleteRecord(1);
    assert.strictEqual(success, true);
    assert.strictEqual(page.itemCount, 2);

    assert.strictEqual(decoder.decode(page.getRecord(0)!), 'Item 0');
    assert.strictEqual(decoder.decode(page.getRecord(1)!), 'Item 2');
  });
});

describe('Buffer Pool Manager', () => {
  test('caches pages in memory and flushes to VFS', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs, { capacity: 2 });

    const p0 = await bpm.newPage();
    const encoder = new TextEncoder();
    p0.insertRecord(encoder.encode('Persisted Record on Page 0'));
    bpm.unpinPage(p0.id, true);

    const p1 = await bpm.newPage();
    p1.insertRecord(encoder.encode('Record on Page 1'));
    bpm.unpinPage(p1.id, true);

    // This should trigger LRU eviction of p0
    const p2 = await bpm.newPage();
    bpm.unpinPage(p2.id, false);

    assert.strictEqual(bpm.cachedPageCount, 2);

    // Re-fetch p0 from VFS
    const reloadedP0 = await bpm.getPage(p0.id);
    const decoder = new TextDecoder();
    assert.strictEqual(decoder.decode(reloadedP0.getRecord(0)!), 'Persisted Record on Page 0');
    bpm.unpinPage(reloadedP0.id);
  });
});
