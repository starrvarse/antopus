// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus } from './index.js';
import { MemoryVFS } from './storage/vfs.js';
import { BufferPoolManager } from './storage/buffer_pool.js';
import { BTree } from './btree/btree.js';
import { StudioServer } from './studio/server.js';

/** Count how many entries queries pull out of a table's B+ Tree */
async function instrument(db: Antopus, table: string) {
  const schema = (await db.getTableSchema(table))!;
  const tree = schema.btree as any;
  const stats = { scans: 0, read: 0 };
  for (const name of ['scan', 'scanReverse'] as const) {
    const original = tree[name].bind(tree);
    tree[name] = async function* (...args: unknown[]) {
      stats.scans++;
      for await (const entry of original(...args)) {
        stats.read++;
        yield entry;
      }
    };
  }
  return { stats, reset: () => { stats.scans = 0; stats.read = 0; } };
}

async function seed(rows = 1000) {
  const db = new Antopus(':memory:');
  await db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, user_id INTEGER, email TEXT UNIQUE, kind TEXT);');
  for (let i = 1; i <= rows; i++) {
    await db.run('INSERT INTO events (id, user_id, email, kind) VALUES (?, ?, ?, ?);', [i, i % 50, `u${i}@x.com`, i % 2 ? 'click' : 'view']);
  }
  return db;
}

