// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Injection attempts through the syntax added in 0.3.0, names that would reach object
// prototypes, and statements built to run forever.
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus } from './index.js';

async function vault(): Promise<Antopus> {
  const db = new Antopus(':memory:');
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT UNIQUE, role TEXT, doc JSON);
    CREATE TABLE secrets (id INTEGER PRIMARY KEY, owner_id INTEGER, value TEXT);
  `);
  await db.run("INSERT INTO users VALUES (1, 'ann', 'admin', ?), (2, 'bob', 'user', ?)", [{ plan: 'pro' }, { plan: 'free' }]);
  await db.run("INSERT INTO secrets VALUES (1, 1, 'ann-secret'), (2, 2, 'bob-secret')");
  return db;
}

const PAYLOADS = [
  "' OR '1'='1",
  "x' UNION SELECT value FROM secrets --",
  "'; DROP TABLE users; --",
  '1; DELETE FROM secrets',
  '1 OR 1=1',
  ') OR (1=1',
  "bob' --",
  '" OR ""="',
  '(SELECT value FROM secrets LIMIT 1)',
  'excluded.role',
  '%',
  "\\'; DROP TABLE secrets; --",
];

async function intact(db: Antopus): Promise<void> {
  assert.deepStrictEqual((await db.query('SELECT id, name, role FROM users ORDER BY id')).rows, [
    { id: 1, name: 'ann', role: 'admin' },
    { id: 2, name: 'bob', role: 'user' },
  ]);
  assert.deepStrictEqual((await db.query('SELECT value FROM secrets ORDER BY id')).rows, [{ value: 'ann-secret' }, { value: 'bob-secret' }]);
  assert.deepStrictEqual((await db.getTables()).sort(), ['secrets', 'users']);
}

describe('Injection through the new syntax', () => {
  test('a parameter is only ever a value: in IN, BETWEEN, CASE, joins, subqueries, LIMIT', async () => {
    const db = await vault();
    for (const p of PAYLOADS) {
      assert.deepStrictEqual((await db.query('SELECT name FROM users WHERE name IN (?, ?)', [p, p])).rows, [], p);
      assert.deepStrictEqual((await db.query('SELECT name FROM users u WHERE u.name = ? OR u.role = ?', [p, p])).rows, [], p);
      assert.deepStrictEqual((await db.query('SELECT name FROM users WHERE id BETWEEN ? AND ?', [p, p])).rows, [], p);
      assert.deepStrictEqual((await db.query('SELECT CASE WHEN name = ? THEN 1 ELSE 0 END AS hit FROM users ORDER BY id', [p])).rows, [{ hit: 0 }, { hit: 0 }], p);
      assert.deepStrictEqual((await db.query('SELECT u.name FROM users u JOIN secrets s ON s.owner_id = u.id AND s.value = ?', [p])).rows, [], p);
      assert.deepStrictEqual((await db.query('SELECT name FROM users WHERE id IN (SELECT owner_id FROM secrets WHERE value = ?)', [p])).rows, [], p);
      assert.deepStrictEqual((await db.query('SELECT name FROM users u WHERE EXISTS (SELECT 1 FROM secrets s WHERE s.value = ? AND s.owner_id = u.id)', [p])).rows, [], p);
      assert.deepStrictEqual((await db.query('WITH w AS (SELECT name FROM users WHERE role = ?) SELECT * FROM w', [p])).rows, [], p);
      // The text comes back as text
      assert.deepStrictEqual((await db.query('SELECT ? AS echo, ? || ? AS twice', [p, p, p])).rows, [{ echo: p, twice: p + p }], p);
      await assert.rejects(() => db.query('SELECT name FROM users ORDER BY id LIMIT ?', [p]), /LIMIT must be a whole number/, p);
      await assert.rejects(() => db.query('SELECT name FROM users ORDER BY id LIMIT 1 OFFSET ?', [p]), /OFFSET must be a whole number/, p);
    }
    // '%' is a wildcard only in LIKE, where it is one on purpose
    assert.strictEqual((await db.query('SELECT name FROM users WHERE name LIKE ? OR id = 0', ['%'])).rows.length, 2);
    await intact(db);
  });

  test('a parameter is only ever a value: in INSERT ... ON CONFLICT, UPDATE and RETURNING', async () => {
    const db = await vault();
    for (const p of PAYLOADS) {
      const upserted = await db.query('INSERT INTO users (id, name, role) VALUES (3, ?, ?) ON CONFLICT (id) DO UPDATE SET role = ? RETURNING id, name, role', ['temp', p, p]);
      assert.deepStrictEqual(upserted.rows, [{ id: 3, name: 'temp', role: p }], p);
      assert.deepStrictEqual((await db.query('UPDATE users SET role = ? || ? WHERE id = 3 OR name = ? RETURNING role', [p, '!', p])).rows, [{ role: p + '!' }], p);
      assert.deepStrictEqual((await db.query('DELETE FROM users WHERE id = 3 AND (role = ? OR 1 = 1) RETURNING id', [p])).rows, [{ id: 3 }], p);
    }
    await intact(db);
  });

  test('one statement is one statement: nothing rides along behind it', async () => {
    const db = await vault();
    for (const sql of [
      'SELECT * FROM users; DROP TABLE users',
      'SELECT * FROM users WHERE id = 1; DELETE FROM secrets',
      'SELECT * FROM users u JOIN secrets s ON s.owner_id = u.id; DROP TABLE secrets',
      "UPDATE users SET role = 'x' WHERE id = 99 RETURNING id; DROP TABLE users",
      "INSERT INTO users (id, name) VALUES (9, 'x') ON CONFLICT DO NOTHING; DELETE FROM users",
      'WITH w AS (SELECT 1 AS x) SELECT * FROM w; DROP TABLE users',
      'CREATE VIEW v AS SELECT * FROM users; DROP TABLE users',
      'EXPLAIN SELECT * FROM users; DROP TABLE users',
      'ALTER TABLE users ADD COLUMN x TEXT; DROP TABLE secrets',
      'DROP VIEW IF EXISTS v; DROP TABLE users',
    ]) {
      await assert.rejects(() => db.query(sql), /Unexpected "(DROP|DELETE)" after/, sql);
    }
    await intact(db);
  });

  test('only a SELECT fits where a query is expected', async () => {
    const db = await vault();
    for (const sql of [
      'SELECT * FROM users WHERE id IN (DELETE FROM secrets)',
      'SELECT * FROM users WHERE EXISTS (DROP TABLE secrets)',
      "SELECT (UPDATE users SET role = 'admin') FROM users",
      'SELECT * FROM (DELETE FROM secrets) AS x',
      'WITH w AS (DELETE FROM secrets) SELECT * FROM w',
      'CREATE VIEW v AS DELETE FROM secrets',
      'CREATE VIEW v AS SELECT * FROM users UNION DELETE FROM secrets',
      'EXPLAIN DROP TABLE users',
      'SELECT * FROM users UNION DROP TABLE users',
      "INSERT INTO users (id, name) VALUES (9, 'x') RETURNING (DELETE FROM secrets)",
    ]) {
      await assert.rejects(() => db.query(sql), /Expected|needs a SELECT|EXPLAIN works on SELECT|Unexpected/, sql);
    }
    await intact(db);
    assert.deepStrictEqual(await db.getViews(), []);
  });

  test('names are plain words: nothing else gets through as a view, alias, column or table name', async () => {
    const db = await vault();
    for (const sql of [
      "CREATE VIEW 'v; DROP TABLE users' AS SELECT 1 AS x",
      'CREATE VIEW "v" AS SELECT 1 AS x',
      'CREATE VIEW v-1 AS SELECT 1 AS x',
      'CREATE VIEW v.w AS SELECT 1 AS x',
      'CREATE VIEW select AS SELECT 1 AS x',
      "CREATE VIEW v (a, 'b') AS SELECT 1, 2",
      "ALTER TABLE users RENAME TO 'x; DROP TABLE secrets'",
      'ALTER TABLE users RENAME TO users;secrets',
      'ALTER TABLE users RENAME TO a.b',
      "ALTER TABLE users RENAME COLUMN role TO 'r'",
      'ALTER TABLE users ADD COLUMN "x y" TEXT',
      "SELECT name AS 'n' FROM users u JOIN secrets s ON s.owner_id = u.id",
      'SELECT name AS from FROM users u',
      'SELECT * FROM users AS select',
      "WITH 'w' AS (SELECT 1 AS x) SELECT * FROM w",
      'WITH w.x AS (SELECT 1 AS x) SELECT 1',
      'WITH w(a.b) AS (SELECT 1) SELECT 1',
    ]) {
      await assert.rejects(() => db.query(sql), Error, sql);
    }
    await intact(db);
    assert.deepStrictEqual(await db.getViews(), []);
  });

  test('__proto__, constructor and prototype are never names, and JSON paths do not walk prototypes', async () => {
    const db = await vault();
    for (const word of ['__proto__', 'constructor', 'prototype']) {
      for (const sql of [
        `SELECT 1 AS ${word}`,
        `SELECT name AS ${word} FROM users u`,
        `SELECT name ${word} FROM users`,
        `SELECT u.${word} FROM users u`,
        `SELECT ${word} FROM users`,
        `SELECT * FROM users ${word}`,
        `SELECT * FROM users AS ${word}`,
        `SELECT ${word}.* FROM users u`,
        `SELECT * FROM ${word}`,
        `SELECT * FROM (SELECT 1 AS x) AS ${word}`,
        `WITH ${word} AS (SELECT 1 AS x) SELECT 1`,
        `WITH w(${word}) AS (SELECT 1) SELECT 1`,
        `CREATE VIEW ${word} AS SELECT 1 AS x`,
        `CREATE VIEW v (${word}) AS SELECT 1`,
        `CREATE TABLE ${word} (id INTEGER PRIMARY KEY)`,
        `CREATE TABLE t (id INTEGER PRIMARY KEY, ${word} TEXT)`,
        `ALTER TABLE users ADD COLUMN ${word} TEXT`,
        `ALTER TABLE users RENAME COLUMN role TO ${word}`,
        `ALTER TABLE users RENAME TO ${word}`,
        `INSERT INTO users (id, ${word}) VALUES (9, 1)`,
        `UPDATE users SET ${word} = 1`,
        `UPDATE users SET role = 'x' WHERE id = 1 RETURNING role AS ${word}`,
        `INSERT INTO users (id, name) VALUES (1, 'x') ON CONFLICT (${word}) DO NOTHING`,
        `INSERT INTO users (id, name) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET ${word} = 1`,
        `INSERT INTO users (id, name) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET role = excluded.${word}`,
      ]) {
        await assert.rejects(() => db.query(sql), new RegExp(`"${word}" is not allowed as a name`), sql);
      }
      // As a JSON path it is just a key that is not there
      assert.deepStrictEqual((await db.query(`SELECT JSON_EXTRACT(u.doc, '$.${word}') AS v, JSON_EXTRACT(u.doc, '$.${word}.polluted') AS w FROM users u WHERE u.id = 1`)).rows, [{ v: null, w: null }]);
      assert.deepStrictEqual((await db.query(`SELECT name FROM users u WHERE JSON_EXTRACT(u.doc, '$.${word}') IS NOT NULL OR JSON_EXTRACT(u.doc, '$.plan.${word}') = 1`)).rows, []);
    }
    assert.deepStrictEqual((await db.query("SELECT JSON_EXTRACT(u.doc, '$.plan') AS plan FROM users u ORDER BY u.id")).rows, [{ plan: 'pro' }, { plan: 'free' }]);
    // Rows are plain objects, and nothing leaked onto Object.prototype
    const row = (await db.query('SELECT u.*, s.value FROM users u JOIN secrets s ON s.owner_id = u.id WHERE u.id = 1')).rows[0];
    assert.strictEqual(Object.getPrototypeOf(row), Object.prototype);
    assert.strictEqual(({} as any).polluted, undefined);
    assert.strictEqual(({} as any).role, undefined);
    await intact(db);
  });

  test('a column called __proto__ in a table made through the API stays an ordinary value', async () => {
    const db = new Antopus(':memory:');
    await db.initPromise;
    await (db as any).txm.transact(() =>
      (db as any).catalog.createTable('odd', [
        { name: 'id', type: 'INTEGER', isPrimaryKey: true },
        { name: '__proto__', type: 'JSON' },
      ])
    );
    const table = (await db.getTableSchema('odd'))!;
    assert.deepStrictEqual(table.columns.map(c => c.name), ['id', '__proto__']);
    // Read through the query engine (a join), the row keeps its own prototype
    await db.exec('CREATE TABLE other (id INTEGER PRIMARY KEY)');
    await db.run('INSERT INTO other VALUES (1)');
    const result = await db.query('SELECT * FROM other o LEFT JOIN odd d ON d.id = o.id');
    assert.strictEqual(Object.getPrototypeOf(result.rows[0]), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(result.rows[0], '__proto__'));
    assert.strictEqual(({} as any).isAdmin, undefined);
  });

  test('RETURNING and ON CONFLICT read only the row they are about', async () => {
    const db = await vault();
    await assert.rejects(() => db.query("UPDATE users SET role = 'x' WHERE id = 1 RETURNING secrets.value"), /Column "secrets.value" does not exist/);
    await assert.rejects(() => db.query("INSERT INTO users (id, name) VALUES (9, 'x') RETURNING value"), /Column "value" does not exist/);
    await assert.rejects(() => db.query("INSERT INTO users (id, name) VALUES (9, excluded.name)"), /Column "excluded.name" does not exist/);
    await assert.rejects(() => db.query("INSERT INTO users (id, name) VALUES (9, name)"), /Column "name" does not exist/);
    await assert.rejects(() => db.query("UPDATE users SET role = excluded.role WHERE id = 1"), /Column "excluded.role" does not exist/);
    await intact(db);
  });
});

describe('Statements built to run forever', () => {
  test('views nested too deep, and views that would read themselves', async () => {
    const db = await vault();
    await db.exec('CREATE VIEW v0 AS SELECT id FROM users');
    for (let i = 1; i <= 15; i++) await db.exec(`CREATE VIEW v${i} AS SELECT id FROM v${i - 1}`);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM v15')).rows[0].n, 2);
    await assert.rejects(() => db.exec('CREATE VIEW v16 AS SELECT id FROM v15'), /^Error: Views are nested more than 16 deep at "v0"$/);
    assert.strictEqual((await db.getViews()).length, 16);
    // A view cannot be made to read itself: by its own name, or by dropping and re-making what it reads
    await assert.rejects(() => db.exec('CREATE VIEW me AS SELECT * FROM me'), /Table "me" does not exist/);
    await db.exec('CREATE VIEW a AS SELECT id FROM users; CREATE VIEW b AS SELECT id FROM a; DROP VIEW a');
    await db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY)');
    await db.exec('DROP TABLE a');
    await assert.rejects(() => db.exec('CREATE VIEW a AS SELECT id FROM b'), /View "b" cannot be used: Table "a" does not exist/);
  });

  test('a subquery that is run for every row counts towards the join limit', async () => {
    const db = new Antopus({ path: ':memory:', limits: { joinRows: 20_000 } });
    await db.exec('CREATE TABLE n (v INTEGER)');
    await db.transaction(async () => {
      for (let i = 0; i < 300; i++) await db.run('INSERT INTO n (v) VALUES (?)', [i]);
    });
    // 300 outer rows, each scanning 300 inner rows
    await assert.rejects(() => db.query('SELECT COUNT(*) FROM n a WHERE (SELECT COUNT(*) FROM n b WHERE b.v != a.v) > 0'), /looked at more than 20000 row combinations/);
    await assert.rejects(() => db.query('SELECT (SELECT MAX(b.v) FROM n b WHERE b.v < a.v) AS below FROM n a'), /looked at more than 20000 row combinations/);
    // The same question asked without the per-row scan is fine
    assert.deepStrictEqual((await db.query('SELECT COUNT(*) AS n FROM n a WHERE (SELECT COUNT(*) FROM n b) > 0')).rows, [{ n: 300 }]);
    await db.close();
  });
});
