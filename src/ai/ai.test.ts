// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, after } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-ai-'));
process.env.ANTOPUS_HOME = path.join(tmp, 'home');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { antopus, Antopus, AiError, OrmError } = await import('../index.js');

/** Meaning, for tests: words of one topic share a direction */
const TOPICS: Record<string, number> = {
  car: 0, cars: 0, automobile: 0, vehicle: 0, engine: 0, engines: 0, racing: 0,
  pasta: 1, pizza: 1, food: 1, cooking: 1, recipe: 1, recipes: 1, kitchen: 1,
  garden: 2, tomato: 2, tomatoes: 2, plant: 2, plants: 2, flowers: 2,
};

function topicVector(text: string, dims = 8): number[] {
  const v = new Array(dims).fill(0.01);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) if (w in TOPICS) v[TOPICS[w]] += 1;
  return v;
}

interface Fake {
  (texts: string[]): Promise<number[][]>;
  model: string;
  dims: number;
  calls: { texts: string[]; inTransaction: boolean }[];
  failures: number;
  db: { inTransaction: boolean } | null;
}

function fakeEmbedder(model = 'fake:topics', dims = 8): Fake {
  const fn = (async (texts: string[]) => {
    fn.calls.push({ texts, inTransaction: fn.db?.inTransaction ?? false });
    if (fn.failures > 0) {
      fn.failures--;
      throw new Error('fake provider is down');
    }
    return texts.map(t => topicVector(t, dims));
  }) as Fake;
  fn.model = model;
  fn.dims = dims;
  fn.calls = [];
  fn.failures = 0;
  fn.db = null;
  return fn;
}

