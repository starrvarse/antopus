// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus } from './index.js';

async function clients(): Promise<Antopus> {
  const db = new Antopus(':memory:');
  await db.exec('CREATE TABLE clients (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT NOT NULL, email TEXT);');
  await db.run('INSERT INTO clients (user_id, name, email) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?);', [
    1, 'Acme Corp', 'ops@acme.io',
    1, 'Beta LLC', 'hi@beta.io',
    2, 'ACME Labs', null,
  ]);
  return db;
}

describe('Aggregates in SELECT', () => {
  test('COUNT(*), COUNT(col), SUM, AVG, MIN, MAX and aliases', async () => {
    const db = await clients();
    assert.deepStrictEqual((await db.query('SELECT COUNT(*) FROM clients;')).rows, [{ 'COUNT(*)': 3 }]);
    assert.deepStrictEqual((await db.query('SELECT count(email) AS n FROM clients;')).rows, [{ n: 2 }]);
    assert.deepStrictEqual((await db.query('SELECT SUM(user_id) total, AVG(user_id) avg, MIN(name) lo, MAX(id) hi FROM clients;')).rows, [
      { total: 4, avg: 4 / 3, lo: 'ACME Labs', hi: 3 },
    ]);
    assert.deepStrictEqual((await db.query('SELECT COUNT(DISTINCT user_id) AS n FROM clients;')).rows, [{ n: 2 }]);
    assert.deepStrictEqual((await db.query('SELECT COUNT(*) AS n FROM clients WHERE user_id = ?;', [1])).rows, [{ n: 2 }]);
    // No matching rows: COUNT is 0, SUM is NULL
    assert.deepStrictEqual((await db.query('SELECT COUNT(id) AS n, SUM(id) AS s FROM clients WHERE user_id = 9;')).rows, [{ n: 0, s: null }]);
  });

  test('GROUP BY with ORDER BY an aggregate', async () => {
    const db = await clients();
    const { rows } = await db.query('SELECT user_id, COUNT(*) AS n FROM clients GROUP BY user_id ORDER BY n DESC;');
    assert.deepStrictEqual(rows, [{ user_id: 1, n: 2 }, { user_id: 2, n: 1 }]);
    const byExpr = await db.query('SELECT user_id, COUNT(*) FROM clients GROUP BY user_id ORDER BY COUNT(*) ASC LIMIT 1;');
    assert.deepStrictEqual(byExpr.rows, [{ user_id: 2, 'COUNT(*)': 1 }]);
  });
});

describe('Functions in WHERE and SELECT', () => {
  test('LOWER(col) LIKE and UPPER(col) = ?', async () => {
    const db = await clients();
    const like = await db.query("SELECT name FROM clients WHERE LOWER(name) LIKE '%acme%' ORDER BY id;");
    assert.deepStrictEqual(like.rows, [{ name: 'Acme Corp' }, { name: 'ACME Labs' }]);
    const eq = await db.query('SELECT id FROM clients WHERE UPPER(email) = ?;', ['HI@BETA.IO']);
    assert.deepStrictEqual(eq.rows, [{ id: 2 }]);
    const both = await db.query('SELECT id FROM clients WHERE LOWER(email) = LOWER(?) AND user_id = ?;', ['OPS@ACME.IO', 1]);
    assert.deepStrictEqual(both.rows, [{ id: 1 }]);
  });

  test('scalar functions in the projection, IS NULL', async () => {
    const db = await clients();
    const { rows } = await db.query('SELECT UPPER(name) AS shout, LENGTH(name) len, COALESCE(email, ?) AS email FROM clients WHERE email IS NULL;', ['none']);
    assert.deepStrictEqual(rows, [{ shout: 'ACME LABS', len: 9, email: 'none' }]);
    assert.strictEqual((await db.query('SELECT id FROM clients WHERE email IS NOT NULL;')).rows.length, 2);
  });

  test('LIKE treats regex characters literally', async () => {
    const db = await clients();
    assert.strictEqual((await db.query("SELECT id FROM clients WHERE email LIKE 'ops@acme.i_';")).rows.length, 1);
    assert.strictEqual((await db.query("SELECT id FROM clients WHERE name LIKE 'Acme (%';")).rows.length, 0);
  });
});

