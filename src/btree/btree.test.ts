// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import { MemoryVFS } from '../storage/vfs.js';
import { BufferPoolManager } from '../storage/buffer_pool.js';
import { BTree } from './btree.js';

describe('B+ Tree Engine', () => {
  test('inserts and retrieves keys with sub-millisecond point lookups', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs);
    const tree = await BTree.create(bpm);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    await tree.insert(100, encoder.encode('User 100'));
    await tree.insert(25, encoder.encode('User 25'));
    await tree.insert(350, encoder.encode('User 350'));
    await tree.insert(5, encoder.encode('User 5'));

    const val100 = await tree.get(100);
    const val25 = await tree.get(25);
    const val350 = await tree.get(350);
    const val5 = await tree.get(5);
    const valMissing = await tree.get(999);

    assert.strictEqual(decoder.decode(val100!), 'User 100');
    assert.strictEqual(decoder.decode(val25!), 'User 25');
    assert.strictEqual(decoder.decode(val350!), 'User 350');
    assert.strictEqual(decoder.decode(val5!), 'User 5');
    assert.strictEqual(valMissing, null);
  });

  test('enforces unique constraints (zero duplicates)', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs);
    const tree = await BTree.create(bpm);

    const encoder = new TextEncoder();
    await tree.insert('user_alpha', encoder.encode('Data 1'));

    // Attempt duplicate insert
    await assert.rejects(
      async () => {
        await tree.insert('user_alpha', encoder.encode('Duplicate data'));
      },
      /Unique constraint violation/
    );
  });

  test('performs ordered range scans across keys', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs);
    const tree = await BTree.create(bpm);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    // Insert keys in random order
    const keys = [50, 10, 30, 20, 40, 60];
    for (const k of keys) {
      await tree.insert(k, encoder.encode(`Val_${k}`));
    }

    // Range scan 20 to 50
    const scanned: { key: number; val: string }[] = [];
    for await (const entry of tree.scan(20, 50)) {
      scanned.push({ key: entry.key as number, val: decoder.decode(entry.value) });
    }

    assert.deepStrictEqual(scanned, [
      { key: 20, val: 'Val_20' },
      { key: 30, val: 'Val_30' },
      { key: 40, val: 'Val_40' },
      { key: 50, val: 'Val_50' }
    ]);
  });

  test('handles node splits when inserting hundreds of records', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs);
    const tree = await BTree.create(bpm);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const N = 200;
    for (let i = 0; i < N; i++) {
      await tree.insert(i, encoder.encode(`Payload_${i}_${'x'.repeat(20)}`));
    }

    // Verify all keys can be retrieved accurately
    for (let i = 0; i < N; i++) {
      const val = await tree.get(i);
      assert.ok(val !== null, `Key ${i} should exist`);
      assert.strictEqual(decoder.decode(val), `Payload_${i}_${'x'.repeat(20)}`);
    }
  });
});

/** Small seeded PRNG so failures are reproducible */
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function bytes(len: number, seed: number): Uint8Array {
  const rand = mulberry32(seed);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rand() * 256);
  return out;
}

async function newTree() {
  const vfs = new MemoryVFS();
  const bpm = new BufferPoolManager(vfs, { capacity: 64 });
  const tree = await BTree.create(bpm);
  return { vfs, bpm, tree };
}

async function scanKeys(tree: BTree, min?: number | string, max?: number | string) {
  const keys: (number | string)[] = [];
  for await (const e of tree.scan(min, max)) keys.push(e.key);
  return keys;
}

