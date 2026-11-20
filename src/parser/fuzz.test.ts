// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Random SQL-like input: the parser may accept it or refuse it with a plain Error, but it must
// never hang, overflow the stack or fail with a programming error (TypeError, RangeError).
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { SQLParser } from './sql.js';
import { Antopus } from '../index.js';

/** A small seeded generator, so a failure can be reproduced from its seed */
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

const WORDS = [
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'VIEW', 'DROP', 'ALTER', 'ADD', 'COLUMN',
  'RENAME', 'TO', 'PRIMARY', 'KEY', 'UNIQUE', 'NOT', 'NULL', 'ORDER', 'BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'IF', 'EXISTS', 'ON', 'AND', 'OR', 'LIKE', 'IN',
  'JOIN', 'INNER', 'LEFT', 'OUTER', 'CROSS', 'GROUP', 'HAVING', 'UNION', 'ALL', 'DISTINCT', 'AS', 'IS', 'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'WITH', 'RECURSIVE', 'CONFLICT', 'DO', 'NOTHING', 'RETURNING', 'EXPLAIN', 'BEGIN', 'COMMIT', 'ROLLBACK', 'excluded',
  't', 'u', 'a', 'b', 'c', 't.a', 'u.b', 't.', 'x', 'COUNT', 'SUM', 'MAX', 'LOWER', 'COALESCE', 'JSON_EXTRACT', 'true', 'false',
  '__proto__', 'constructor', 'prototype', 'toString',
  '(', ')', ',', ';', '*', '=', '!=', '<>', '<', '<=', '>', '>=', '+', '-', '/', '%', '||', '.', '?', '?', '?',
  '0', '1', '2', '-1', '3.5', '1e9', "'x'", "'%a%'", "'$.a'", "''", '"q"', "'unterminated", '--', '\n', '\\', '`', '[', ']', '{', '}', '@', '#', '$', '😀', '\u0000',
];

/** Statements that are valid, to be damaged: most random token lists die at the first token, these get deep into the parser */
const SEEDS = [
  'SELECT a, b FROM t WHERE a = 1 AND b LIKE ? ORDER BY a DESC LIMIT 5 OFFSET 2',
  'SELECT t.a, COUNT(*) AS n FROM t JOIN u ON u.a = t.a AND u.b > 1 LEFT JOIN t x ON x.a = u.b WHERE t.b IN (1, 2, ?) GROUP BY t.a HAVING COUNT(*) > 1 ORDER BY n DESC, t.a',
  'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r WHERE n BETWEEN 2 AND 4',
  "SELECT CASE WHEN a > 1 THEN 'x' WHEN a IS NULL THEN 'y' ELSE 'z' END AS k, (SELECT MAX(b) FROM u WHERE u.a = t.a) FROM t WHERE EXISTS (SELECT 1 FROM u) OR NOT (a = 2)",
  'INSERT INTO t (a, b) VALUES (1, ?), (2, 3) ON CONFLICT (a) DO UPDATE SET b = excluded.b + t.b WHERE t.b < 10 RETURNING a, b',
  'UPDATE t SET b = b + 1, c = ? WHERE a IN (SELECT a FROM u) RETURNING *',
  'DELETE FROM t WHERE a NOT IN (1, 2) AND (b IS NOT NULL OR c = ?) RETURNING a',
  'CREATE VIEW v (x, y) AS SELECT a, b FROM t UNION SELECT a, b FROM u',
  'CREATE TABLE IF NOT EXISTS z (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)',
  'ALTER TABLE t ADD COLUMN d TEXT UNIQUE',
  'ALTER TABLE t RENAME COLUMN a TO z',
  'EXPLAIN SELECT DISTINCT a FROM t x, u y WHERE x.a = y.a',
  'CREATE UNIQUE INDEX IF NOT EXISTS i ON t (a)',
];

function soup(random: () => number): string {
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const mode = random();
  if (mode < 0.35) {
    // Pure soup
    const n = 1 + Math.floor(random() * 40);
    return Array.from({ length: n }, () => pick(WORDS)).join(random() < 0.9 ? ' ' : '');
  }
  // A valid statement with tokens dropped, swapped, repeated or replaced
  const tokens = pick(SEEDS).split(/(\s+|[(),;])/).filter(p => p.trim() !== '');
  const edits = 1 + Math.floor(random() * 4);
  for (let e = 0; e < edits && tokens.length > 0; e++) {
    const at = Math.floor(random() * tokens.length);
    const kind = random();
    if (kind < 0.25) tokens.splice(at, 1);
    else if (kind < 0.5) tokens.splice(at, 0, pick(WORDS));
    else if (kind < 0.75) tokens[at] = pick(WORDS);
    else if (kind < 0.9) tokens.splice(at, 0, tokens[Math.floor(random() * tokens.length)]);
    else tokens.length = at;
  }
  return tokens.join(' ');
}

/** A clean refusal: an Error made by the parser or the engine with a message, not an engine bug */
function assertCleanError(err: unknown, sql: string): void {
  assert.ok(err instanceof Error, `threw a non-error for: ${sql}`);
  assert.strictEqual(Object.getPrototypeOf(err), Error.prototype, `${(err as Error).name}: ${(err as Error).message}\n  for: ${JSON.stringify(sql)}`);
  assert.ok((err as Error).message.length > 0, `empty message for: ${sql}`);
}

