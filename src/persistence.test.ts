// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus } from './index.js';

describe('File-backed persistence', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-test-'));
    file = path.join(dir, 'test.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('writes a valid database header on page 0', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);');
    await db.close();

    const buf = fs.readFileSync(file);
    assert.strictEqual(buf.subarray(0, 8).toString(), 'ANTOPUS1');
    assert.strictEqual(buf.readUInt32LE(8), 2, 'format version 2');
    assert.notStrictEqual(buf.readUInt32LE(12), 0, 'catalog root pointer must be set');
  });

  test('tables, rows, and unique indexes survive close/reopen (with B+ Tree root splits)', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT UNIQUE);');
    for (let i = 0; i < 300; i++) {
      await db.run('INSERT INTO users (name, email) VALUES (?, ?);', [`user${i}`, `u${i}@x.com`]);
    }
    await db.close();

    db = new Antopus(file);
    assert.deepStrictEqual(await db.getTables(), ['users']);
    const all = await db.query('SELECT * FROM users;');
    assert.strictEqual(all.rowCount, 300);
    const one = await db.query('SELECT name FROM users WHERE id = ?;', [150]);
    assert.strictEqual(one.rows[0].name, 'user149');

    // Unique index still enforced after reopen
    await assert.rejects(
      () => db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['dup', 'u5@x.com']),
      /Unique constraint violation/
    );
    await db.close();
  });

  test('auto-increment counter is persisted across reopen', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);');
    await db.run('INSERT INTO t (v) VALUES (?);', ['a']);
    await db.run('INSERT INTO t (v) VALUES (?);', ['b']);
    await db.close();

    db = new Antopus(file);
    const res = await db.run('INSERT INTO t (v) VALUES (?);', ['c']);
    assert.strictEqual(res.insertId, 3);
    assert.strictEqual((await db.query('SELECT * FROM t;')).rowCount, 3);
    await db.close();
  });

  test('DROP TABLE is persisted', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY);');
    await db.exec('DROP TABLE a;');
    await db.close();

    db = new Antopus(file);
    assert.deepStrictEqual(await db.getTables(), ['b']);
    await db.close();
  });
});

describe('Unique index consistency', () => {
  const setup = async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT UNIQUE, n INTEGER);');
    return db;
  };

  test('DELETE frees the unique value for reuse', async () => {
    const db = await setup();
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'a@x.com', 1]);
    await db.run('DELETE FROM u WHERE id = ?;', [1]);
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [2, 'a@x.com', 1]);
    assert.strictEqual((await db.query('SELECT * FROM u;')).rowCount, 1);
    await db.close();
  });

  test('UPDATE cannot create a duplicate unique value', async () => {
    const db = await setup();
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'a@x.com', 1]);
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [2, 'b@x.com', 1]);
    await assert.rejects(
      () => db.run('UPDATE u SET email = ? WHERE id = ?;', ['a@x.com', 2]),
      /Unique constraint violation/
    );
    const row2 = await db.query('SELECT email FROM u WHERE id = ?;', [2]);
    assert.strictEqual(row2.rows[0].email, 'b@x.com', 'failed UPDATE must not modify the row');
    await db.close();
  });

  test('UPDATE moves the index entry: old value freed, new value reserved', async () => {
    const db = await setup();
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'old@x.com', 1]);
    await db.run('UPDATE u SET email = ? WHERE id = ?;', ['new@x.com', 1]);

    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [2, 'old@x.com', 1]);
    await assert.rejects(
      () => db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [3, 'new@x.com', 1]),
      /Unique constraint violation/
    );
    await db.close();
  });

  test('UPDATE of non-unique column keeps the row\'s own unique value valid', async () => {
    const db = await setup();
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'a@x.com', 1]);
    const res = await db.run('UPDATE u SET n = ? WHERE id = ?;', [42, 1]);
    assert.strictEqual(res.rowCount, 1);
    const res2 = await db.run('UPDATE u SET email = ? WHERE id = ?;', ['a@x.com', 1]);
    assert.strictEqual(res2.rowCount, 1, 'setting a row to its own unique value is allowed');
    await db.close();
  });

  test('INSERT with duplicate primary key leaves no orphaned index entry', async () => {
    const db = await setup();
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'a@x.com', 1]);
    await assert.rejects(
      () => db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [1, 'orphan@x.com', 1]),
      /Unique constraint violation/
    );
    // 'orphan@x.com' must still be available
    await db.run('INSERT INTO u (id, email, n) VALUES (?, ?, ?);', [2, 'orphan@x.com', 1]);
    await db.close();
  });
});