async function until(check: () => Promise<boolean>, ms = 5000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const schema = {
  Post: { title: 'string search', body: 'text? embed', views: 'int = 0' },
} as const;

let fileNo = 0;
const file = () => path.join(tmp, `ai-${++fileNo}.arifdb`);

describe('AI: automatic embedding of ORM fields', () => {
  test('vectors are made before the write takes the lock and saved with the row', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed } });
    embed.db = db.$db;
    await db.post.add({ title: 'Wheels', body: 'An automobile with a racing engine' });
    await db.post.addMany([{ title: 'Dinner', body: 'Pasta recipes from the kitchen' }, { title: 'Spring', body: 'Planting tomatoes in the garden' }]);
    assert.ok(embed.calls.length >= 2);
    assert.ok(embed.calls.every(c => !c.inTransaction), 'the embedder was called while a transaction held the lock');
    const status = await db.ai.status();
    assert.strictEqual(status.indexes.length, 1);
    assert.deepStrictEqual([status.indexes[0].name, status.indexes[0].vectors, status.indexes[0].pending, status.indexes[0].model, status.indexes[0].dims], ['orm:Post.body', 3, 0, 'fake:topics', 8]);
    // Meaning: "vehicle" is not a word of any post
    const semantic = await db.post.search('vehicle', { mode: 'semantic' });
    assert.strictEqual(semantic[0].title, 'Wheels');
    assert.ok(semantic[0]._score > 0.9);
    assert.strictEqual((await db.post.search('vehicle', { mode: 'text' })).length, 0);
    // Hybrid is the default for models with embed fields
    const hybrid = await db.post.search('pizza');
    assert.strictEqual(hybrid[0].title, 'Dinner');
    await db.close();
  });

  test('updates replace the vector, removals drop it; unchanged text is not embedded again', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed } });
    const p = await db.post.add({ title: 'A', body: 'tomato garden' });
    await db.post.add({ title: 'B', body: 'racing cars' });
    const before = embed.calls.length;
    await db.post.set(p.id, { views: 5 });
    assert.strictEqual(embed.calls.length, before, 'a change that keeps the text needs no embedding');
    await db.post.set(p.id, { body: 'pizza kitchen' });
    assert.strictEqual((await db.post.search('food', { mode: 'semantic', limit: 1 }))[0].title, 'A');
    await db.post.set(p.id, { body: null });
    assert.strictEqual((await db.ai.status()).indexes[0].vectors, 1);
    await db.post.remove({ title: 'B' });
    assert.strictEqual((await db.ai.status()).indexes[0].vectors, 0);
    await db.close();
  });

  test('filters, limits and row-level security apply to semantic and hybrid search', async () => {
    const db = antopus(':memory:', { Doc: { tenant: 'int', body: 'text embed' } }, { ai: { embed: fakeEmbedder() } });
    await db.doc.addMany([
      { tenant: 1, body: 'car engine' },
      { tenant: 2, body: 'automobile racing' },
      { tenant: 1, body: 'garden flowers' },
    ]);
    db.$db.policy('Doc', { for: ['SELECT'], using: (ctx: any, row: any) => row.tenant === ctx?.tenant });
    const t1 = await db.as({ tenant: 1 }).doc.search('vehicle', { mode: 'semantic' });
    assert.deepStrictEqual(t1.map(d => d.body), ['car engine', 'garden flowers']);
    const t2 = await db.as({ tenant: 2 }).doc.search('vehicle');
    assert.deepStrictEqual(t2.map(d => d.body), ['automobile racing']);
    const filtered = await db.as({ tenant: 1 }).doc.search('vehicle', { mode: 'semantic', where: { body: { contains: 'garden' } } });
    assert.deepStrictEqual(filtered.map(d => d.body), ['garden flowers']);
    assert.strictEqual((await db.as({ tenant: 1 }).doc.search('vehicle', { mode: 'semantic', limit: 1 })).length, 1);
    assert.strictEqual((await db.as({ tenant: 1 }).doc.search('vehicle', { mode: 'semantic', limit: 1, skip: 1 }))[0].body, 'garden flowers');
    await db.close();
  });

  test('an encrypted field cannot be embedded (refused when the schema is read)', async () => {
    const db = antopus(':memory:', { Secret: { note: 'text encrypted embed' } } as any);
    await assert.rejects(db.ready, (err: any) => err instanceof OrmError && err.code === 'SCHEMA' && /cannot be embedded/.test(err.message));
    await db.close();
  });

  test('the default embedder is basic(): semantic search works offline, matching similar wording', async () => {
    const db = antopus(':memory:', schema);
    await db.post.addMany([{ title: 'x', body: 'Racing cars and engines' }, { title: 'y', body: 'Tomato gardening' }]);
    const status = await db.ai.status();
    assert.strictEqual(status.embedder.model, 'basic:v1:256');
    assert.strictEqual(status.indexes[0].vectors, 2);
    assert.strictEqual((await db.post.search('racing car', { mode: 'semantic' }))[0].title, 'x');
    await db.close();
  });

  test('rows written by SQL, and inside a transaction, get their vectors too', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed, retry: { minMs: 10, maxMs: 50 } } });
    embed.db = db.$db;
    await db.ready;
    await db.sql`INSERT INTO Post (title, body, views, createdAt, updatedAt) VALUES (${'sql'}, ${'pizza and pasta'}, ${0}, ${Date.now()}, ${Date.now()})`;
    await db.$tx(async tx => {
      await tx.post.add({ title: 'tx', body: 'garden plants' });
    });
    // Pending first (no network call under the lock), then filled in the background
    await until(async () => (await db.ai.status()).indexes[0].vectors === 2, 5000, 'background embedding');
    assert.ok(embed.calls.every(c => !c.inTransaction));
    assert.strictEqual((await db.post.search('food', { mode: 'semantic', limit: 1 }))[0].title, 'sql');
    await db.close();
  });

  test('semantic search inside a transaction with a remote embedder is refused (no network under the lock)', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed } });
    await db.post.add({ title: 'a', body: 'cars' });
    await assert.rejects(
      db.$tx(tx => tx.post.search('never asked before', { mode: 'semantic' })),
      (err: any) => err instanceof AiError && err.code === 'IN_TRANSACTION'
    );
    // Outside, it works; text mode works anywhere
    assert.strictEqual((await db.post.search('vehicle', { mode: 'semantic' })).length, 1);
    assert.strictEqual((await db.$tx(tx => tx.post.search('cars', { mode: 'text' }))).length, 1);
    await db.close();
  });

  test('a rolled-back write leaves no vector and no pending mark', async () => {
    const db = antopus(':memory:', schema, { ai: { embed: fakeEmbedder() } });
    await db.post.add({ title: 'keep', body: 'cars' });
    await assert.rejects(
      db.$tx(async tx => {
        await tx.post.add({ title: 'gone', body: 'pizza' });
        throw new Error('stop');
      }),
      /stop/
    );
    const s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].vectors, s.pending], [1, 0]);
    assert.deepStrictEqual((await db.post.search('pizza', { mode: 'semantic' })).map(p => p.title), ['keep']);
    await db.close();
  });
});

