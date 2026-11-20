// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Row-level security on every way a statement can reach a table: joins, subqueries, WITH,
// views, UNION, index-only answers, RETURNING, ON CONFLICT and EXPLAIN.
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus } from './index.js';

interface Ctx {
  tenant: string;
}

const A: Ctx = { tenant: 'a' };
const B: Ctx = { tenant: 'b' };

/** Two tenants. Every table has a tenant column, and a policy that shows a tenant only its own rows. */
async function tenants(): Promise<{ db: Antopus; calls: { n: number } }> {
  const db = new Antopus(':memory:');
  await db.exec(`
    CREATE TABLE docs (id INTEGER PRIMARY KEY, tenant TEXT, author_id INTEGER, kind TEXT, title TEXT, rank INTEGER);
    CREATE TABLE authors (id INTEGER PRIMARY KEY, tenant TEXT, name TEXT, email TEXT UNIQUE);
    CREATE INDEX docs_author ON docs (author_id);
    CREATE INDEX docs_kind ON docs (kind);
    CREATE INDEX docs_rank ON docs (rank);
  `);
  await db.run(`INSERT INTO authors VALUES (1, 'a', 'ann', 'ann@a'), (2, 'b', 'bob', 'bob@b'), (3, 'a', 'amy', 'amy@a')`);
  // Doc 4 belongs to tenant b but points at tenant a's author 1; doc 5 (tenant a) points at tenant b's author
  await db.run(`INSERT INTO docs VALUES
    (1, 'a', 1, 'note', 'a-one', 10), (2, 'a', 3, 'memo', 'a-two', 40), (3, 'b', 2, 'note', 'b-one', 30),
    (4, 'b', 1, 'note', 'b-two', 50), (5, 'a', 2, 'note', 'a-three', 20), (6, 'b', 2, 'memo', 'b-secret', 60)`);
  const calls = { n: 0 };
  for (const table of ['docs', 'authors']) {
    db.policy<Ctx, { tenant: string }>(table, {
      name: `${table}_tenant`,
      for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      using: (ctx, row) => {
        calls.n++;
        return !!ctx && row.tenant === ctx.tenant;
      },
    });
  }
  return { db, calls };
}

const rows = async (db: Antopus, sql: string, ctx: Ctx | undefined, params: any[] = []) => (await db.query(sql, params, ctx)).rows;
/** No row of the other tenant may show up anywhere in a result */
const assertNoLeak = (result: unknown, forbidden: string[]) => {
  const text = JSON.stringify(result);
  for (const word of forbidden) assert.ok(!text.includes(word), `"${word}" leaked into ${text}`);
};
const B_ONLY = ['b-one', 'b-two', 'b-secret', 'bob'];