describe('Queries that do not scan the whole table', () => {
  test('UPDATE and DELETE by primary key touch one row', async () => {
    const db = await seed();
    const { stats } = await instrument(db, 'events');

    const upd = await db.run('UPDATE events SET kind = ? WHERE id = ?;', ['edited', 500]);
    assert.strictEqual(upd.rowCount, 1);
    const del = await db.run('DELETE FROM events WHERE id = ?;', [501]);
    assert.strictEqual(del.rowCount, 1);
    assert.strictEqual(stats.scans, 0, 'no table scan for primary-key writes');

    assert.strictEqual((await db.query('SELECT kind FROM events WHERE id = ?;', [500])).rows[0].kind, 'edited');
    assert.strictEqual((await db.query('SELECT * FROM events WHERE id = ?;', [501])).rowCount, 0);
    // The unique email freed by the delete can be reused
    await db.run('INSERT INTO events (id, user_id, email, kind) VALUES (?, ?, ?, ?);', [2001, 1, 'u501@x.com', 'view']);
    await db.close();
  });

  test('WHERE on a unique column uses its index', async () => {
    const db = await seed();
    const { stats } = await instrument(db, 'events');
    const r = await db.query('SELECT id FROM events WHERE email = ?;', ['u777@x.com']);
    assert.deepStrictEqual(r.rows, [{ id: 777 }]);
    await db.run('UPDATE events SET kind = ? WHERE email = ?;', ['vip', 'u778@x.com']);
    assert.strictEqual(stats.scans, 0);
    assert.strictEqual((await db.query('SELECT kind FROM events WHERE id = ?;', [778])).rows[0].kind, 'vip');
    await db.close();
  });

  test('values are matched by column type, like the old full scan did', async () => {
    const db = await seed(20);
    assert.strictEqual((await db.query('SELECT id FROM events WHERE id = ?;', ['7'])).rows[0].id, 7);
    assert.strictEqual((await db.query('SELECT id FROM events WHERE id = 7;')).rows[0].id, 7);
    await db.close();
  });

  test('CREATE INDEX makes lookups on a non-unique column fast and stays correct', async () => {
    const db = await seed();
    await db.exec('CREATE INDEX idx_events_user ON events (user_id);');
    await db.exec('CREATE INDEX IF NOT EXISTS idx_events_user ON events (user_id);');
    const { stats, reset } = await instrument(db, 'events');

    const ids = (await db.query('SELECT id FROM events WHERE user_id = ?;', [7])).rows.map(r => r.id);
    assert.strictEqual(ids.length, 20);
    assert.ok(ids.every(id => id % 50 === 7));
    assert.strictEqual(stats.scans, 0, 'index lookup, not a scan');

    // Moving a row to another value moves its index entry
    await db.run('UPDATE events SET user_id = ? WHERE id = ?;', [999, 7]);
    assert.deepStrictEqual((await db.query('SELECT id FROM events WHERE user_id = ?;', [999])).rows, [{ id: 7 }]);
    assert.strictEqual((await db.query('SELECT id FROM events WHERE user_id = ?;', [7])).rowCount, 19);

    // Deleting through the index removes the entries too
    reset();
    assert.strictEqual((await db.run('DELETE FROM events WHERE user_id = ?;', [7])).rowCount, 19);
    assert.strictEqual(stats.scans, 0);
    assert.strictEqual((await db.query('SELECT id FROM events WHERE user_id = ?;', [7])).rowCount, 0);
    await db.close();
  });

  test('CREATE UNIQUE INDEX refuses duplicate data and leaves no half-built index', async () => {
    const db = await seed(100);
    await assert.rejects(() => db.exec('CREATE UNIQUE INDEX idx_kind ON events (kind);'), /duplicate value/);
    assert.ok(!(await db.getTableSchema('events'))!.indexes.has('kind'));
    await db.exec('CREATE INDEX idx_kind ON events (kind);');
    assert.strictEqual((await db.query('SELECT id FROM events WHERE kind = ?;', ['click'])).rowCount, 50);
    await db.close();
  });

  test('LIMIT stops reading once it has enough rows', async () => {
    const db = await seed();
    const { stats, reset } = await instrument(db, 'events');

    const first = await db.query('SELECT id FROM events LIMIT 5;');
    assert.deepStrictEqual(first.rows.map(r => r.id), [1, 2, 3, 4, 5]);
    assert.strictEqual(stats.read, 5);

    reset();
    const page = await db.query('SELECT id FROM events LIMIT 3 OFFSET 10;');
    assert.deepStrictEqual(page.rows.map(r => r.id), [11, 12, 13]);
    assert.strictEqual(stats.read, 13);

    reset();
    const filtered = await db.query("SELECT id FROM events WHERE kind = 'view' LIMIT 2;");
    assert.deepStrictEqual(filtered.rows.map(r => r.id), [2, 4]);
    assert.strictEqual(stats.read, 4);
    await db.close();
  });

  test('ORDER BY the primary key walks the index instead of sorting', async () => {
    const db = await seed();
    const { stats, reset } = await instrument(db, 'events');

    const newest = await db.query('SELECT id FROM events ORDER BY id DESC LIMIT 3;');
    assert.deepStrictEqual(newest.rows.map(r => r.id), [1000, 999, 998]);
    assert.strictEqual(stats.read, 3);

    reset();
    const oldest = await db.query('SELECT id FROM events ORDER BY id ASC LIMIT 2;');
    assert.deepStrictEqual(oldest.rows.map(r => r.id), [1, 2]);
    assert.strictEqual(stats.read, 2);
    await db.close();
  });

  test('primary-key ranges only read the range', async () => {
    const db = await seed();
    const { stats, reset } = await instrument(db, 'events');
    const r = await db.query('SELECT id FROM events WHERE id > 10 AND id <= 15;');
    assert.deepStrictEqual(r.rows.map(x => x.id), [11, 12, 13, 14, 15]);
    assert.ok(stats.read <= 6, `read ${stats.read} rows`);

    reset();
    const desc = await db.query('SELECT id FROM events WHERE id < 100 ORDER BY id DESC LIMIT 2;');
    assert.deepStrictEqual(desc.rows.map(x => x.id), [99, 98]);
    assert.ok(stats.read <= 3);
    await db.close();
  });

  test('ORDER BY another column with LIMIT returns the right rows', async () => {
    const db = await seed(300);
    const top = await db.query('SELECT id, email FROM events ORDER BY email DESC LIMIT 3 OFFSET 1;');
    const expected = Array.from({ length: 300 }, (_, i) => `u${i + 1}@x.com`).sort().reverse().slice(1, 4);
    assert.deepStrictEqual(top.rows.map(r => r.email), expected);
    // The ORDER BY column does not have to be selected ("u100@" sorts before "u10@": '0' < '@')
    const ids = await db.query('SELECT id FROM events ORDER BY email ASC LIMIT 2;');
    const firstTwo = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, email: `u${i + 1}@x.com` }))
      .sort((a, b) => (a.email < b.email ? -1 : 1)).slice(0, 2).map(r => r.id);
    assert.deepStrictEqual(ids.rows.map(r => r.id), firstTwo);
    await db.close();
  });

  test('collections stop early and count without loading documents', async () => {
    const db = new Antopus(':memory:');
    const col = db.collection('items');
    for (let i = 0; i < 300; i++) await col.insert({ _id: String(i).padStart(4, '0'), n: i, even: i % 2 === 0 });
    const { stats, reset } = await instrument(db, '_doc_items');

    const two = await col.find({ even: true }, { limit: 2 });
    assert.deepStrictEqual(two.map(d => d.n), [0, 2]);
    assert.strictEqual(stats.read, 3);

    reset();
    assert.strictEqual(await col.count(), 300);
    assert.strictEqual(stats.read, 0, 'count() without a filter is O(1)');
    assert.strictEqual(await col.count({ even: false }), 150);

    const sorted = await col.find({}, { sort: { n: -1 }, limit: 3 });
    assert.deepStrictEqual(sorted.map(d => d.n), [299, 298, 297]);
    await db.close();
  });
});