describe('AI: pending rows, retries, model changes', () => {
  test('a failing embedder never loses the write: the row is pending, reindex() fills it', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed, retry: { minMs: 60_000 } } });
    embed.failures = 1;
    const p = await db.post.add({ title: 'saved', body: 'racing engine' });
    assert.strictEqual((await db.post.get(p.id))?.title, 'saved');
    let s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].vectors, s.pending], [0, 1]);
    assert.match(s.lastError ?? '', /fake provider is down/);
    // Semantic search simply does not find it yet
    assert.deepStrictEqual(await db.post.search('vehicle', { mode: 'semantic' }), []);
    embed.failures = 1;
    await assert.rejects(db.ai.reindex(), /fake provider is down/);
    const r = await db.ai.reindex();
    assert.deepStrictEqual(r, { indexes: 1, embedded: 1, pending: 0 });
    s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].vectors, s.pending, s.lastError], [1, 0, null]);
    await db.close();
  });

  test('the background retry backs off and fills pending rows once the provider is back', async () => {
    const embed = fakeEmbedder();
    const db = antopus(':memory:', schema, { ai: { embed, retry: { minMs: 20, maxMs: 100 } } });
    embed.failures = 3; // the add, then two background attempts
    await db.post.add({ title: 'later', body: 'pasta' });
    await until(async () => (await db.ai.status()).pending === 0, 5000, 'the retry');
    assert.ok(embed.calls.length >= 4);
    assert.strictEqual((await db.post.search('food', { mode: 'semantic' }))[0].title, 'later');
    await db.close();
  });

  test('the pending mark is durable: it survives a restart and is filled then', async () => {
    const f = file();
    const down = fakeEmbedder();
    down.failures = 1000;
    let db = antopus(f, schema, { ai: { embed: down, retry: { minMs: 60_000 } } });
    await db.post.add({ title: 'durable', body: 'tomato plants' });
    assert.strictEqual((await db.ai.status()).pending, 1);
    await db.close();
    const up = fakeEmbedder();
    db = antopus(f, schema, { ai: { embed: up, retry: { minMs: 10 } } });
    await db.ready;
    await until(async () => (await db.ai.status()).pending === 0, 5000, 'pending rows after a restart');
    assert.strictEqual((await db.post.search('garden', { mode: 'semantic' }))[0].title, 'durable');
    await db.close();
  });

  test('another embedding model blocks semantic search with a clear error until reindex(); plain writes go on', async () => {
    const f = file();
    let db = antopus(f, schema, { ai: { embed: fakeEmbedder('fake:v1', 8) } });
    await db.post.addMany([{ title: 'a', body: 'cars' }, { title: 'b', body: 'pizza' }]);
    await db.close();
    const v2 = fakeEmbedder('fake:v2', 16);
    db = antopus(f, schema, { ai: { embed: v2, retry: { minMs: 60_000 } } });
    await assert.rejects(db.post.search('vehicle', { mode: 'semantic' }), (err: any) => err instanceof AiError && err.code === 'MODEL_MISMATCH' && /fake:v1/.test(err.message) && /fake:v2/.test(err.message) && /reindex/.test(err.message));
    await assert.rejects(db.post.search('vehicle'), (err: any) => err.code === 'MODEL_MISMATCH');
    // Text search and writes still work; the new row waits
    assert.strictEqual((await db.post.search('pizza', { mode: 'text' }))[0].title, 'b');
    await db.post.add({ title: 'c', body: 'garden' });
    let s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].blocked, s.indexes[0].pending, v2.calls.length], [true, 1, 0]);
    const r = await db.ai.reindex();
    assert.deepStrictEqual(r, { indexes: 1, embedded: 3, pending: 0 });
    s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].blocked, s.indexes[0].model, s.indexes[0].dims, s.indexes[0].vectors], [false, 'fake:v2', 16, 3]);
    assert.strictEqual((await db.post.search('flowers', { mode: 'semantic', limit: 1 }))[0].title, 'c');
    await db.close();
  });

  test('a vector of the wrong length is refused and the row stays pending', async () => {
    const db = antopus(':memory:', schema, { ai: { embed: Object.assign(async (texts: string[]) => texts.map(t => (t.includes('short') ? [1, 2] : [1, 2, 3])), { model: 'odd', dims: undefined as any }), retry: { minMs: 60_000 } } });
    await db.post.add({ title: 'ok', body: 'normal' });
    await db.post.add({ title: 'bad', body: 'short one' });
    const s = await db.ai.status();
    assert.deepStrictEqual([s.indexes[0].vectors, s.pending], [1, 1]);
    assert.match(s.lastError ?? '', /holds vectors of 3 numbers/);
    await db.close();
  });

  test('the embedding cache keeps vectors of texts seen before (ai.cache)', async () => {
    const embed = fakeEmbedder();
    const db = antopus(file(), schema, { ai: { embed, cache: true } });
    await db.post.add({ title: '1', body: 'same text about cars' });
    const n = embed.calls.reduce((s, c) => s + c.texts.length, 0);
    await db.post.add({ title: '2', body: 'same text about cars' });
    assert.strictEqual(embed.calls.reduce((s, c) => s + c.texts.length, 0), n, 'the second identical text came from the cache');
    assert.ok((await db.$db.getTables()).includes('_antopus_embed_cache'));
    await db.close();
  });

  test('bad ai options are refused', async () => {
    assert.throws(() => new Antopus({ path: ':memory:', ai: 5 as any }), /ai option must be an object/);
    const db = new Antopus({ path: ':memory:', ai: { nope: 1 } as any });
    await assert.rejects(db.ai.status(), /Unknown ai option "nope"/);
    await assert.rejects(new Antopus({ path: ':memory:', ai: { hnsw: 'yes' } as any }).ai.status(), /ai.hnsw/);
    await db.close();
  });
});

