// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { Hnsw, quantizeUnit, type HnswNode, type HnswStorage, type StoredVector } from './hnsw.js';

/** A seeded random generator, so the tests are the same every run */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomUnit(dims: number, rand: () => number): Float32Array {
  const v = new Float32Array(dims);
  let n = 0;
  for (let i = 0; i < dims; i++) {
    // Roughly normal values (sum of uniforms), so directions are spread evenly
    v[i] = rand() + rand() + rand() - 1.5;
    n += v[i] * v[i];
  }
  n = Math.sqrt(n);
  for (let i = 0; i < dims; i++) v[i] /= n;
  return v;
}

function memoryStorage(): HnswStorage & { nodes: Map<string, HnswNode>; vectors: Map<string, StoredVector> } {
  const nodes = new Map<string, HnswNode>();
  const vectors = new Map<string, StoredVector>();
  let entry: { id: string | null; level: number } = { id: null, level: 0 };
  return {
    nodes,
    vectors,
    getNode: id => nodes.get(id) ?? null,
    putNode: async (id, node) => void nodes.set(id, node),
    deleteNode: async id => void nodes.delete(id),
    vector: id => vectors.get(id) ?? null,
    entry: () => entry,
    setEntry: async (id, level) => void (entry = { id, level }),
    findTopNode: async () => {
      let best: { id: string; level: number } | null = null;
      for (const [id, n] of nodes) if (!best || n.level > best.level) best = { id, level: n.level };
      return best;
    },
  };
}

function exactTop(query: Float32Array, all: Map<string, Float32Array>, k: number): string[] {
  const scored = [...all].map(([id, v]) => {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * query[i];
    return { id, s };
  });
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, k).map(x => x.id);
}

async function build(count: number, dims: number, seed: number) {
  const rand = rng(seed);
  const storage = memoryStorage();
  const hnsw = new Hnsw(storage, { m: 16, efConstruction: 100, efSearch: 100 }, rng(seed + 1));
  const all = new Map<string, Float32Array>();
  for (let i = 0; i < count; i++) {
    const v = randomUnit(dims, rand);
    const id = String(i);
    all.set(id, v);
    storage.vectors.set(id, quantizeUnit(v));
    await hnsw.insert(id, v);
  }
  return { storage, hnsw, all, rand };
}

async function recall(hnsw: Hnsw, all: Map<string, Float32Array>, rand: () => number, dims: number, queries: number, k: number): Promise<number> {
  let hit = 0;
  for (let q = 0; q < queries; q++) {
    const query = randomUnit(dims, rand);
    const truth = new Set(exactTop(query, all, k));
    const found = await hnsw.search(query, k);
    for (const f of found) if (truth.has(f.id)) hit++;
  }
  return hit / (queries * k);
}

describe('HNSW', () => {
  test('recall@10 is at least 0.9 against exact search on 3 000 random vectors', async () => {
    const { hnsw, all, rand } = await build(3000, 32, 7);
    const r = await recall(hnsw, all, rand, 32, 100, 10);
    assert.ok(r >= 0.9, `recall ${r}`);
    console.log(`# HNSW recall@10 on 3 000 vectors: ${r}`);
  });

  test('every node keeps at most 2M links on layer 0 and M above; links point at live nodes', async () => {
    const { storage } = await build(800, 16, 3);
    for (const [id, node] of storage.nodes) {
      assert.ok(node.links[0].length <= 32, `${id} has ${node.links[0].length} links`);
      for (let l = 1; l <= node.level; l++) assert.ok(node.links[l].length <= 16);
      for (const layer of node.links) for (const other of layer) assert.ok(storage.nodes.has(other) && other !== id);
    }
  });

  test('deletes: removed nodes are never returned, recall stays high, the entry node moves', async () => {
    const { storage, hnsw, all, rand } = await build(2000, 24, 11);
    // Remove a third of the nodes, including the entry node
    const entry = storage.entry().id!;
    const removed = [entry, ...[...all.keys()].filter((_, i) => i % 3 === 0 && String(i) !== entry)];
    for (const id of removed) {
      assert.strictEqual(await hnsw.remove(id), true);
      storage.vectors.delete(id);
      all.delete(id);
    }
    assert.strictEqual(await hnsw.remove(entry), false);
    assert.notStrictEqual(storage.entry().id, entry);
    assert.ok(storage.nodes.has(storage.entry().id!));
    const gone = new Set(removed);
    for (let q = 0; q < 20; q++) for (const f of await hnsw.search(randomUnit(24, rand), 10)) assert.ok(!gone.has(f.id));
    const r = await recall(hnsw, all, rand, 24, 60, 10);
    assert.ok(r >= 0.88, `recall after deletes ${r}`);
  });

  test('removing every node empties the graph; inserting again works', async () => {
    const { storage, hnsw, all, rand } = await build(50, 8, 5);
    for (const id of [...all.keys()]) {
      await hnsw.remove(id);
      storage.vectors.delete(id);
    }
    assert.strictEqual(storage.entry().id, null);
    assert.deepStrictEqual(await hnsw.search(randomUnit(8, rand), 5), []);
    const v = randomUnit(8, rand);
    storage.vectors.set('x', quantizeUnit(v));
    await hnsw.insert('x', v);
    assert.deepStrictEqual((await hnsw.search(v, 1)).map(f => f.id), ['x']);
  });

  test('a filter keeps only allowed nodes', async () => {
    const { hnsw, rand } = await build(500, 16, 9);
    const found = await hnsw.search(randomUnit(16, rand), 10, { ef: 200, allow: id => Number(id) % 2 === 0 });
    assert.ok(found.length > 0);
    for (const f of found) assert.strictEqual(Number(f.id) % 2, 0);
  });

  test('bad parameters are refused', () => {
    assert.throws(() => new Hnsw(memoryStorage(), { m: 1 }), /hnsw.m/);
    assert.throws(() => new Hnsw(memoryStorage(), { efSearch: 0 }), /hnsw.efSearch/);
  });
});
