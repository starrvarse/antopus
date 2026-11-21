// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, PAGE_SIZE, FREELIST_HEAD_OFFSET, type CheckResult } from '../index.js';
import { PREAMBLE_SIZE, SEALED_PAGE_SIZE } from '../crypto/preamble.js';

const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A database with tables, indexes (unique and not), big values (overflow pages) and freed pages */
async function build(file: string, opts: { encryptionKey?: string } = {}): Promise<void> {
  const db = new Antopus({ path: file, ...opts });
  await db.exec(`
    CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, n INTEGER, body TEXT);
    CREATE INDEX t_n ON t (n);
    CREATE TABLE other (k TEXT PRIMARY KEY, v TEXT);
  `);
  await db.transaction(async () => {
    for (let i = 0; i < 400; i++) await db.run('INSERT INTO t (email, n, body) VALUES (?, ?, ?)', [`u${i}@x.io`, i % 17, i % 50 === 0 ? 'B'.repeat(9000) : `row ${i}`]);
  });
  for (let i = 0; i < 30; i++) await db.run('INSERT INTO other (k, v) VALUES (?, ?)', [`k${i}`, 'v'.repeat(i * 10)]);
  // Deleting rows with big values frees their overflow pages: the free list is not empty
  await db.run('DELETE FROM t WHERE id IN (1, 51)');
  await db.run('UPDATE t SET n = 99 WHERE id < 20');
  await db.close();
}

/** Page ids of a table's tree (root, and the first leaf) and of an index */
async function pagesOf(file: string, opts: { encryptionKey?: string } = {}): Promise<{ tableRoot: number; leaf: number; indexRoot: number; freeHead: number }> {
  const db = new Antopus({ path: file, ...opts });
  await db.initPromise;
  const t = (db as any).catalog.getTable('t');
  const bpm = db.getBufferPool();
  let page = await bpm.getPage(t.btree.rootPageId);
  while (page.type === 2) {
    const rec = page.getRecord(0)!;
    const child = new DataView(rec.buffer, rec.byteOffset, 4).getUint32(0, true);
    bpm.unpinPage(page.id);
    page = await bpm.getPage(child);
  }
  bpm.unpinPage(page.id);
  const header = await bpm.getPage(0);
  const freeHead = header.view.getUint32(FREELIST_HEAD_OFFSET, true);
  bpm.unpinPage(0);
  const out = { tableRoot: t.btree.rootPageId, leaf: page.id, indexRoot: t.indexes.get('n').btree.rootPageId, freeHead };
  await db.close();
  return out;
}

function patchPlain(file: string, pageId: number, offset: number, bytes: number[]): void {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.writeSync(fd, Buffer.from(bytes), 0, bytes.length, pageId * PAGE_SIZE + offset);
  } finally {
    fs.closeSync(fd);
  }
}

async function checkFile(file: string, opts: { encryptionKey?: string } = {}): Promise<CheckResult> {
  const db = new Antopus({ path: file, ...opts });
  try {
    return await db.check();
  } finally {
    await db.close();
  }
}

const kinds = (r: CheckResult) => [...new Set(r.problems.map(p => p.kind))].sort();