describe('AI: graph properties', () => {
  test('indexProperty embeds existing and new records outside the lock; search by words and meaning', async () => {
    const embed = fakeEmbedder();
    const db = new Antopus({ path: ':memory:', ai: { embed } });
    embed.db = db;
    await db.graph.push('Person', { name: 'Ada', bio: 'Builds racing engines', company: { name: 'Acme', bio: 'Pasta factory' } });
    assert.deepStrictEqual(await db.graph.indexProperty('bio'), { name: 'graph:*.bio', created: true });
    assert.deepStrictEqual(await db.graph.indexProperty('bio'), { name: 'graph:*.bio', created: false });
    await db.graph.push('Person', { name: 'Bob', bio: 'Grows tomatoes and flowers' });
    assert.ok(embed.calls.every(c => !c.inTransaction));
    const semantic = await db.graph.search({ query: 'vehicle', mode: 'semantic', limit: 1 });
    assert.strictEqual(semantic[0].name, 'Ada');
    const words = await db.graph.search({ query: 'tomatoes', mode: 'text' });
    assert.deepStrictEqual(words.map(r => r.name), ['Bob']);
    const byLabel = await db.graph.search({ query: 'food', labels: 'company' });
    assert.deepStrictEqual(byLabel.map(r => r.name), ['Acme']);
    const where = await db.graph.search({ query: 'food', where: { name: 'Bob' } });
    assert.deepStrictEqual(where.map(r => r.name), ['Bob']);
    // set and remove keep the index in step
    await db.graph.set(semantic[0].$id, { bio: 'Cooks pizza' });
    assert.strictEqual((await db.graph.search({ query: 'kitchen', mode: 'semantic', limit: 1 }))[0].name, 'Ada');
    await db.graph.remove(semantic[0].$id);
    assert.ok((await db.graph.search({ query: 'pizza' })).every(r => r.name !== 'Ada'));
    await assert.rejects(db.graph.search({ query: 'x', property: 'nope' }), /no indexed property "nope"/);
    await assert.rejects(db.graph.indexProperty('__proto__'), /__proto__/);
    await db.close();
  });

  test('graph search respects label policies', async () => {
    const db = new Antopus({ path: ':memory:', ai: { embed: fakeEmbedder() } });
    await db.graph.indexProperty('text', { label: 'Note' });
    await db.graph.push('Note', [{ owner: 'a', text: 'car engine' }, { owner: 'b', text: 'racing automobile' }]);
    db.graph.policy('Note', { for: ['SELECT'], using: (ctx: any, r: any) => r.owner === ctx?.user });
    const seen = await db.as({ user: 'b' }).graph.search({ query: 'vehicle' });
    assert.deepStrictEqual(seen.map(r => r.owner), ['b']);
    await db.close();
  });

  test('graph records whose embedding failed are pending and filled later', async () => {
    const embed = fakeEmbedder();
    const db = new Antopus({ path: ':memory:', ai: { embed, retry: { minMs: 20 } } });
    await db.graph.indexProperty('bio');
    embed.failures = 1;
    await db.graph.push('P', { bio: 'garden plants' });
    await until(async () => (await db.ai.status()).pending === 0, 5000, 'graph retry');
    assert.strictEqual((await db.graph.search({ query: 'flowers', mode: 'semantic' })).length, 1);
    await db.close();
  });
});