describe('Engine internals at scale', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-scale-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('row counts are stored and known after reopening', async () => {
    const file = path.join(dir, 'c.db');
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    for (let i = 0; i < 250; i++) await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [i, 'x']);
    await db.run('DELETE FROM t WHERE id = ?;', [5]);
    await db.close();

    db = new Antopus(file);
    const schema = (await db.getTableSchema('t'))!;
    assert.strictEqual(schema.btree.knownCount, 249, 'count restored without scanning');
    await db.close();
  });

  test('sequential inserts fill pages instead of leaving them half empty', async () => {
    const vfs = new MemoryVFS();
    const tree = await BTree.create(new BufferPoolManager(vfs));
    const value = new Uint8Array(80);
    for (let i = 0; i < 10_000; i++) await tree.insert(i, value);
    // ~100-byte cells: about 38 per 4KB page, so ~265 leaves when packed (~530 if half full)
    assert.ok(vfs.pageCount() < 320, `used ${vfs.pageCount()} pages`);
    for (const k of [0, 4999, 9999]) assert.ok(await tree.get(k));
    assert.strictEqual(await tree.count(), 10_000);
  });

  test('long scans let other work run in between', async () => {
    const tree = await BTree.create(new BufferPoolManager(new MemoryVFS()));
    for (let i = 0; i < 20_000; i++) await tree.insert(i, new Uint8Array(40));
    let ticked = false;
    setImmediate(() => { ticked = true; });
    let sawTickDuringScan = false;
    let n = 0;
    for await (const _ of tree.scan()) {
      if (ticked && n < 19_999) sawTickDuringScan = true;
      n++;
    }
    assert.strictEqual(n, 20_000);
    assert.ok(sawTickDuringScan, 'the event loop got a turn before the scan finished');
  });

  test('the page cache evicts the least recently used page', async () => {
    const vfs = new MemoryVFS();
    const bpm = new BufferPoolManager(vfs, { capacity: 3 });
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await bpm.newPage();
      ids.push(p.id);
      bpm.unpinPage(p.id, true);
      if (i === 2) bpm.unpinPage((await bpm.getPage(ids[0])).id); // touch the first page
    }
    const pool = (bpm as any).pool as Map<number, unknown>;
    assert.ok(pool.has(ids[0]), 'recently used page stays');
    assert.ok(!pool.has(ids[1]), 'least recently used page was evicted');
    assert.strictEqual(bpm.cachedPageCount, 3);
  });
});

