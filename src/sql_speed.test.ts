// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// EXPLAIN, and the fast paths behind it: each one is checked for the plan it reports, for
// giving the same rows as the slow way, and for really not reading the rows it claims to skip.
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus } from './index.js';

const N = 600;

/** `events` has indexes; `plain` holds the same rows without any, to compare results against */
async function events(): Promise<Antopus> {
  const db = new Antopus(':memory:');
  for (const table of ['events', 'plain']) {
    await db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, user_id INTEGER, kind TEXT, score INTEGER, rank INTEGER, code TEXT, note TEXT)`);
  }
  await db.exec(`CREATE INDEX ev_user ON events (user_id); CREATE INDEX ev_kind ON events (kind); CREATE INDEX ev_score ON events (score);
    CREATE INDEX ev_rank ON events (rank); CREATE UNIQUE INDEX ev_code ON events (code)`);
  await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  await db.transaction(async () => {
    for (let i = 1; i <= N; i++) {
      // user_id: 30 values. kind: 3 values. score: all different. rank: every 7th row has none, values repeat.
      const row = [i, i % 30, ['view', 'click', 'buy'][i % 3], (i * 7919) % 10007, i % 7 === 0 ? null : (i * 31) % 50, `c${i}`, i % 50 === 0 ? 'x'.repeat(500) + i : `n${i % 4}`];
      await db.run('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)', row);
      await db.run('INSERT INTO plain VALUES (?, ?, ?, ?, ?, ?, ?)', row);
    }
    for (let i = 0; i < 30; i++) await db.run('INSERT INTO users VALUES (?, ?)', [i, `user ${i}`]);
  });
  return db;
}

const rows = async (db: Antopus, sql: string, params: any[] = []) => (await db.query(sql, params)).rows;
const plan = async (db: Antopus, sql: string, params: any[] = []) => (await db.query(`EXPLAIN ${sql}`, params)).rows;

/** Run fn and report how many table rows were decoded meanwhile */
async function decoded<T>(db: Antopus, fn: () => Promise<T>): Promise<{ result: T; rows: number }> {
  const executor = (db as any).executor;
  const original = executor.deserializeRow;
  let n = 0;
  executor.deserializeRow = function (...args: any[]) {
    n++;
    return original.apply(this, args);
  };
  try {
    return { result: await fn(), rows: n };
  } finally {
    executor.deserializeRow = original;
  }
}

describe('EXPLAIN', () => {
  test('shows the lookup of a simple SELECT: primary key, index, range, scan', async () => {
    const db = await events();
    const byKey = await plan(db, 'SELECT * FROM events WHERE id = ?');
    assert.deepStrictEqual(byKey, [{ id: 1, parent: 0, table: 'events', scan: 'primary key lookup', index: null, join: null, estimatedRows: 1, detail: 'SEARCH events USING PRIMARY KEY (id = ?)' }]);
    const byIndex = await plan(db, 'SELECT * FROM events WHERE user_id = 3');
    assert.strictEqual(byIndex[0].scan, 'index lookup');
    assert.strictEqual(byIndex[0].index, 'ev_user');
    assert.strictEqual(byIndex[0].estimatedRows, 20);
    assert.match(byIndex[0].detail, /SEARCH events USING INDEX ev_user \(user_id = \?\)/);
    assert.strictEqual((await plan(db, 'SELECT * FROM events WHERE id > 10 AND id <= 20'))[0].scan, 'primary key range');
    const scan = await plan(db, "SELECT * FROM events WHERE note = 'n1'");
    assert.strictEqual(scan[0].scan, 'full scan');
    assert.strictEqual(scan[0].estimatedRows, N);
    // Sorting and limits are their own lines
    assert.deepStrictEqual((await plan(db, 'SELECT * FROM events WHERE user_id = 3 ORDER BY note LIMIT 5 OFFSET 2')).map(p => p.detail), [
      'SEARCH events USING INDEX ev_user (user_id = ?)',
      'SORT (note ASC)',
      'LIMIT 5 OFFSET 2',
    ]);
    assert.deepStrictEqual((await plan(db, 'SELECT kind, COUNT(*) FROM events GROUP BY kind')).map(p => p.detail), ['SCAN events', 'GROUP BY kind']);
    await assert.rejects(() => db.query('EXPLAIN SELECT * FROM nowhere'), /Table "nowhere" does not exist/);
    await assert.rejects(() => db.query('EXPLAIN INSERT INTO events (id) VALUES (1)'), /EXPLAIN works on SELECT statements/);
    // EXPLAIN QUERY PLAN is accepted as the same thing; nothing was run
    assert.strictEqual((await plan(db, 'SELECT * FROM events WHERE id = 1')).length, (await rows(db, 'EXPLAIN QUERY PLAN SELECT * FROM events WHERE id = 1')).length);
  });

  test('shows the join order, the join type and how each table is reached', async () => {
    const db = await events();
    const joined = await plan(db, "SELECT u.name, e.kind, p.note FROM users u JOIN events e ON e.user_id = u.id LEFT JOIN plain p ON p.id = e.id WHERE u.name = 'user 3'");
    assert.deepStrictEqual(joined.map(p => [p.table, p.join, p.scan, p.index]), [
      [null, null, null, null],
      ['users', null, 'full scan', null],
      ['events', 'INNER', 'index lookup', 'ev_user'],
      ['plain', 'LEFT', 'primary key lookup', null],
    ]);
    assert.match(joined[2].detail, /INNER JOIN SEARCH events AS e USING INDEX ev_user \(user_id = \?\)/);
    // No index on plain.user_id: a hash table is built on it once
    const hashed = await plan(db, 'SELECT u.name FROM users u JOIN plain p ON p.user_id = u.id');
    assert.deepStrictEqual([hashed[2].table, hashed[2].scan], ['plain', 'hash join']);
    assert.match(hashed[2].detail, /INNER JOIN HASH plain AS p ON p\.user_id = u\.id/);
    // No equality at all: every pair is compared
    const looped = await plan(db, 'SELECT u.name FROM users u JOIN plain p ON p.user_id < u.id');
    assert.strictEqual(looped[2].scan, 'nested loop');
    // Views, WITH tables and subqueries are steps with their own plan underneath
    await db.exec('CREATE VIEW buys AS SELECT id, user_id FROM events WHERE kind = ?'.replace('?', "'buy'"));
    const nested = await plan(db, 'WITH top AS (SELECT id FROM users WHERE id < 3) SELECT * FROM buys b JOIN top t ON t.id = b.user_id WHERE b.id IN (SELECT id FROM plain)');
    const details = nested.map(p => p.detail);
    assert.ok(details.includes('WITH top'), details.join('\n'));
    assert.ok(details.includes('VIEW buys'), details.join('\n'));
    assert.ok(details.includes('IN SUBQUERY'), details.join('\n'));
    assert.ok(details.some(d => /SEARCH events USING INDEX ev_kind \(kind = \?\)/.test(d)), details.join('\n'));
    // The view's own steps hang under the view's line
    const viewStep = nested.find(p => p.detail === 'VIEW buys')!;
    assert.ok(nested.some(p => p.parent === viewStep.id));
  });

  test('picks the index that finds the fewest rows (table statistics)', async () => {
    const db = await events();
    // kind has 3 different values (200 rows each), user_id has 30 (20 rows each)
    const stats = (db as any).executor.engine;
    const schema = (await db.getTableSchema('events'))!;
    assert.strictEqual(await stats.estimateDistinct(schema.indexes.get('kind')), 3);
    assert.strictEqual(await stats.estimateDistinct(schema.indexes.get('user_id')), 30);
    assert.strictEqual(await stats.estimateDistinct(schema.indexes.get('code')), N);
    for (const sql of [
      "SELECT id FROM events WHERE kind = 'buy' AND user_id = 3",
      "SELECT id FROM events WHERE user_id = 3 AND kind = 'buy'",
      "SELECT e.id FROM events e WHERE e.kind = 'buy' AND e.user_id = 3",
      "SELECT e.id FROM events e WHERE (e.kind = 'buy' AND e.user_id = 3) AND e.id > 0",
    ]) {
      const step = (await plan(db, sql)).find(p => p.table === 'events')!;
      assert.strictEqual(step.index, 'ev_user', sql);
      assert.strictEqual(step.estimatedRows, 20, sql);
      assert.deepStrictEqual(await rows(db, `${sql} ORDER BY id`), await rows(db, `${sql.replace(/events/g, 'plain')} ORDER BY id`), sql);
    }
    // A unique index beats both, and the primary key beats everything
    assert.strictEqual((await plan(db, "SELECT id FROM events WHERE kind = 'buy' AND code = 'c3' AND user_id = 3"))[0].index, 'ev_code');
    assert.strictEqual((await plan(db, "SELECT e.id FROM events e WHERE e.kind = 'buy' AND e.code = 'c3' AND e.id = 3"))[1].scan, 'primary key lookup');
    // The estimate follows the data: after many more rows of one user, kind is the better index for that user
    await db.transaction(async () => {
      for (let i = N + 1; i <= N + 3000; i++) await db.run('INSERT INTO events (id, user_id, kind, code) VALUES (?, ?, ?, ?)', [i, 3, `k${i}`, `c${i}`]);
    });
    assert.ok((await stats.estimateDistinct(schema.indexes.get('kind'))) > 500);
    assert.strictEqual((await plan(db, "SELECT id FROM events WHERE kind = 'buy' AND user_id = 3"))[0].index, 'ev_kind');
  });
});

describe('Fast paths give the same answers as the slow way', () => {
  test('COUNT(*) is answered from the index or the keys, without reading rows', async () => {
    const db = await events();
    const all = await rows(db, 'SELECT * FROM plain');
    const count = (keep: (row: any) => boolean) => all.filter(keep).length;

    const cases: [string, any[], number][] = [
      ['SELECT COUNT(*) AS n FROM events', [], N],
      ['SELECT COUNT(*) AS n FROM events WHERE user_id = ?', [7], count(r => r.user_id === 7)],
      ['SELECT COUNT(*) AS n FROM events WHERE user_id = ?', ['7'], count(r => r.user_id === 7)],
      ['SELECT COUNT(*) AS n FROM events WHERE user_id = ?', [999], 0],
      ["SELECT COUNT(*) AS n FROM events WHERE kind = 'buy'", [], 200],
      ['SELECT COUNT(*) AS n FROM events WHERE rank = ?', [12], count(r => r.rank === 12)],
      ['SELECT COUNT(*) AS n FROM events WHERE id > ?', [100], N - 100],
      ['SELECT COUNT(*) AS n FROM events WHERE id >= ? AND id < ?', [100, 200], 100],
      ['SELECT COUNT(*) AS n FROM events WHERE id > 10 AND id <= 20 AND id < 18', [], 7],
      ['SELECT COUNT(*) AS n FROM events WHERE id > ?', [N + 5], 0],
      // The general form (alias, IN, BETWEEN, OR-free conditions on indexed columns)
      ['SELECT COUNT(*) AS n FROM events e WHERE e.user_id IN (1, 2, ?)', [3], 60],
      ['SELECT COUNT(*) AS n FROM events e WHERE e.id BETWEEN 50 AND 59', [], 10],
      ["SELECT COUNT(*) AS n FROM events e WHERE e.code IN ('c1', 'c2', 'zz')", [], 2],
      ['SELECT COUNT(*) AS n FROM events e WHERE e.id IN (5, 6, 7, 99999)', [], 3],
      ['SELECT COUNT(*) AS n FROM users u JOIN events e ON e.user_id = u.id WHERE u.id < 2', [], 40],
    ];
    for (const [sql, params, expected] of cases) {
      const { result, rows: read } = await decoded(db, () => rows(db, sql, params));
      assert.deepStrictEqual(result, [{ n: expected }], sql);
      // The join reads its 2 users; everything else reads no row at all
      assert.ok(read <= 2, `${sql} decoded ${read} rows`);
      // Same number without the indexes
      assert.deepStrictEqual(await rows(db, sql.replace(/events/g, 'plain'), params), [{ n: expected }], `${sql} (no index)`);
      const steps = await plan(db, sql, params);
      assert.ok(steps.some(p => /index only|rows not read/.test(p.detail)), `${sql}: ${steps.map(p => p.detail).join(' / ')}`);
    }

    // Cases where rows have to be read are still right: another column in the condition, a NULL, a very long value
    assert.deepStrictEqual(await rows(db, "SELECT COUNT(*) AS n FROM events WHERE user_id = 7 AND note = 'n3'"), [{ n: count(r => r.user_id === 7 && r.note === 'n3') }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM events WHERE user_id = ?', [null]), [{ n: 0 }]);
    await db.exec('CREATE INDEX ev_note ON events (note)');
    const long = 'x'.repeat(500) + 50;
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM events WHERE note = ?', [long]), [{ n: 1 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM events e WHERE e.note IN (?, ?)', [long, 'n1']), [{ n: 1 + count(r => r.note === 'n1') }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM events WHERE note = ?', ['n1']), [{ n: count(r => r.note === 'n1') }]);
  });

  test('existence checks stop at the first index entry', async () => {
    const db = await events();
    const { result, rows: read } = await decoded(db, () => rows(db, 'SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM events e WHERE e.user_id = u.id AND e.id > 0) AND u.id < 3 ORDER BY u.id'));
    assert.deepStrictEqual(result, [{ id: 0 }, { id: 1 }, { id: 2 }]);
    // Not one row is read: users come from their keys, events from the index
    assert.strictEqual(read, 0);
    const named = await decoded(db, () => rows(db, "SELECT u.name FROM users u WHERE EXISTS (SELECT 1 FROM events e WHERE e.user_id = u.id) AND u.name = 'user 4'"));
    assert.deepStrictEqual(named.result, [{ name: 'user 4' }]);
    assert.strictEqual(named.rows, 30, 'the users are read for their names, the events are not');
    const none = await decoded(db, () => rows(db, "SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM events WHERE code = 'c77')"));
    assert.deepStrictEqual(none.result, [{ found: 1 }]);
    assert.strictEqual(none.rows, 0);
  });

  test('ORDER BY an indexed column with LIMIT walks the index and stops', async () => {
    const db = await events();
    const check = async (sql: string, params: any[] = [], maxRead = 40) => {
      const { result, rows: read } = await decoded(db, () => rows(db, sql, params));
      const slow = await rows(db, sql.replace(/events/g, 'plain'), params);
      assert.deepStrictEqual(result, slow, sql);
      assert.ok(read <= maxRead, `${sql} decoded ${read} rows`);
      return result;
    };
    // score: every row has one, all different (so the order is fully determined)
    assert.strictEqual((await check('SELECT id, score FROM events ORDER BY score LIMIT 10')).length, 10);
    await check('SELECT id, score FROM events ORDER BY score DESC LIMIT 10');
    await check('SELECT id, score FROM events ORDER BY score DESC LIMIT 5 OFFSET 20');
    await check('SELECT e.id, e.score FROM events e ORDER BY e.score LIMIT ?', [7]);
    await check('SELECT * FROM events e ORDER BY e.score DESC LIMIT 3');
    await check('SELECT e.id, u.name FROM events e JOIN users u ON u.id = e.user_id ORDER BY e.score DESC LIMIT 6', [], 40);
    // With a condition that is checked per row while walking
    await check("SELECT id FROM events WHERE kind = 'buy' AND note != 'n1' ORDER BY code LIMIT 4", [], N);
    await check("SELECT e.id FROM events e WHERE e.note = 'n2' OR e.note = 'n3' ORDER BY e.score LIMIT 5", [], 60);
    // The primary key, both ways, with a range
    await check('SELECT id FROM events ORDER BY id DESC LIMIT 5', [], 5);
    await check('SELECT e.id FROM events e WHERE e.id > 50 ORDER BY e.id DESC LIMIT 5', [], 5);
    await check('SELECT e.id FROM events e WHERE e.id BETWEEN 10 AND 300 ORDER BY e.id LIMIT 5', [], 5);
    assert.strictEqual((await plan(db, 'SELECT id, score FROM events ORDER BY score DESC LIMIT 10'))[0].scan, 'index order');
    assert.strictEqual((await plan(db, 'SELECT e.id FROM events e ORDER BY e.score LIMIT 10'))[1].scan, 'index order');

    // rank: some rows have none (they sort first), values repeat. Going down the index is still
    // right; ties may come in any order, so compare the ranks and check the ids belong to them
    for (const sql of ['SELECT id, rank FROM events ORDER BY rank DESC LIMIT 25', 'SELECT e.id, e.rank FROM events e ORDER BY e.rank DESC LIMIT 25']) {
      const { result, rows: read } = await decoded(db, () => rows(db, sql));
      const slow = await rows(db, sql.replace(/events/g, 'plain'));
      assert.deepStrictEqual(result.map(r => r.rank), slow.map(r => r.rank), sql);
      for (const r of result) assert.strictEqual((r.id * 31) % 50, r.rank);
      assert.ok(read <= 40, `${sql} decoded ${read} rows`);
    }
    // Going up, the rows without a rank come first: that needs the sort, and gives the same as without index
    const up = 'SELECT id, rank FROM events ORDER BY rank LIMIT 100';
    assert.deepStrictEqual((await rows(db, up)).map(r => r.rank), (await rows(db, up.replace('events', 'plain'))).map(r => r.rank));
    assert.strictEqual((await rows(db, up)).filter(r => r.rank === null).length, 85);
    // Going down past the last value reaches the rows without one
    const allDown = await rows(db, 'SELECT e.id, e.rank FROM events e ORDER BY e.rank DESC LIMIT 600');
    assert.strictEqual(allDown.length, N);
    assert.deepStrictEqual(allDown.map(r => r.rank), (await rows(db, 'SELECT id, rank FROM plain ORDER BY rank DESC')).map(r => r.rank));
    assert.strictEqual((await rows(db, 'SELECT id FROM events ORDER BY rank DESC LIMIT 600')).length, N);
  });

  test('ORDER BY through an index falls back to sorting when the index is not in that order', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE mixed (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX mixed_v ON mixed (v)');
    // Numbers, text, a very long text (stored hashed in the index) and a boolean in one column
    const values: any[] = [5, 'pear', 'x'.repeat(600), 2, 'apple', true, 11];
    for (let i = 0; i < values.length; i++) await db.run('INSERT INTO mixed VALUES (?, ?)', [i + 1, values[i]]);
    await db.exec('CREATE TABLE mixed_plain (id INTEGER PRIMARY KEY, v TEXT)');
    for (let i = 0; i < values.length; i++) await db.run('INSERT INTO mixed_plain VALUES (?, ?)', [i + 1, values[i]]);
    for (const sql of ['SELECT m.id FROM mixed m ORDER BY m.v LIMIT 7', 'SELECT m.id FROM mixed m ORDER BY m.v DESC LIMIT 7', 'SELECT m.id FROM mixed m ORDER BY m.v LIMIT 3']) {
      assert.deepStrictEqual((await db.query(sql)).rows, (await db.query(sql.replace('mixed', 'mixed_plain'))).rows, sql);
    }
  });

  test('IN with several values on an indexed column is one pass, with the rows of the single lookups', async () => {
    const db = await events();
    const wanted = [3, 17, 3, 29, 404];
    const single = [];
    for (const u of [3, 17, 29]) single.push(...(await rows(db, 'SELECT id FROM events WHERE user_id = ?', [u])));
    const { result, rows: read } = await decoded(db, () => rows(db, 'SELECT id FROM events WHERE user_id IN (?, ?, ?, ?, ?)', wanted));
    assert.deepStrictEqual(result, single);
    assert.strictEqual(read, 0, 'id and user_id come from the index');
    const full = await decoded(db, () => rows(db, 'SELECT id, note FROM events WHERE user_id IN (?, ?, ?, ?, ?) ORDER BY id', wanted));
    assert.strictEqual(full.rows, 60, 'only the matching rows are read');
    assert.deepStrictEqual(full.result, await rows(db, 'SELECT id, note FROM plain WHERE user_id IN (?, ?, ?, ?, ?) ORDER BY id', wanted));
    const step = (await plan(db, 'SELECT id, note FROM events WHERE user_id IN (?, ?, ?, ?, ?)', wanted))[1];
    assert.deepStrictEqual([step.scan, step.index], ['index lookup', 'ev_user']);
    assert.match(step.detail, /user_id IN 5 values, one pass/);

    // Primary keys: looked up in key order whatever order they were given in
    const keys = [400, 2, 399, 2, 9999, 401, '7'];
    const byKey = await decoded(db, () => rows(db, `SELECT id, kind FROM events WHERE id IN (${keys.map(() => '?').join(', ')})`, keys));
    assert.deepStrictEqual(byKey.result.map(r => r.id), [2, 7, 399, 400, 401]);
    assert.strictEqual(byKey.rows, 5);
    // The unique index, text values
    assert.deepStrictEqual(await rows(db, "SELECT id FROM events WHERE code IN ('c9', 'c10', 'nope') ORDER BY id"), [{ id: 9 }, { id: 10 }]);
    // IN (SELECT ...) feeds the same lookup
    const sub = await decoded(db, () => rows(db, "SELECT COUNT(*) AS n FROM events WHERE user_id IN (SELECT id FROM users WHERE name LIKE 'user 1%')"));
    assert.deepStrictEqual(sub.result, [{ n: 11 * 20 }]);
    assert.strictEqual(sub.rows, 30, 'the users are read, the events are counted from the index');
    // A long list that is not worth the lookups falls back to a scan and still gives the same rows
    const many = Array.from({ length: 400 }, (_, i) => i);
    assert.strictEqual((await rows(db, `SELECT id FROM events WHERE user_id IN (${many.join(', ')})`)).length, N);
    assert.strictEqual((await plan(db, `SELECT id FROM events WHERE user_id IN (${many.join(', ')})`))[1].scan.startsWith('full scan'), true);
  });

  test('BTree.getMany finds keys leaf by leaf', async () => {
    const db = await events();
    const tree = (await db.getTableSchema('events'))!.btree;
    const keys = [1, 2, 3, 250, 251, 599, 600, 601, 100000];
    const found = await tree.getMany(keys);
    assert.deepStrictEqual(found.map(v => v !== null), [true, true, true, true, true, true, true, false, false]);
    for (let i = 0; i < keys.length; i++) assert.deepStrictEqual(found[i], await tree.get(keys[i]));
    assert.deepStrictEqual(await tree.getMany([]), []);
    // Every key, and every other key, across all leaves
    const all = Array.from({ length: N }, (_, i) => i + 1);
    assert.ok((await tree.getMany(all)).every(v => v !== null));
    const odd = all.filter(k => k % 2 === 1).map(k => k + 0.5);
    assert.ok((await tree.getMany(odd)).every(v => v === null));
  });
});