describe('Parser fuzzing', () => {
  test('60 000 random statements only ever give a result or a clean parse error', () => {
    const parser = new SQLParser();
    let accepted = 0;
    let refused = 0;
    const started = Date.now();
    for (let seed = 1; seed <= 60_000; seed++) {
      const sql = soup(rng(seed));
      try {
        parser.parse(sql);
        accepted++;
      } catch (err) {
        assertCleanError(err, `[seed ${seed}] ${sql}`);
        refused++;
      }
    }
    // Both happen, so the generator really reaches the grammar; and none of it is slow
    assert.ok(accepted > 500, `only ${accepted} statements were accepted`);
    assert.ok(refused > 20_000, `only ${refused} statements were refused`);
    assert.ok(Date.now() - started < 60_000, 'parsing must not be slow on odd input');
  });

  test('input built to exhaust the parser is refused, quickly', () => {
    const parser = new SQLParser();
    const hostile: [string, RegExp][] = [
      ['SELECT ' + '('.repeat(50_000) + '1' + ')'.repeat(50_000), /nested too deeply/],
      ['SELECT ' + '('.repeat(50_000), /nested too deeply/],
      ['SELECT * FROM t WHERE ' + 'NOT '.repeat(50_000) + 'a', /nested too deeply/],
      ['SELECT ' + '- '.repeat(50_000) + 'a FROM t', /nested too deeply/],
      ['SELECT ' + 'CASE WHEN '.repeat(5000) + '1', /nested too deeply/],
      ['SELECT ' + 'LOWER('.repeat(5000) + 'a', /nested too deeply/],
      ['SELECT * FROM t WHERE a IN ' + '(SELECT a FROM t WHERE a IN '.repeat(5000), /nested too deeply/],
      ['SELECT * FROM ' + '(SELECT * FROM '.repeat(5000) + 't', /nested too deeply/],
      ['WITH a AS (' + 'WITH a AS ('.repeat(5000) + 'SELECT 1', /nested too deeply/],
      ['SELECT 1' + ' + 1'.repeat(50_000), /too long: more than 1000 operations in a row/],
      ['SELECT 1' + ' = 1'.repeat(50_000), /too long/],
      ['SELECT 1' + ' * 1'.repeat(50_000), /too long/],
      ['SELECT 1' + ' UNION SELECT 1'.repeat(50_000), /Too many SELECTs joined by UNION/],
      ['SELECT * FROM t' + ' JOIN t'.repeat(50_000), /Too many tables in FROM/],
      ['SELECT * FROM t' + ', t'.repeat(50_000), /Too many tables in FROM/],
      ['CREATE TABLE t (a INT', /Unexpected end of SQL/],
      ['CREATE TABLE t (a INT DEFAULT', /Unexpected end of SQL/],
      ['INSERT INTO t VALUES (' + '?,'.repeat(100_000), /Expected a value/],
    ];
    for (const [sql, expected] of hostile) {
      const started = Date.now();
      assert.throws(() => parser.parse(sql), (err: unknown) => {
        assertCleanError(err, sql.slice(0, 60));
        return expected.test((err as Error).message);
      }, sql.slice(0, 60));
      assert.ok(Date.now() - started < 3000, `slow on: ${sql.slice(0, 60)}`);
    }
    // Long but flat input is fine: thousands of ANDs, ORs, list entries and rows
    const many = 20_000;
    for (const sql of [
      'SELECT * FROM t WHERE ' + Array.from({ length: many }, (_, i) => `a = ${i}`).join(' AND '),
      'SELECT * FROM t x WHERE ' + Array.from({ length: many }, (_, i) => `a = ${i}`).join(' OR '),
      `SELECT * FROM t WHERE a IN (${Array.from({ length: many }, () => '?').join(', ')})`,
      `INSERT INTO t (a) VALUES ${Array.from({ length: many }, () => '(?)').join(', ')}`,
    ]) {
      const started = Date.now();
      assert.ok(parser.parse(sql));
      assert.ok(Date.now() - started < 3000, `slow on a long flat statement (${sql.slice(0, 40)})`);
    }
  });

  test('whatever the parser accepts, the engine runs or refuses cleanly (and reads never change data)', async () => {
    const db = new Antopus({ path: ':memory:', limits: { recursion: 200, recursiveRows: 2000, joinRows: 20_000 } });
    await db.exec(`CREATE TABLE t (a INTEGER PRIMARY KEY, b INTEGER, c TEXT); CREATE TABLE u (a INTEGER PRIMARY KEY, b TEXT);
      CREATE INDEX t_b ON t (b); CREATE VIEW v (x, y) AS SELECT a, b FROM t`);
    for (let i = 1; i <= 12; i++) await db.run('INSERT INTO t VALUES (?, ?, ?)', [i, i % 4, i % 3 === 0 ? null : `c${i}`]);
    for (let i = 1; i <= 6; i++) await db.run('INSERT INTO u VALUES (?, ?)', [i * 2, `u${i}`]);
    const parser = new SQLParser();
    let ran = 0;
    for (let seed = 100_001; seed <= 140_000; seed++) {
      const sql = soup(rng(seed));
      let type: string;
      try {
        type = parser.parse(sql).type;
      } catch {
        continue;
      }
      // Only statements that read: writes and DDL would change what the next statements see
      if (type !== 'SELECT' && type !== 'QUERY' && type !== 'EXPLAIN') continue;
      try {
        const result = await db.query(sql, [1, 'c2', 3]);
        assert.ok(Array.isArray(result.rows), sql);
        ran++;
      } catch (err) {
        assertCleanError(err, `[seed ${seed}] ${sql}`);
      }
    }
    assert.ok(ran > 100, `only ${ran} generated queries ran`);
    assert.deepStrictEqual((await db.query('SELECT COUNT(*) AS n FROM t')).rows, [{ n: 12 }]);
    assert.strictEqual(({} as any).polluted, undefined);
    await db.close();
  });
});