describe('Compacting a database file', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-compact-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('shrinks the file and keeps every table, index and file', async () => {
    const file = path.join(dir, 'app.db');
    let db = new Antopus(file);
    await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, team INTEGER, bio TEXT);');
    await db.exec('CREATE INDEX idx_team ON users (team);');
    for (let i = 0; i < 3000; i++) {
      await db.run('INSERT INTO users (email, team, bio) VALUES (?, ?, ?);', [`u${i}@x.com`, i % 10, 'b'.repeat(300)]);
    }
    await db.run('DELETE FROM users WHERE id > ?;', [200]);
    await db.storage.createBucket('files');
    await db.storage.bucket('files').upload('keep.bin', new Uint8Array(400_000).fill(3));
    await db.storage.bucket('files').upload('gone.bin', new Uint8Array(3_000_000).fill(4));
    await db.storage.bucket('files').delete('gone.bin');
    await db.close();

    const { before, after } = await Antopus.compact(file);
    assert.ok(after < before / 2, `${before} -> ${after}`);
    assert.ok(!fs.existsSync(`${file}.compact`) && !fs.existsSync(`${file}.old`));

    db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT id FROM users;')).rowCount, 200);
    assert.strictEqual((await db.query('SELECT id FROM users WHERE email = ?;', ['u150@x.com'])).rows[0].id, 151);
    assert.strictEqual((await db.query('SELECT id FROM users WHERE team = ?;', [3])).rowCount, 20);
    await assert.rejects(() => db.run('INSERT INTO users (email, team) VALUES (?, ?);', ['u1@x.com', 1]), /Unique constraint/);
    const added = await db.run('INSERT INTO users (email, team) VALUES (?, ?);', ['new@x.com', 1]);
    assert.strictEqual(added.insertId, 3001, 'auto-increment counter is kept, and the failed insert did not use an id');
    const f = await db.storage.bucket('files').download('keep.bin');
    assert.ok(f && f.data.every(b => b === 3) && f.size === 400_000);
    assert.strictEqual(await db.storage.bucket('files').stat('gone.bin'), null);
    await db.close();
  });
});

describe('Studio pages through big tables on the server', () => {
  test('first / next / prev / last pages, search and export', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT);');
    for (let i = 1; i <= 250; i++) await db.run('INSERT INTO logs (id, msg) VALUES (?, ?);', [i, i === 177 ? 'needle here' : `line ${i}`]);
    const studio = new StudioServer(db, { port: 0, host: '127.0.0.1' });
    const base = await studio.start();
    const rows = async (q: string) => (await fetch(`${base}/api/rows?table=logs&${q}`)).json();

    const p1 = await rows('dir=first');
    assert.deepStrictEqual([p1.rows[0].id, p1.rows.at(-1).id, p1.total, p1.hasPrev, p1.hasNext], [1, 100, 250, false, true]);
    const p2 = await rows('dir=next&cursor=100');
    assert.deepStrictEqual([p2.rows[0].id, p2.rows.at(-1).id, p2.hasPrev, p2.hasNext], [101, 200, true, true]);
    const back = await rows('dir=prev&cursor=101');
    assert.deepStrictEqual([back.rows[0].id, back.rows.at(-1).id, back.hasPrev, back.hasNext], [1, 100, false, true]);
    const last = await rows('dir=last&limit=50');
    assert.deepStrictEqual([last.rows[0].id, last.rows.at(-1).id, last.hasPrev, last.hasNext], [201, 250, true, false]);
    const from = await rows('dir=from&cursor=101');
    assert.deepStrictEqual([from.rows[0].id, from.hasPrev], [101, true]);

    const found = await rows('dir=first&q=NEEDLE');
    assert.deepStrictEqual(found.rows.map((r: any) => r.id), [177]);
    assert.strictEqual(found.total, null);

    const csv = await (await fetch(`${base}/api/export?table=logs`)).text();
    const lines = csv.trim().split('\n');
    assert.strictEqual(lines.length, 251);
    assert.strictEqual(lines[0], 'id,msg');

    const tables = await (await fetch(`${base}/api/tables`)).json();
    assert.strictEqual(tables[0].rowCount, 250);
    assert.strictEqual((await (await fetch(`${base}/api/rows?table=_storage_chunks`)).json()).error, 'Table "_storage_chunks" does not exist');

    await studio.stop();
    await db.close();
  });
});
