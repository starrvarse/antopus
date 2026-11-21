// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus } from './index.js';

/** Simulate the process dying: close the files without writing anything that is still in memory */
function crash(db: Antopus): void {
  const internals = db as any;
  internals.closed = true;
  internals.log.close();
  internals.vfs.close();
}

const count = async (db: Antopus, table: string) => (await db.query(`SELECT * FROM ${table};`)).rows.length;

describe('Transactions', () => {
  test('db.transaction() commits everything or nothing', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, owner TEXT, balance INTEGER);');
    await db.run('INSERT INTO accounts (id, owner, balance) VALUES (?, ?, ?), (?, ?, ?);', [1, 'ada', 100, 2, 'bob', 50]);

    await db.transaction(async () => {
      await db.run('UPDATE accounts SET balance = ? WHERE id = ?;', [90, 1]);
      await db.run('UPDATE accounts SET balance = ? WHERE id = ?;', [60, 2]);
    });
    assert.deepStrictEqual((await db.query('SELECT balance FROM accounts;')).rows.map(r => r.balance), [90, 60]);

    await assert.rejects(
      db.transaction(async () => {
        await db.run('UPDATE accounts SET balance = ? WHERE id = ?;', [0, 1]);
        await db.exec('CREATE TABLE scratch (id INTEGER PRIMARY KEY);');
        await db.collection('notes').insert({ text: 'hello' });
        throw new Error('changed my mind');
      }),
      /changed my mind/
    );
    assert.deepStrictEqual((await db.query('SELECT balance FROM accounts;')).rows.map(r => r.balance), [90, 60]);
    assert.ok(!(await db.getTables()).includes('scratch'), 'table creation rolled back');
    assert.strictEqual(await db.collection('notes').count(), 0);
    // Everything still works after the rollback
    await db.collection('notes').insert({ text: 'again' });
    assert.strictEqual(await db.collection('notes').count(), 1);
    await db.close();
  });

  test('a failing statement changes nothing, and auto-increment ids are not used up', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, name TEXT);');
    await db.run('INSERT INTO users (email, name) VALUES (?, ?);', ['a@x.io', 'A']);
    // The third row collides: the first two must not stay behind
    await assert.rejects(db.run('INSERT INTO users (email, name) VALUES (?, ?), (?, ?), (?, ?);', ['b@x.io', 'B', 'c@x.io', 'C', 'a@x.io', 'dup']));
    assert.strictEqual(await count(db, 'users'), 1);
    const { insertId } = await db.run('INSERT INTO users (email, name) VALUES (?, ?);', ['b@x.io', 'B']);
    assert.strictEqual(insertId, 2);
    assert.deepStrictEqual((await db.query('SELECT name FROM users WHERE email = ?;', ['b@x.io'])).rows, [{ name: 'B' }]);
    await db.close();
  });

  test('BEGIN / COMMIT / ROLLBACK in SQL', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.exec('BEGIN');
    await db.run('INSERT INTO t (id, v) VALUES (1, ?);', ['one']);
    await db.exec('ROLLBACK');
    assert.strictEqual(await count(db, 't'), 0);

    await db.exec('BEGIN TRANSACTION; INSERT INTO t (id, v) VALUES (2, "two"); COMMIT;');
    assert.strictEqual(await count(db, 't'), 1);
    await assert.rejects(db.exec('COMMIT'), /No transaction is open/);
    await db.exec('BEGIN');
    await assert.rejects(db.exec('BEGIN'), /already open/);
    await db.exec('ROLLBACK');
    // "begin" is not reserved: still usable as a column name
    await db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, begin INTEGER);');
    await db.close();
  });

  test('nested transaction() calls join the outer one; failed writes abort it', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE);');
    await db.transaction(async () => {
      await db.run('INSERT INTO t (id, v) VALUES (1, ?);', ['a']);
      await db.transaction(async () => {
        await db.run('INSERT INTO t (id, v) VALUES (2, ?);', ['b']);
      });
      // A rejected write that changed nothing can be caught and the transaction goes on
      await assert.rejects(db.run('INSERT INTO t (id, v) VALUES (3, ?);', ['a']), /Unique/);
      await db.run('INSERT INTO t (id, v) VALUES (4, ?);', ['d']);
    });
    assert.strictEqual(await count(db, 't'), 3);
    assert.strictEqual(db.inTransaction, false);
    await db.close();
  });

  test('writers take turns; each transaction sees its own changes', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER);');
    await db.run('INSERT INTO counter (id, n) VALUES (1, 0);');
    // Read-modify-write in parallel: without one-writer-at-a-time, increments would be lost
    await Promise.all(
      Array.from({ length: 20 }, () =>
        db.transaction(async () => {
          const n = (await db.query('SELECT n FROM counter WHERE id = 1;')).rows[0].n;
          await new Promise(r => setTimeout(r, 1));
          await db.run('UPDATE counter SET n = ? WHERE id = 1;', [n + 1]);
        })
      )
    );
    assert.strictEqual((await db.query('SELECT n FROM counter WHERE id = 1;')).rows[0].n, 20);
    await db.close();
  });

  test('search indexes and storage are part of the transaction', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);');
    const index = await db.search.createIndex('posts', { source: { table: 'posts' } });
    await db.storage.createBucket('files');

    await assert.rejects(
      db.transaction(async () => {
        await db.run('INSERT INTO posts (id, title) VALUES (1, ?);', ['Rolled back post']);
        await db.storage.bucket('files').upload('a.txt', 'never saved');
        assert.strictEqual(await index.count({ match: { title: 'rolled' } }), 1, 'visible inside the transaction');
        throw new Error('abort');
      })
    );
    assert.strictEqual(await index.count(), 0);
    assert.strictEqual(index.docCount, 0);
    assert.strictEqual(await db.storage.bucket('files').stat('a.txt'), null);

    await db.run('INSERT INTO posts (id, title) VALUES (2, ?);', ['Kept post']);
    assert.strictEqual(await index.count({ match: { title: 'kept' } }), 1);
    await db.close();
  });

  test('a row is not saved if its search index cannot take it', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, embedding JSON);');
    const index = await db.search.createIndex('items', { source: { table: 'items' }, mappings: { embedding: { type: 'vector', dims: 3 } } });
    await db.run('INSERT INTO items (id, name, embedding) VALUES (1, ?, ?);', ['ok', [0.1, 0.2, 0.3]]);
    await assert.rejects(db.run('INSERT INTO items (id, name, embedding) VALUES (2, ?, ?);', ['bad', [1, 2]]), /3 dimensions/);
    assert.strictEqual(await count(db, 'items'), 1);
    assert.strictEqual(await index.count(), 1);
    await db.close();
  });
});