describe('Row-level security in queries', () => {
  test('a join applies the policy to both tables', async () => {
    const { db } = await tenants();
    // Index lookup on the inner side (authors by primary key)
    const inner = await rows(db, 'SELECT d.title, u.name FROM docs d JOIN authors u ON u.id = d.author_id ORDER BY d.id', A);
    // Doc 5 is a's, but its author is b's: the pair is not visible
    assert.deepStrictEqual(inner, [
      { title: 'a-one', name: 'ann' },
      { title: 'a-two', name: 'amy' },
    ]);
    // The other way round: docs found through the index on author_id
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, d.title FROM authors u JOIN docs d ON d.author_id = u.id ORDER BY d.id', A), [
      { name: 'ann', title: 'a-one' },
      { name: 'amy', title: 'a-two' },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, d.title FROM authors u JOIN docs d ON d.author_id = u.id ORDER BY d.id', B), [
      { name: 'bob', title: 'b-one' },
      { name: 'bob', title: 'b-secret' },
    ]);
    // A hash join (no index on docs.title / authors.name) and a join with no usable condition
    assertNoLeak(await rows(db, "SELECT d.title, u.name FROM authors u JOIN docs d ON d.title = u.name || '-one'", A), B_ONLY);
    const cross = await rows(db, 'SELECT d.title, u.name FROM docs d, authors u', A);
    assert.strictEqual(cross.length, 3 * 2);
    assertNoLeak(cross, B_ONLY);
    // Three tables, self join
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM docs x JOIN docs y ON y.author_id = x.author_id JOIN authors u ON u.id = y.author_id', B), [{ n: 4 }]);
    // Without a context nothing is visible at all
    assert.deepStrictEqual(await rows(db, 'SELECT d.title FROM docs d JOIN authors u ON u.id = d.author_id', undefined), []);
  });

  test('LEFT JOIN shows a hidden row of the other table as NULL, not as its values', async () => {
    const { db } = await tenants();
    assert.deepStrictEqual(await rows(db, 'SELECT d.title, u.name, u.email FROM docs d LEFT JOIN authors u ON u.id = d.author_id ORDER BY d.id', A), [
      { title: 'a-one', name: 'ann', email: 'ann@a' },
      { title: 'a-two', name: 'amy', email: 'amy@a' },
      { title: 'a-three', name: null, email: null },
    ]);
    // b's author 2 has docs, but tenant a's view of "authors without docs" must not count b's rows either way
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, COUNT(d.id) AS docs FROM authors u LEFT JOIN docs d ON d.author_id = u.id GROUP BY u.name ORDER BY u.name', A), [
      { name: 'amy', docs: 1 },
      { name: 'ann', docs: 1 },
    ]);
  });

  test('subqueries: IN, EXISTS and scalar ones see only permitted rows', async () => {
    const { db } = await tenants();
    // As b: author 1 belongs to a, so doc 4 does not qualify
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM docs WHERE author_id IN (SELECT id FROM authors) ORDER BY id', B), [{ title: 'b-one' }, { title: 'b-secret' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM docs d WHERE EXISTS (SELECT 1 FROM authors u WHERE u.id = d.author_id) ORDER BY id', A), [{ title: 'a-one' }, { title: 'a-two' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM docs d WHERE NOT EXISTS (SELECT 1 FROM authors u WHERE u.id = d.author_id)', A), [{ title: 'a-three' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT (SELECT COUNT(*) FROM docs) AS docs, (SELECT COUNT(*) FROM authors) AS authors, (SELECT MAX(rank) FROM docs) AS top', A), [{ docs: 3, authors: 2, top: 40 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT name, (SELECT COUNT(*) FROM docs d WHERE d.author_id = u.id) AS n FROM authors u ORDER BY id', A), [
      { name: 'ann', n: 1 },
      { name: 'amy', n: 1 },
    ]);
    // A subquery cannot be used to test for a hidden row's existence or value
    assert.deepStrictEqual(await rows(db, "SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM docs WHERE title = 'b-secret')", A), []);
    assert.deepStrictEqual(await rows(db, "SELECT (SELECT title FROM docs WHERE id = 6) AS t, (SELECT email FROM authors WHERE name LIKE 'b%') AS e", A), [{ t: null, e: null }]);
    assert.deepStrictEqual(await rows(db, 'SELECT s.title FROM (SELECT * FROM docs WHERE rank > 25) s ORDER BY s.rank', A), [{ title: 'a-two' }]);
  });

  test('WITH, WITH RECURSIVE and UNION', async () => {
    const { db } = await tenants();
    assert.deepStrictEqual(await rows(db, 'WITH mine AS (SELECT * FROM docs) SELECT COUNT(*) AS n, MAX(rank) AS top FROM mine', A), [{ n: 3, top: 40 }]);
    assert.deepStrictEqual(await rows(db, 'WITH mine AS (SELECT * FROM docs) SELECT m.title FROM mine m JOIN authors u ON u.id = m.author_id ORDER BY m.id', B), [{ title: 'b-one' }, { title: 'b-secret' }]);
    // Walk from doc to doc by rank: each step reads docs under the policy
    const walk = await rows(db, 'WITH RECURSIVE up(id, rank) AS (SELECT id, rank FROM docs WHERE rank = 10 UNION ALL SELECT d.id, d.rank FROM docs d JOIN up ON d.rank = up.rank + 10) SELECT id FROM up ORDER BY id', A);
    // 10 (doc 1) → 20 (doc 5) → 30 is b's doc 3: the walk ends there for tenant a
    assert.deepStrictEqual(walk, [{ id: 1 }, { id: 5 }]);
    const union = await rows(db, 'SELECT title AS label FROM docs UNION ALL SELECT name FROM authors UNION SELECT email FROM authors', A);
    assert.strictEqual(union.length, 3 + 2 + 2);
    assertNoLeak(union, B_ONLY);
  });

  test('a view runs with the context of whoever reads it', async () => {
    const { db } = await tenants();
    // Made without any context (by the application at start-up, say)
    await db.exec('CREATE VIEW doc_list AS SELECT d.id, d.title, u.name AS author FROM docs d LEFT JOIN authors u ON u.id = d.author_id');
    await db.exec('CREATE VIEW totals AS SELECT COUNT(*) AS n, SUM(rank) AS ranks FROM docs');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM doc_list ORDER BY id', A), [
      { id: 1, title: 'a-one', author: 'ann' },
      { id: 2, title: 'a-two', author: 'amy' },
      { id: 5, title: 'a-three', author: null },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM doc_list ORDER BY id', B), [
      { id: 3, title: 'b-one', author: 'bob' },
      { id: 4, title: 'b-two', author: null },
      { id: 6, title: 'b-secret', author: 'bob' },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM totals', A), [{ n: 3, ranks: 70 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM totals', B), [{ n: 3, ranks: 140 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM totals', undefined), [{ n: 0, ranks: null }]);
    // Joined to a table, inside a subquery, and through db.as()
    assert.deepStrictEqual(await rows(db, 'SELECT v.title FROM doc_list v JOIN docs d ON d.id = v.id WHERE d.rank > 25', A), [{ title: 'a-two' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM authors WHERE name IN (SELECT author FROM doc_list)', B), [{ n: 1 }]);
    assert.deepStrictEqual((await db.as(A).query('SELECT COUNT(*) AS n FROM doc_list')).rows, [{ n: 3 }]);
    assert.deepStrictEqual(await db.as(B).prepare('SELECT title FROM doc_list WHERE id = ?').all([1]), []);
  });

  test('answers that come from an index alone are not used when a policy has to see the rows', async () => {
    const { db } = await tenants();
    // Without a policy these counts would come from the index or the stored row count
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM docs', A), [{ n: 3 }]);
    assert.deepStrictEqual(await rows(db, "SELECT COUNT(*) AS n FROM docs WHERE kind = 'note'", A), [{ n: 2 }]);
    assert.deepStrictEqual(await rows(db, "SELECT COUNT(*) AS n FROM docs WHERE kind = 'note'", B), [{ n: 2 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM docs WHERE id > 2', A), [{ n: 1 }]);
    assert.deepStrictEqual(await rows(db, "SELECT COUNT(*) AS n FROM docs d WHERE d.kind IN ('note', 'memo')", A), [{ n: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM docs d WHERE d.id BETWEEN 1 AND 6 OR d.id = 0', B), [{ n: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT d.id FROM docs d WHERE d.author_id = 2', A), [{ id: 5 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM authors u JOIN docs d ON d.author_id = u.id', A), [{ n: 2 }]);
    // ORDER BY through the index, stopping at LIMIT: hidden rows are skipped, not counted
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM docs ORDER BY rank DESC LIMIT 2', A), [{ title: 'a-two' }, { title: 'a-three' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT d.title FROM docs d ORDER BY d.rank LIMIT 2', B), [{ title: 'b-one' }, { title: 'b-two' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT DISTINCT kind FROM docs ORDER BY kind', A), [{ kind: 'memo' }, { kind: 'note' }]);
    // The system (no policy applies) still gets the fast answers, and the true numbers
    await db.exec('CREATE TABLE open_table (id INTEGER PRIMARY KEY, kind TEXT); CREATE INDEX open_kind ON open_table (kind)');
    await db.run("INSERT INTO open_table VALUES (1, 'x'), (2, 'x'), (3, 'y')");
    assert.deepStrictEqual(await rows(db, "SELECT COUNT(*) AS n FROM open_table WHERE kind = 'x'", A), [{ n: 2 }]);
  });

  test('EXPLAIN reads no rows and shows nothing about hidden ones', async () => {
    const { db, calls } = await tenants();
    calls.n = 0;
    const statements = [
      'EXPLAIN SELECT d.title, u.name FROM docs d JOIN authors u ON u.id = d.author_id WHERE d.kind = ?',
      "EXPLAIN SELECT * FROM docs WHERE title = 'b-secret'",
      'EXPLAIN SELECT * FROM docs WHERE id IN (SELECT author_id FROM docs WHERE rank > 1) ORDER BY rank LIMIT 3',
      'EXPLAIN WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3) SELECT * FROM c JOIN docs d ON d.id = c.n',
      "EXPLAIN SELECT COUNT(*) FROM docs WHERE kind = 'note'",
      'EXPLAIN SELECT (SELECT MAX(rank) FROM docs) AS top',
    ];
    for (const sql of statements) {
      const plan = await rows(db, sql, A);
      assert.ok(plan.length > 0, sql);
      // No policy was asked about any row, so no row was read
      assert.strictEqual(calls.n, 0, sql);
      assertNoLeak(plan, ['b-one', 'b-two', 'bob', 'ann', 'a-one', 'bob@b']);
      // Row estimates of a restricted table are not shown either (they would count hidden rows)
      for (const step of plan) if (step.table === 'docs' || step.table === 'authors') assert.strictEqual(step.estimatedRows, null, sql);
    }
    // Explaining a write is not a thing: it must not run it
    await assert.rejects(() => db.query('EXPLAIN DELETE FROM docs', [], A), /EXPLAIN works on SELECT statements/);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM docs', [], B)).rows[0].n, 3);
  });

  test('a renamed table keeps its policies', async () => {
    const { db } = await tenants();
    await db.exec('ALTER TABLE docs RENAME TO papers');
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM papers ORDER BY id', A), [{ title: 'a-one' }, { title: 'a-two' }, { title: 'a-three' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM papers p JOIN authors u ON u.id = p.author_id', B), [{ n: 2 }]);
    await assert.rejects(() => db.run("UPDATE papers SET title = 'x' WHERE id = 1", [], B), /RLS violation/);
    await assert.rejects(() => db.run("INSERT INTO papers (id, tenant, title) VALUES (9, 'b', 'x')", [], A), /RLS violation/);
    // A rename that is rolled back leaves the table protected under its old name
    await db.exec('BEGIN');
    await db.exec('ALTER TABLE authors RENAME TO people');
    await db.exec('ROLLBACK');
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM authors ORDER BY id', A), [{ name: 'ann' }, { name: 'amy' }]);
  });
});

describe('Row-level security in writes', () => {
  test('RETURNING never hands back a row the SELECT policy hides', async () => {
    const { db } = await tenants();
    // A table where a tenant may insert for anyone but only read its own
    await db.exec('CREATE TABLE inbox (id INTEGER PRIMARY KEY, tenant TEXT, body TEXT)');
    db.policy<Ctx, { tenant: string }>('inbox', { for: ['SELECT'], using: (ctx, row) => row.tenant === ctx.tenant });
    assert.deepStrictEqual((await db.query("INSERT INTO inbox (tenant, body) VALUES ('a', 'mine') RETURNING id, body", [], A)).rows, [{ id: 1, body: 'mine' }]);
    await assert.rejects(() => db.query("INSERT INTO inbox (tenant, body) VALUES ('b', 'for b') RETURNING *", [], A), /RLS violation: RETURNING would show a row of "inbox" that its SELECT policy hides from you/);
    // The failed statement inserted nothing; without RETURNING the same insert is allowed
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM inbox', [], B)).rows[0].n, 0);
    await db.query("INSERT INTO inbox (tenant, body) VALUES ('b', 'for b')", [], A);
    assert.deepStrictEqual((await db.query('SELECT body FROM inbox', [], B)).rows, [{ body: 'for b' }]);
    // An UPDATE that moves a row out of sight cannot return it, and is undone
    await assert.rejects(() => db.query("UPDATE inbox SET tenant = 'b' WHERE id = 1 RETURNING *", [], A), /RETURNING would show a row/);
    assert.deepStrictEqual((await db.query('SELECT id, tenant FROM inbox', [], A)).rows, [{ id: 1, tenant: 'a' }]);
    // UPDATE and DELETE with RETURNING only reach (and return) visible rows
    assert.deepStrictEqual((await db.query("UPDATE inbox SET body = body || '!' RETURNING id, body", [], A)).rows, [{ id: 1, body: 'mine!' }]);
    assert.deepStrictEqual((await db.query('DELETE FROM inbox RETURNING id', [], A)).rows, [{ id: 1 }]);
    assert.deepStrictEqual((await db.query('SELECT body FROM inbox', [], B)).rows, [{ body: 'for b' }]);
    // A subquery inside RETURNING is under the policy as well
    assert.deepStrictEqual((await db.query("INSERT INTO inbox (tenant, body) VALUES ('a', 'x') RETURNING (SELECT COUNT(*) FROM inbox) AS visible, (SELECT COUNT(*) FROM docs) AS docs", [], A)).rows, [{ visible: 1, docs: 3 }]);
  });

  test('ON CONFLICT DO UPDATE applies the UPDATE policy to the row it would change', async () => {
    const { db } = await tenants();
    // Tenant a tries to take over b's author row through its unique e-mail
    await assert.rejects(
      () => db.query("INSERT INTO authors (id, tenant, name, email) VALUES (50, 'a', 'mallory', 'bob@b') ON CONFLICT (email) DO UPDATE SET tenant = 'a', name = excluded.name", [], A),
      /RLS violation: Unauthorized to UPDATE table "authors"/
    );
    await assert.rejects(() => db.query("INSERT INTO authors (id, tenant, name) VALUES (2, 'a', 'mallory') ON CONFLICT (id) DO UPDATE SET name = excluded.name RETURNING *", [], A), /RLS violation: Unauthorized to UPDATE/);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM authors WHERE id = 2', B), [{ id: 2, tenant: 'b', name: 'bob', email: 'bob@b' }]);
    // The row offered must itself be one the caller may insert, even when it would only lead to an update
    await assert.rejects(() => db.query("INSERT INTO authors (id, tenant, name) VALUES (1, 'b', 'x') ON CONFLICT (id) DO UPDATE SET name = 'x'", [], A), /RLS violation: Unauthorized to INSERT into table "authors"/);
    await assert.rejects(() => db.query("INSERT INTO authors (id, tenant, name) VALUES (1, 'b', 'x') ON CONFLICT (id) DO NOTHING", [], A), /RLS violation: Unauthorized to INSERT/);
    // DO NOTHING on a hidden row changes nothing and returns nothing of it
    const nothing = await db.query("INSERT INTO authors (id, tenant, name, email) VALUES (51, 'a', 'm', 'bob@b') ON CONFLICT (email) DO NOTHING RETURNING *", [], A);
    assert.deepStrictEqual(nothing.rows, []);
    assert.strictEqual(nothing.rowCount, 0);
    // On its own rows the upsert works, and RETURNING shows the result
    assert.deepStrictEqual((await db.query("INSERT INTO authors (id, tenant, name) VALUES (1, 'a', 'Ann') ON CONFLICT (id) DO UPDATE SET name = excluded.name RETURNING id, name", [], A)).rows, [{ id: 1, name: 'Ann' }]);
    // Values taken from a subquery in DO UPDATE come from visible rows only
    await db.query("INSERT INTO authors (id, tenant, name) VALUES (1, 'a', 'x') ON CONFLICT (id) DO UPDATE SET name = (SELECT COUNT(*) FROM docs) || ' docs'", [], A);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM authors WHERE id = 1', A), [{ name: '3 docs' }]);

    // A table with only an UPDATE policy: the upsert path is still checked against it
    await db.exec('CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT, owner TEXT)');
    await db.run("INSERT INTO settings VALUES ('theme', 'dark', 'b')");
    db.policy<Ctx, { owner: string }>('settings', { for: ['UPDATE'], using: (ctx, row) => row.owner === ctx.tenant });
    await assert.rejects(() => db.query("INSERT INTO settings VALUES ('theme', 'light', 'a') ON CONFLICT (name) DO UPDATE SET value = excluded.value", [], A), /RLS violation: Unauthorized to UPDATE table "settings"/);
    await db.query("INSERT INTO settings VALUES ('theme', 'light', 'b') ON CONFLICT (name) DO UPDATE SET value = excluded.value", [], B);
    assert.deepStrictEqual((await db.query('SELECT value FROM settings')).rows, [{ value: 'light' }]);
  });

  test('UPDATE and DELETE with conditions beyond the simple form only reach permitted rows', async () => {
    const { db } = await tenants();
    // Rows the caller cannot see do not match at all; the visible ones are changed
    assert.strictEqual((await db.query("UPDATE docs SET rank = rank + 1 WHERE kind = 'note' OR kind = 'memo'", [], A)).rowCount, 3);
    assert.deepStrictEqual((await db.query('SELECT id, rank FROM docs ORDER BY id', [], B)).rows, [
      { id: 3, rank: 30 },
      { id: 4, rank: 50 },
      { id: 6, rank: 60 },
    ]);
    assert.strictEqual((await db.query('UPDATE docs SET rank = 0 WHERE id IN (3, 4, 6)', [], A)).rowCount, 0);
    assert.strictEqual((await db.query('DELETE FROM docs WHERE id BETWEEN 1 AND 6 AND id != 1', [], A)).rowCount, 2);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM docs', [], B)).rows[0].n, 3);
    // The subquery in the condition is under the policy: b's authors are not in it for tenant a
    await db.run("INSERT INTO docs VALUES (7, 'a', 2, 'note', 'a-seven', 1)", [], A);
    assert.strictEqual((await db.query('DELETE FROM docs WHERE author_id IN (SELECT id FROM authors)', [], A)).rowCount, 1);
    assert.deepStrictEqual((await db.query('SELECT id FROM docs', [], A)).rows, [{ id: 7 }]);
    // A value computed from a subquery only counts visible rows
    await db.query('UPDATE docs SET rank = (SELECT COUNT(*) FROM docs) WHERE id >= 1', [], A);
    assert.deepStrictEqual((await db.query('SELECT rank FROM docs', [], A)).rows, [{ rank: 1 }]);

    // Visible but not updatable: the statement fails, as the simple form always has
    await db.exec('CREATE TABLE board (id INTEGER PRIMARY KEY, owner TEXT, text TEXT)');
    await db.run("INSERT INTO board VALUES (1, 'a', 'x'), (2, 'b', 'y')");
    db.policy<Ctx, { owner: string }>('board', { for: ['UPDATE', 'DELETE'], using: (ctx, row) => row.owner === ctx.tenant });
    await assert.rejects(() => db.query("UPDATE board SET text = text || '!' WHERE id IN (1, 2)", [], A), /RLS violation: Unauthorized to UPDATE table "board"/);
    await assert.rejects(() => db.query('DELETE FROM board WHERE id = 2 OR id = 99', [], A), /RLS violation: Unauthorized to DELETE from table "board"/);
    assert.deepStrictEqual((await db.query('SELECT text FROM board ORDER BY id')).rows, [{ text: 'x' }, { text: 'y' }]);
    assert.strictEqual((await db.query("UPDATE board SET text = text || '!' WHERE id IN (1)", [], A)).rowCount, 1);
  });

  test('a prepared statement made through db.as() cannot be run with another context', async () => {
    const { db } = await tenants();
    const scoped = db.as(A).prepare('SELECT title FROM docs d ORDER BY d.id');
    assert.deepStrictEqual(await scoped.all([], B), [{ title: 'a-one' }, { title: 'a-two' }, { title: 'a-three' }]);
    // One made on the database itself takes the context per run
    const open = db.prepare('SELECT COUNT(*) AS n FROM docs d JOIN authors u ON u.id = d.author_id');
    assert.deepStrictEqual(await open.get([], A), { n: 2 });
    assert.deepStrictEqual(await open.get([], B), { n: 2 });
    assert.deepStrictEqual(await open.get([]), { n: 0 });
  });
});