describe('db.check()', () => {
  let dir: string;
  let file: string;
  const savedHome = process.env.ANTOPUS_HOME;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-check-'));
    file = path.join(dir, 'c.arifdb');
    process.env.ANTOPUS_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a healthy database: { ok: true, problems: [] }, with stats', async () => {
    await build(file);
    const r = await checkFile(file);
    assert.deepStrictEqual(r.problems, []);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.stats.rows, 398 + 30);
    assert.ok(r.stats.tables >= 2);
    assert.ok(r.stats.indexes >= 2, 'the unique index and t_n');
    assert.ok(r.stats.freePages > 0, 'deleted big values left free pages');
    assert.strictEqual(r.stats.pages, fs.statSync(file).size / PAGE_SIZE);
    assert.strictEqual(r.stats.encrypted, false);
    // Many more writes (splits, deletes, reuse of free pages): still healthy
    const db = new Antopus(file);
    for (let i = 0; i < 300; i++) await db.run('INSERT INTO t (email, n, body) VALUES (?, ?, ?)', [`more${i}@x.io`, i, i % 9 ? 'x' : 'Z'.repeat(5000)]);
    await db.run('DELETE FROM t WHERE n > 10 AND n < 200');
    await db.exec('DROP TABLE other');
    const again = await db.check();
    assert.deepStrictEqual(again.problems, []);
    assert.ok(again.stats.unusedPages > 0, 'the dropped table left unused pages (not a problem)');
    await db.close();
  });

  test('every feature\'s tables pass: search, blobs, graph, vectors, kv, collections, ORM links', async () => {
    const { antopus } = await import('../index.js');
    const db = antopus(file, {
      Author: { name: 'string unique', posts: 'Post[]' },
      Post: { title: 'string search', body: 'text embed', author: 'Author', tags: 'Tag[]', $history: true },
      Tag: { label: 'string unique', posts: 'Post[]' },
    });
    for (let i = 0; i < 40; i++) await db.post.add({ title: `post ${i} about gardens`, body: `long body ${i} `.repeat(i), author: { name: `a${i % 4}` }, tags: [`t${i % 3}`, 'all'] });
    await db.post.remove({ title: { startsWith: 'post 1' } });
    await db.$db.storage.createBucket('files');
    await db.$db.storage.bucket('files').upload('big.bin', new Uint8Array(300_000).fill(3));
    await db.$db.storage.bucket('files').upload('small.txt', 'hello');
    await db.$db.storage.bucket('files').delete('small.txt');
    await db.graph.push('Person', { name: 'Ada', company: { name: 'Acme', city: 'London' }, skills: [{ name: 'math' }, { name: 'code' }] });
    await db.kv.set('k', { a: 1 }, { ttl: 60_000 });
    await db.$db.collection('docs').insert({ hello: 'world' });
    const r = await db.check();
    assert.deepStrictEqual(r.problems, []);
    assert.ok(r.stats.tables > 10);
    await db.close();
  });

  test('check() writes nothing', async () => {
    await build(file);
    const db = new Antopus(file);
    await db.initPromise;
    await db.checkpoint();
    const before = sha(file);
    const walBefore = fs.statSync(`${file}.wal`).size;
    const r = await db.check();
    assert.ok(r.ok);
    assert.strictEqual(sha(file), before);
    assert.strictEqual(fs.statSync(`${file}.wal`).size, walBefore);
    await db.close();
  });

  test('a B-tree page of a table that is not a B-tree page any more', async () => {
    await build(file);
    const { leaf } = await pagesOf(file);
    patchPlain(file, leaf, 0, [0x07]);
    const r = await checkFile(file);
    assert.strictEqual(r.ok, false);
    const p = r.problems.find(x => x.kind === 'tree' && x.page === leaf);
    assert.ok(p, JSON.stringify(r.problems));
    assert.strictEqual(p!.table, 't');
    assert.match(p!.message, /is not a B-tree page \(type 7\)/);
  });

  test('a cell pointer outside its page, and keys out of order', async () => {
    await build(file);
    const { leaf } = await pagesOf(file);
    const copy = path.join(dir, 'copy.arifdb');
    fs.copyFileSync(file, copy);
    // Slot 0's offset beyond the page
    patchPlain(file, leaf, 16, [0xff, 0xff]);
    let r = await checkFile(file);
    assert.ok(r.problems.some(x => x.kind === 'tree' && x.page === leaf && /outside the page's data area/.test(x.message)), JSON.stringify(r.problems));
    // Swap the first two slots: keys out of order
    const buf = fs.readFileSync(copy);
    const at = leaf * PAGE_SIZE + 16;
    const s0 = Buffer.from(buf.subarray(at, at + 4));
    buf.copy(buf, at, at + 4, at + 8);
    s0.copy(buf, at + 4);
    fs.writeFileSync(copy, buf);
    r = await checkFile(copy);
    assert.ok(r.problems.some(x => x.kind === 'tree' && /out of order/.test(x.message)), JSON.stringify(r.problems));
    assert.ok(r.problems.every(x => x.table === undefined || x.table === 't'));
  });

  test('the free list pointing at a page in use, and at a page that is not free', async () => {
    await build(file);
    const { tableRoot, freeHead } = await pagesOf(file);
    assert.ok(freeHead > 0);
    const copy = path.join(dir, 'copy.arifdb');
    fs.copyFileSync(file, copy);
    // Head of the free list -> the table's root page (would hand out a live page)
    const head = Buffer.alloc(4);
    head.writeUInt32LE(tableRoot);
    patchPlain(file, 0, FREELIST_HEAD_OFFSET, [...head]);
    let r = await checkFile(file);
    assert.ok(r.problems.some(x => x.kind === 'overlap' && x.page === tableRoot && /the free list/.test(x.message)), JSON.stringify(r.problems));
    // The first free page changed into a leaf page
    patchPlain(copy, freeHead, 0, [0x03]);
    r = await checkFile(copy);
    const p = r.problems.find(x => x.kind === 'freelist');
    assert.ok(p && p.page === freeHead && /not a free page/.test(p.message), JSON.stringify(r.problems));
  });

  test('index entries removed, added, or pointing at the wrong row', async () => {
    await build(file);
    const db = new Antopus(file);
    await db.initPromise;
    const t = (db as any).catalog.getTable('t');
    const byN = t.indexes.get('n');
    const byEmail = t.indexes.get('email');
    // Remove one entry of each index
    let removedKey: any = null;
    for await (const e of byN.btree.scan()) {
      removedKey = e.key;
      break;
    }
    await db.transaction(async () => {
      await byN.btree.delete(removedKey);
      await byEmail.btree.delete('u7@x.io');
    });
    let r = await db.check();
    const missing = r.problems.filter(x => x.kind === 'index' && /missing 1 entry/.test(x.message));
    assert.deepStrictEqual(missing.map(x => x.table).sort(), ['t', 't']);
    assert.ok(missing.some(x => x.index === byEmail.name && /u7@x\.io/.test(x.message)), JSON.stringify(missing));
    // An entry for no row, and a unique entry pointing at the wrong row
    await db.transaction(async () => {
      await byN.btree.insert(removedKey, new TextEncoder().encode('x'), true);
      await byEmail.btree.insert('u7@x.io', new TextEncoder().encode('3'), true);
      await byN.btree.insert('n999\u0000n123456', new TextEncoder().encode('x'), true);
    });
    r = await db.check();
    assert.ok(r.problems.some(x => x.kind === 'index' && /no matching row/.test(x.message) && x.index === byN.name), JSON.stringify(r.problems));
    assert.ok(r.problems.some(x => x.kind === 'index' && /"u7@x\.io" points at row "3", but the row with that value is "8"/.test(x.message)), JSON.stringify(r.problems));
    assert.strictEqual(r.ok, false);
    await db.close();
  });

  test('a row stored under another key than its primary key', async () => {
    await build(file);
    const db = new Antopus(file);
    await db.initPromise;
    const other = (db as any).catalog.getTable('other');
    const raw = await other.btree.get('k3');
    await db.transaction(async () => {
      await other.btree.delete('k3');
      await other.btree.insert('k3-moved', raw, true);
    });
    const r = await db.check();
    assert.ok(r.problems.some(x => x.kind === 'row' && x.table === 'other' && /stored under key "k3-moved", but its primary key k is "k3"/.test(x.message)), JSON.stringify(r.problems));
    await db.close();
  });

  test('a damaged header page is reported (Antopus.check on a file that cannot open)', async () => {
    await build(file);
    patchPlain(file, 0, 24, [0, 1, 2, 3]); // the identity stamp
    const r = await Antopus.check(file);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.problems[0].kind, 'header');
    assert.match(r.problems[0].message, /cannot be opened/);
    await assert.rejects(Antopus.check(path.join(dir, 'missing.arifdb')), /does not exist/);
  });

  test('Antopus.check(file) on a healthy file', async () => {
    await build(file);
    const r = await Antopus.check(file);
    assert.deepStrictEqual([r.ok, r.problems], [true, []]);
  });

  test('encrypted database: healthy, then a changed byte in any page fails its tag', async () => {
    const key = 'check passphrase';
    await build(file, { encryptionKey: key });
    const healthy = await checkFile(file, { encryptionKey: key });
    assert.deepStrictEqual(healthy.problems, []);
    assert.strictEqual(healthy.stats.encrypted, true);
    const { leaf, freeHead } = await pagesOf(file, { encryptionKey: key });
    for (const target of [leaf, freeHead]) {
      const copy = path.join(dir, `enc-${target}.arifdb`);
      fs.copyFileSync(file, copy);
      const buf = fs.readFileSync(copy);
      buf[PREAMBLE_SIZE + target * SEALED_PAGE_SIZE + 100] ^= 0x01;
      fs.writeFileSync(copy, buf);
      const r = await checkFile(copy, { encryptionKey: key });
      const p = r.problems.find(x => x.kind === 'page' && x.page === target);
      assert.ok(p && /integrity check|TAMPERED|failed/.test(p.message), JSON.stringify(r.problems));
    }
    // Wrong key: a clear error, not a report
    await assert.rejects(Antopus.check(file, { encryptionKey: 'wrong' }), (e: any) => e.code === 'WRONG_KEY');
  });

  test('check() runs while a writer keeps going and still finds no problem', async () => {
    await build(file);
    const db = new Antopus(file);
    let stop = false;
    const writer = (async () => {
      for (let i = 0; !stop; i++) {
        await db.run('INSERT INTO other (k, v) VALUES (?, ?)', [`w${i}`, 'x'.repeat(i % 3000)]);
        await new Promise(r => setImmediate(r));
      }
    })();
    for (let i = 0; i < 3; i++) assert.deepStrictEqual((await db.check()).problems, []);
    stop = true;
    await writer;
    await db.close();
  });
});