describe('AI: HNSW in the database', () => {
  test('above the threshold searches use HNSW; results match exact search; survive reopen and rollback', async () => {
    const f = file();
    const dims = 16;
    const rand = (() => {
      let s = 42;
      return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    })();
    const vectors = new Map<string, number[]>();
    const embed = Object.assign(async (texts: string[]) => texts.map(t => vectors.get(t) ?? new Array(dims).fill(0).map(() => rand() - 0.5)), { model: 'rand', dims });
    const db = antopus(f, { Item: { text: 'text embed' } }, { ai: { embed, hnsw: { threshold: 300 } } });
    const items: { text: string }[] = [];
    for (let i = 0; i < 600; i++) {
      const v = new Array(dims).fill(0).map(() => rand() - 0.5);
      vectors.set(`item ${i}`, v);
      items.push({ text: `item ${i}` });
    }
    for (let i = 0; i < items.length; i += 100) await db.item.addMany(items.slice(i, i + 100));
    const s = await db.ai.status();
    assert.strictEqual(s.indexes[0].vectors, 600);
    assert.strictEqual(s.indexes[0].approximate, true);
    // Compare with exact cosine over the stored vectors
    const cos = (a: number[], b: number[]) => a.reduce((x, v, i) => x + v * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
    let hits = 0;
    for (let q = 0; q < 20; q++) {
      const query = new Array(dims).fill(0).map(() => rand() - 0.5);
      vectors.set(`query ${q}`, query);
      const exact = [...vectors].filter(([k]) => k.startsWith('item')).sort((a, b) => cos(query, b[1]) - cos(query, a[1])).slice(0, 10).map(([k]) => k);
      const found = (await db.item.search(`query ${q}`, { mode: 'semantic', limit: 10 })).map(r => r.text);
      hits += found.filter(t => exact.includes(t)).length;
    }
    assert.ok(hits / 200 >= 0.9, `recall ${hits / 200}`);
    // exact: true compares every vector
    const q = vectors.get('query 0')!;
    const truth = [...vectors].filter(([k]) => k.startsWith('item')).sort((a, b) => cos(q, b[1]) - cos(q, a[1])).slice(0, 10).map(([k]) => k);
    assert.deepStrictEqual((await db.item.search('query 0', { mode: 'semantic', limit: 10, exact: true })).map(r => r.text), truth);
    // A rolled-back insert leaves the graph as it was
    await assert.rejects(db.$tx(async tx => {
      await tx.item.add({ text: 'item 0' });
      throw new Error('undo');
    }));
    assert.strictEqual((await db.ai.status()).indexes[0].vectors, 600);
    await db.close();
    const again = antopus(f, { Item: { text: 'text embed' } }, { ai: { embed, hnsw: { threshold: 300 } } });
    const top = await again.item.search('item 5', { mode: 'semantic', limit: 1 });
    assert.strictEqual(top[0].text, 'item 5');
    await again.close();
  });
});

describe('AI: HNSW writes batched per transaction', () => {
  test('each changed node is written once per transaction; rollback, deletes and reopen keep the graph whole', async () => {
    const f = file();
    const dims = 16;
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const vectors = new Map<string, number[]>();
    const vec = (t: string) => {
      if (!vectors.has(t)) vectors.set(t, new Array(dims).fill(0).map(() => rand() - 0.5));
      return vectors.get(t)!;
    };
    const embed = Object.assign(async (texts: string[]) => texts.map(vec), { model: 'rand', dims });
    const open = () => antopus(f, { Item: { text: 'text embed' } }, { ai: { embed, hnsw: { threshold: 50 } } });
    const db = open();
    await db.item.addMany(Array.from({ length: 60 }, (_, i) => ({ text: `item ${i}` })));
    const raw = db.$db as any;
    const nodesTable = () => raw.catalog.allTables().find((t: any) => t.name.startsWith('_antopus_hnsw_'));
    const registry = () => raw.catalog.getTable('_antopus_vectors');
    // Count B-tree writes of the graph and the registry during one transaction of 100 inserts
    const writes = new Map<string, number>();
    let registryWrites = 0;
    const tree = nodesTable().btree;
    const insert = tree.insert.bind(tree);
    tree.insert = (key: any, value: any, overwrite?: boolean) => {
      writes.set(String(key), (writes.get(String(key)) ?? 0) + 1);
      return insert(key, value, overwrite);
    };
    const regTree = registry().btree;
    const regInsert = regTree.insert.bind(regTree);
    regTree.insert = (key: any, value: any, overwrite?: boolean) => {
      registryWrites++;
      return regInsert(key, value, overwrite);
    };
    await db.item.addMany(Array.from({ length: 100 }, (_, i) => ({ text: `batch ${i}` })));
    tree.insert = insert;
    regTree.insert = regInsert;
    assert.ok(writes.size >= 100, 'every new node was written');
    assert.deepStrictEqual([...writes.values()].filter(n => n > 1), [], 'no node written twice in one transaction');
    assert.strictEqual(registryWrites, 1, 'the registry row once per transaction');

    const search = async (d: typeof db) => {
      const out: string[][] = [];
      for (let q = 0; q < 10; q++) out.push((await d.item.search(`batch ${q * 7}`, { mode: 'semantic', limit: 5 })).map(r => r.text));
      return out;
    };
    const before = await search(db);
    assert.deepStrictEqual(before.map(r => r[0]), Array.from({ length: 10 }, (_, q) => `batch ${q * 7}`));
    // A big transaction rolled back half way: the stored graph and the search results are as before
    const rowsBefore = await nodesTable().btree.count();
    await assert.rejects(db.$tx(async tx => {
      for (let i = 0; i < 40; i++) await tx.item.add({ text: `undone ${i}` });
      throw new Error('undo');
    }));
    assert.strictEqual(await nodesTable().btree.count(), rowsBefore);
    assert.deepStrictEqual(await search(db), before);
    // Deletes in one transaction, including (very likely) the entry node
    const entry = (await db.ai.status()).indexes[0];
    assert.strictEqual(entry.vectors, 160);
    await db.item.remove({ text: { startsWith: 'item' } });
    assert.strictEqual((await db.ai.status()).indexes[0].vectors, 100);
    const afterDelete = await search(db);
    await db.close();
    // Reopened (nothing cached): the stored graph gives the same answers, and every link points at a stored node
    const again = open();
    assert.deepStrictEqual(await search(again), afterDelete);
    const stored = new Map<string, string[][]>();
    for await (const e of (again.$db as any).catalog.allTables().find((t: any) => t.name.startsWith('_antopus_hnsw_')).btree.scan()) {
      const [id, , links] = (await import('../storage/record.js')).RecordCodec.decode(e.value) as [string, number, string[][]];
      stored.set(id, links);
    }
    assert.strictEqual(stored.size, 100);
    // (A link to a deleted node may stay behind in nodes that were not its neighbours' neighbours;
    // searches skip such links. Every node still links to live nodes.)
    for (const [id, links] of stored) assert.ok(links[0].some(l => stored.has(l)), `node ${id} links to live nodes`);
    assert.deepStrictEqual((await again.check()).problems, []);
    await again.close();
  });
});

describe('AI: encrypted databases', () => {
  test('vectors live in the encrypted file and work after reopening with the key', async () => {
    const f = file();
    const key = 'correct horse battery staple';
    let db = antopus(f, schema, { encryptionKey: key, ai: { embed: fakeEmbedder() } });
    await db.post.add({ title: 'secret recipe', body: 'pizza dough' });
    await db.close();
    assert.ok(!fs.readFileSync(f).includes(Buffer.from('pizza dough')));
    db = antopus(f, schema, { encryptionKey: key, ai: { embed: fakeEmbedder() } });
    assert.strictEqual((await db.post.search('food', { mode: 'semantic' }))[0].title, 'secret recipe');
    await db.close();
  });
});