describe('Durability', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-tx-'));
    file = path.join(dir, 'tx.db');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('committed work survives a crash; unfinished work does not', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    for (let i = 0; i < 50; i++) await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [i, `row ${i}`]);
    const index = await db.search.createIndex('t', { source: { table: 't' } });
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [100, 'searchable crash survivor']);
    // An open transaction at the time of the crash
    await db.exec('BEGIN');
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [200, 'uncommitted']);
    assert.strictEqual(await index.count(), 52);
    crash(db);
    assert.ok(fs.statSync(file + '.wal').size > 16, 'the log holds the committed work');

    db = new Antopus(file);
    assert.strictEqual(await count(db, 't'), 51);
    assert.deepStrictEqual((await db.query('SELECT v FROM t WHERE id = ?;', [100])).rows, [{ v: 'searchable crash survivor' }]);
    assert.strictEqual((await db.search.index('t').search('survivor')).hits.total.value, 1);
    assert.strictEqual(await db.search.index('t').count(), 51);
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [200, 'now committed']);
    await db.close();
    assert.ok(!fs.existsSync(file + '.wal'), 'a clean close leaves no log behind');

    db = new Antopus(file);
    assert.strictEqual(await count(db, 't'), 52);
    await db.close();
  });

  test('a torn write at the end of the log is ignored', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.run('INSERT INTO t (id, v) VALUES (1, ?);', ['safe']);
    crash(db);
    // Half a record, as if power failed mid-write
    fs.appendFileSync(file + '.wal', Buffer.concat([Buffer.from([1, 0, 0, 0, 9, 9, 9, 9]), Buffer.alloc(900, 7)]));

    db = new Antopus(file);
    assert.deepStrictEqual((await db.query('SELECT v FROM t;')).rows, [{ v: 'safe' }]);
    await db.run('INSERT INTO t (id, v) VALUES (2, ?);', ['after']);
    crash(db);
    db = new Antopus(file);
    assert.strictEqual(await count(db, 't'), 2);
    await db.close();
  });

  test('transactions bigger than the page cache spill to the log', async () => {
    let db = new Antopus({ path: file, bufferPoolSize: 64 });
    await db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT);');
    const body = 'x'.repeat(500);
    await db.transaction(async () => {
      for (let i = 0; i < 3000; i++) await db.run('INSERT INTO big (id, body) VALUES (?, ?);', [i, body + i]);
    });
    assert.strictEqual(await count(db, 'big'), 3000);

    // A rolled-back big transaction leaves the table as it was
    await assert.rejects(
      db.transaction(async () => {
        for (let i = 3000; i < 6000; i++) await db.run('INSERT INTO big (id, body) VALUES (?, ?);', [i, body]);
        await db.run('DELETE FROM big WHERE id = ?;', [5]);
        throw new Error('undo');
      })
    );
    assert.strictEqual(await count(db, 'big'), 3000);
    assert.deepStrictEqual((await db.query('SELECT body FROM big WHERE id = ?;', [5])).rows, [{ body: body + 5 }]);
    await db.close();

    db = new Antopus({ path: file, bufferPoolSize: 64 });
    assert.strictEqual(await count(db, 'big'), 3000);
    assert.deepStrictEqual((await db.query('SELECT body FROM big WHERE id = ?;', [2999])).rows, [{ body: body + 2999 }]);
    await db.close();
  });

  test('synchronous: "full" works the same', async () => {
    let db = new Antopus({ path: file, synchronous: 'full' });
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    await db.run('INSERT INTO t (id) VALUES (1);');
    crash(db);
    db = new Antopus(file);
    assert.strictEqual(await count(db, 't'), 1);
    await db.close();
  });
});