describe('Generated keys on INSERT', () => {
  test('AUTOINCREMENT key left out of the column list', async () => {
    const db = await clients();
    const r = await db.run("INSERT INTO clients (user_id, name) VALUES (1, 'Gamma');");
    assert.strictEqual(r.insertId, 4);
  });

  test('INTEGER PRIMARY KEY without AUTOINCREMENT is generated too', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);');
    await db.run("INSERT INTO notes (id, body) VALUES (10, 'explicit');");
    const a = await db.run("INSERT INTO notes (body) VALUES ('a');");
    const b = await db.run("INSERT INTO notes (body) VALUES ('b');");
    assert.strictEqual(a.insertId, 11);
    assert.strictEqual(b.insertId, 12);
  });

  test('VALUES for every column, including the key', async () => {
    const db = await clients();
    await db.run("INSERT INTO clients VALUES (50, 3, 'Full', 'f@x.io');");
    assert.deepStrictEqual((await db.query('SELECT * FROM clients WHERE id = 50;')).rows, [{ id: 50, user_id: 3, name: 'Full', email: 'f@x.io' }]);
    await assert.rejects(db.run("INSERT INTO clients VALUES (1, 'x');"), /has 4 columns but 2 values/);
  });

  test('a TEXT primary key must be given', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);');
    await assert.rejects(db.run("INSERT INTO kv (v) VALUES ('x');"), /NOT NULL constraint failed for kv.k/);
  });
});

describe('UPDATE of the primary key', () => {
  test('moves the row and its index entries', async () => {
    const db = await clients();
    await db.exec('CREATE INDEX idx_user ON clients (user_id);');
    const r = await db.run('UPDATE clients SET id = 10 WHERE id = 1;');
    assert.strictEqual(r.rowCount, 1);
    assert.deepStrictEqual((await db.query('SELECT id FROM clients WHERE id = 1;')).rows, []);
    assert.deepStrictEqual((await db.query('SELECT name FROM clients WHERE id = 10;')).rows, [{ name: 'Acme Corp' }]);
    // The secondary index points at the new key
    assert.deepStrictEqual((await db.query('SELECT id FROM clients WHERE user_id = 1 ORDER BY id;')).rows, [{ id: 2 }, { id: 10 }]);
    // New generated keys stay ahead of it
    assert.strictEqual((await db.run("INSERT INTO clients (user_id, name) VALUES (5, 'Next');")).insertId, 11);
  });

  test('rejects duplicates', async () => {
    const db = await clients();
    await assert.rejects(db.run('UPDATE clients SET id = 2 WHERE id = 1;'), /duplicate key "2"/);
    await assert.rejects(db.run('UPDATE clients SET id = 7 WHERE user_id = 1;'), /Unique constraint violation/);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM clients;')).rows[0].n, 3);
  });
});

describe('ORDER BY an indexed column', () => {
  test('walks the index in order instead of sorting the table', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, kind TEXT);');
    await db.exec('CREATE INDEX idx_created ON events (created_at);');
    const values: number[] = [];
    await db.transaction(async () => {
      for (let i = 0; i < 2000; i++) {
        const t = (i * 7919) % 2000 - 500; // shuffled, including negatives
        values.push(t);
        await db.run('INSERT INTO events (created_at, kind) VALUES (?, ?);', [t, i % 2 ? 'a' : 'b']);
      }
    });
    values.sort((a, b) => a - b);

    const desc = await db.query('SELECT created_at FROM events ORDER BY created_at DESC LIMIT 10;');
    assert.deepStrictEqual(desc.rows.map(r => r.created_at), values.slice(-10).reverse());
    const asc = await db.query('SELECT created_at FROM events ORDER BY created_at ASC LIMIT 5 OFFSET 3;');
    assert.deepStrictEqual(asc.rows.map(r => r.created_at), values.slice(3, 8));
    const filtered = await db.query("SELECT created_at, kind FROM events WHERE kind = 'a' ORDER BY created_at DESC LIMIT 3;");
    assert.ok(filtered.rows.every(r => r.kind === 'a'));
    assert.ok(filtered.rows[0].created_at >= filtered.rows[1].created_at && filtered.rows[1].created_at >= filtered.rows[2].created_at);
  });

  test('rows without a value still sort (NULLs first ascending)', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER);');
    await db.exec('CREATE INDEX idx_v ON t (v);');
    await db.run('INSERT INTO t (v) VALUES (3), (NULL), (1);');
    assert.deepStrictEqual((await db.query('SELECT v FROM t ORDER BY v LIMIT 3;')).rows, [{ v: null }, { v: 1 }, { v: 3 }]);
  });
});