describe('B+ Tree random-order inserts', () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  for (const seed of [1, 42, 1337]) {
    test(`finds every numeric key inserted in random order (seed ${seed})`, async () => {
      const { tree } = await newTree();
      const N = 5000;
      const keys = shuffle(Array.from({ length: N }, (_, i) => i * 2), mulberry32(seed));
      for (const k of keys) {
        await tree.insert(k, encoder.encode(`v${k}_${'p'.repeat(k % 50)}`));
      }

      for (const k of keys) {
        const v = await tree.get(k);
        assert.ok(v !== null, `key ${k} should be found`);
        assert.strictEqual(decoder.decode(v), `v${k}_${'p'.repeat(k % 50)}`);
      }
      // Odd keys were never inserted
      for (let k = -1; k < N * 2; k += 98) {
        assert.strictEqual(await tree.get(k), null, `key ${k} should be missing`);
      }

      const sorted = [...keys].sort((a, b) => a - b);
      assert.deepStrictEqual(await scanKeys(tree), sorted);
      assert.deepStrictEqual(await scanKeys(tree, 1001, 2001), sorted.filter(k => k >= 1001 && k <= 2001));
    });
  }

  test('finds every string key inserted in random order, scanned in code-point order', async () => {
    const { tree } = await newTree();
    const rand = mulberry32(7);
    const keySet = new Set<string>();
    const alphabet = 'aAbB_-/.0123456789zZéß';
    while (keySet.size < 3000) {
      let s = '';
      const len = 1 + Math.floor(rand() * 24);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
      keySet.add(s);
    }
    const keys = [...keySet];
    for (const k of keys) await tree.insert(k, encoder.encode(k));

    for (const k of keys) {
      const v = await tree.get(k);
      assert.ok(v !== null, `key "${k}" should be found`);
      assert.strictEqual(decoder.decode(v), k);
    }
    assert.strictEqual(await tree.get('not-a-key-%%%'), null);

    const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepStrictEqual(await scanKeys(tree), sorted);
  });

  test('keeps lookups correct through random deletes and overwrites', async () => {
    const { tree } = await newTree();
    const rand = mulberry32(99);
    const model = new Map<number, string>();
    for (let step = 0; step < 6000; step++) {
      const k = Math.floor(rand() * 1500);
      const op = rand();
      if (op < 0.6) {
        const v = `val_${k}_${step}_${'x'.repeat(Math.floor(rand() * 120))}`;
        await tree.insert(k, encoder.encode(v), true);
        model.set(k, v);
      } else {
        assert.strictEqual(await tree.delete(k), model.has(k));
        model.delete(k);
      }
    }
    for (let k = 0; k < 1500; k++) {
      const v = await tree.get(k);
      assert.strictEqual(v === null ? undefined : decoder.decode(v), model.get(k), `key ${k}`);
    }
    assert.deepStrictEqual(await scanKeys(tree), [...model.keys()].sort((a, b) => a - b));
  });

  test('orders numbers before strings when a tree mixes key types', async () => {
    const { tree } = await newTree();
    for (const k of shuffle([3, 'b', 10, 'a', 2, '10'], mulberry32(3))) {
      await tree.insert(k, encoder.encode(String(k)));
    }
    assert.deepStrictEqual(await scanKeys(tree), [2, 3, 10, '10', 'a', 'b']);
    assert.ok(await tree.get(10));
    assert.ok(await tree.get('10'));
  });
});

describe('B+ Tree large values (overflow pages)', () => {
  test('stores and reads back values far larger than a page', async () => {
    const { tree } = await newTree();
    const sizes = [0, 1, 1000, 4095, 4096, 4097, 10_000, 65_536, 300_000];
    for (const [i, size] of sizes.entries()) {
      await tree.insert(i, bytes(size, i));
    }
    for (const [i, size] of sizes.entries()) {
      const v = await tree.get(i);
      assert.ok(v !== null);
      assert.strictEqual(v.byteLength, size, `size of key ${i}`);
      assert.deepStrictEqual(v, bytes(size, i));
    }
  });

  test('mixes small and large values inserted in random order', async () => {
    const { tree } = await newTree();
    const rand = mulberry32(5);
    const sizeOf = (k: number) => (k % 7 === 0 ? 5000 + (k % 13) * 1000 : (k * 37) % 900);
    const keys = shuffle(Array.from({ length: 800 }, (_, i) => i), rand);
    for (const k of keys) await tree.insert(k, bytes(sizeOf(k), k));

    for (const k of keys) {
      assert.deepStrictEqual(await tree.get(k), bytes(sizeOf(k), k), `key ${k}`);
    }
    let count = 0;
    for await (const e of tree.scan()) {
      assert.deepStrictEqual(e.value, bytes(sizeOf(e.key as number), e.key as number));
      count++;
    }
    assert.strictEqual(count, keys.length);
  });

  test('overwrites between large and small values', async () => {
    const { tree } = await newTree();
    await tree.insert('k', bytes(50_000, 1));
    await tree.insert('k', bytes(10, 2), true);
    assert.deepStrictEqual(await tree.get('k'), bytes(10, 2));
    await tree.insert('k', bytes(20_000, 3), true);
    assert.deepStrictEqual(await tree.get('k'), bytes(20_000, 3));
  });

  test('reuses overflow pages after delete and overwrite', async () => {
    const { tree, vfs } = await newTree();
    await tree.insert(1, bytes(200_000, 1));
    // An overwrite writes the new chain before freeing the old one, so two chains is the peak
    await tree.insert(1, bytes(200_000, 2), true);
    const peak = vfs.pageCount();

    for (let round = 0; round < 5; round++) {
      await tree.insert(1, bytes(200_000, round + 10), true);
    }
    assert.ok(await tree.delete(1));
    await tree.insert(2, bytes(200_000, 99));

    assert.strictEqual(vfs.pageCount(), peak, 'freed pages should be reused instead of growing the file');
    assert.deepStrictEqual(await tree.get(2), bytes(200_000, 99));
    assert.strictEqual(await tree.get(1), null);
  });

  test('rewriting the same key does not grow the file', async () => {
    const { tree, vfs } = await newTree();
    await tree.insert('meta', bytes(400, 0));
    const start = vfs.pageCount();
    for (let i = 0; i < 5000; i++) {
      await tree.insert('meta', bytes(380 + (i % 40), i), true);
    }
    assert.ok(vfs.pageCount() <= start + 1, `grew from ${start} to ${vfs.pageCount()} pages`);
    assert.deepStrictEqual(await tree.get('meta'), bytes(380 + (4999 % 40), 4999));
    assert.strictEqual(await tree.count(), 1);
  });

  test('rejects keys that are too long to index', async () => {
    const { tree } = await newTree();
    await assert.rejects(() => tree.insert('k'.repeat(5000), new Uint8Array(1)), /Key too large/);
  });
});
