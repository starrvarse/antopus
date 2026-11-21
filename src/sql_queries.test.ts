// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// SELECT beyond the simple form: joins, subqueries, WITH, UNION, expressions. Every expected
// result below was worked out by hand from the small tables in shop().
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus } from './index.js';

async function shop(): Promise<Antopus> {
  const db = new Antopus(':memory:');
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, team_id INTEGER, age INTEGER);
    CREATE TABLE teams (id INTEGER PRIMARY KEY, title TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total REAL);
    CREATE INDEX orders_user ON orders (user_id);
  `);
  await db.run("INSERT INTO teams VALUES (1, 'red'), (2, 'blue'), (3, 'empty')");
  await db.run("INSERT INTO users VALUES (1, 'ann', 1, 30), (2, 'bob', 1, 25), (3, 'cy', 2, 41), (4, 'dee', NULL, NULL)");
  // Order 4 belongs to a user that does not exist
  await db.run('INSERT INTO orders VALUES (1, 1, 10.5), (2, 1, 20), (3, 3, 7), (4, 9, 1)');
  return db;
}

const rows = async (db: Antopus, sql: string, params: any[] = []) => (await db.query(sql, params)).rows;

describe('Joins', () => {
  test('INNER JOIN with table aliases and qualified columns', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, t.title FROM users u JOIN teams t ON t.id = u.team_id ORDER BY u.id'), [
      { name: 'ann', title: 'red' },
      { name: 'bob', title: 'red' },
      { name: 'cy', title: 'blue' },
    ]);
    // INNER JOIN spelled out, AS for the alias, the table name as qualifier
    assert.deepStrictEqual(await rows(db, 'SELECT users.name FROM users INNER JOIN teams AS t ON t.id = users.team_id WHERE t.title = ? ORDER BY users.name', ['red']), [{ name: 'ann' }, { name: 'bob' }]);
  });

  test('LEFT JOIN keeps rows without a match, with NULLs', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, t.title FROM users u LEFT JOIN teams t ON t.id = u.team_id ORDER BY u.id'), [
      { name: 'ann', title: 'red' },
      { name: 'bob', title: 'red' },
      { name: 'cy', title: 'blue' },
      { name: 'dee', title: null },
    ]);
    // LEFT OUTER JOIN is the same thing; a WHERE on the optional side is checked after the join
    assert.deepStrictEqual(await rows(db, 'SELECT t.title FROM teams t LEFT OUTER JOIN users u ON u.team_id = t.id WHERE u.id IS NULL'), [{ title: 'empty' }]);
    // A condition in ON only decides what matches: every team stays
    assert.deepStrictEqual(await rows(db, 'SELECT t.title, u.name FROM teams t LEFT JOIN users u ON u.team_id = t.id AND u.age > 28 ORDER BY t.id'), [
      { title: 'red', name: 'ann' },
      { title: 'blue', name: 'cy' },
      { title: 'empty', name: null },
    ]);
  });

  test('ON with equality and extra conditions', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, o.total FROM users u INNER JOIN orders o ON o.user_id = u.id AND o.total > 8 ORDER BY o.total DESC'), [
      { name: 'ann', total: 20 },
      { name: 'ann', total: 10.5 },
    ]);
  });

  test('several joins in one statement, with GROUP BY', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT t.title, u.name, SUM(o.total) AS spent FROM users u JOIN orders o ON o.user_id = u.id JOIN teams t ON t.id = u.team_id GROUP BY u.name ORDER BY spent'), [
      { title: 'blue', name: 'cy', spent: 7 },
      { title: 'red', name: 'ann', spent: 30.5 },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT t.title, COUNT(o.id) AS orders FROM teams t LEFT JOIN users u ON u.team_id = t.id LEFT JOIN orders o ON o.user_id = u.id GROUP BY t.title ORDER BY t.title'), [
      { title: 'blue', orders: 1 },
      { title: 'empty', orders: 0 },
      { title: 'red', orders: 2 },
    ]);
  });

  test('SELECT a.*, b.x and SELECT * over a join', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT u.*, t.title FROM users u JOIN teams t ON t.id = u.team_id WHERE u.id = 3'), [{ id: 3, name: 'cy', team_id: 2, age: 41, title: 'blue' }]);
    // Both tables have "id": the second one is named with its table
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM users u JOIN teams t ON t.id = u.team_id WHERE u.id = 3'), [{ id: 3, name: 'cy', team_id: 2, age: 41, 't.id': 2, title: 'blue' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT u.id, t.id FROM users u JOIN teams t ON t.id = u.team_id WHERE u.id = 3'), [{ id: 3, 't.id': 2 }]);
  });

  test('a join without an index on either side (hash join) and a self join', async () => {
    const db = await shop();
    // users.team_id has no index and teams is joined on title, which has none
    assert.deepStrictEqual(await rows(db, "SELECT u.name FROM teams t JOIN users u ON u.team_id = t.id WHERE t.title = 'red' ORDER BY u.name"), [{ name: 'ann' }, { name: 'bob' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT a.name AS a, b.name AS b FROM users a JOIN users b ON b.team_id = a.team_id AND b.id > a.id'), [{ a: 'ann', b: 'bob' }]);
    // Text and number compare as equal when they mean the same number
    await db.exec("CREATE TABLE tags (user_ref TEXT, tag TEXT); INSERT INTO tags (user_ref, tag) VALUES ('1', 'vip'), ('3', 'new'), ('x', 'bad')");
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, g.tag FROM users u JOIN tags g ON g.user_ref = u.id ORDER BY u.id'), [
      { name: 'ann', tag: 'vip' },
      { name: 'cy', tag: 'new' },
    ]);
  });

  test('CROSS JOIN, comma join and a join without a usable condition', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users CROSS JOIN teams'), [{ n: 12 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users u, teams t WHERE t.id = u.team_id'), [{ n: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, t.title FROM users u JOIN teams t ON t.id > u.team_id ORDER BY u.id, t.id'), [
      { name: 'ann', title: 'blue' },
      { name: 'ann', title: 'empty' },
      { name: 'bob', title: 'blue' },
      { name: 'bob', title: 'empty' },
      { name: 'cy', title: 'empty' },
    ]);
  });

  test('join mistakes are named', async () => {
    const db = await shop();
    await assert.rejects(() => db.query('SELECT id FROM users u JOIN teams t ON t.id = u.team_id'), /Column "id" is in both "u" and "t": write it as table.column/);
    await assert.rejects(() => db.query('SELECT u.nope FROM users u'), /Column "nope" does not exist in "u"/);
    await assert.rejects(() => db.query('SELECT x.name FROM users u'), /Column "x.name" does not exist/);
    await assert.rejects(() => db.query('SELECT * FROM users u JOIN users u ON u.id = u.id'), /"u" names two tables in FROM/);
    await assert.rejects(() => db.query('SELECT * FROM users u JOIN missing m ON m.id = u.id'), /Table "missing" does not exist/);
    await assert.rejects(() => db.query('SELECT * FROM users u LEFT JOIN teams t'), /LEFT JOIN needs an ON condition/);
    await assert.rejects(() => db.query('SELECT * FROM users u RIGHT JOIN teams t ON t.id = u.team_id'), /RIGHT JOIN is not supported/);
    await assert.rejects(() => db.query('SELECT * FROM users u JOIN teams t USING (id)'), /USING is not supported/);
    // A condition of ON cannot read a table that is joined later
    await assert.rejects(() => db.query('SELECT * FROM users u JOIN teams t ON t.id = o.user_id JOIN orders o ON o.user_id = u.id'), /Column "o.user_id" does not exist/);
  });
});

describe('WHERE: OR, parentheses, BETWEEN, IN, IS NULL, CASE, arithmetic', () => {
  test('OR and parentheses', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, "SELECT name FROM users WHERE age > 40 OR name = 'bob' ORDER BY name"), [{ name: 'bob' }, { name: 'cy' }]);
    // AND binds tighter than OR; parentheses change that
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM users WHERE team_id = 1 AND age > 28 OR id = 4 ORDER BY id'), [{ id: 1 }, { id: 4 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM users WHERE team_id = 1 AND (age > 28 OR id = 4) ORDER BY id'), [{ id: 1 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM users WHERE NOT (team_id = 1) ORDER BY id'), [{ id: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM users WHERE (id = ? OR id = ?) AND age < ?', [1, 2, 30]), [{ id: 2 }]);
  });

  test('BETWEEN and NOT BETWEEN', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE age BETWEEN 25 AND 30 ORDER BY name'), [{ name: 'ann' }, { name: 'bob' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE age NOT BETWEEN ? AND ?', [25, 30]), [{ name: 'cy' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM orders WHERE id BETWEEN 2 AND 3 AND total BETWEEN 5 AND 8'), [{ id: 3 }]);
  });

  test('IN (list) and NOT IN, with NULL the way SQL has it', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE id IN (1, 3, ?) ORDER BY id', [4]), [{ name: 'ann' }, { name: 'cy' }, { name: 'dee' }]);
    assert.deepStrictEqual(await rows(db, "SELECT name FROM users WHERE name IN ('bob', 'zed')"), [{ name: 'bob' }]);
    // dee's team is NULL: neither IN nor NOT IN is true for her
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE team_id NOT IN (1)'), [{ name: 'cy' }]);
    // A NULL in the list makes NOT IN unknown for everything that is not in it
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE id NOT IN (1, NULL)'), []);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE id IN ()'), []);
    // Through the index on orders.user_id (one pass) and through the primary key
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM orders WHERE user_id IN (3, 1, 3, 77) ORDER BY id'), [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assert.deepStrictEqual(await rows(db, "SELECT id FROM orders WHERE id IN (4, '2', 2, 99)"), [{ id: 2 }, { id: 4 }]);
  });

  test('IS NULL / IS NOT NULL inside larger conditions', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE team_id IS NULL OR age > 40 ORDER BY name'), [{ name: 'cy' }, { name: 'dee' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE (age IS NOT NULL) AND NOT (age > 26) ORDER BY name'), [{ name: 'bob' }]);
    // In the full expression syntax a comparison with NULL is never true
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE age < 26 OR age != 25 ORDER BY name'), [{ name: 'ann' }, { name: 'bob' }, { name: 'cy' }]);
  });

  test('CASE WHEN, searched and simple', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, "SELECT name, CASE WHEN age >= 30 THEN 'senior' WHEN age IS NULL THEN 'unknown' ELSE 'junior' END AS band FROM users ORDER BY id"), [
      { name: 'ann', band: 'senior' },
      { name: 'bob', band: 'junior' },
      { name: 'cy', band: 'senior' },
      { name: 'dee', band: 'unknown' },
    ]);
    assert.deepStrictEqual(await rows(db, "SELECT CASE team_id WHEN 1 THEN 'one' WHEN 2 THEN 'two' END AS t FROM users ORDER BY id"), [{ t: 'one' }, { t: 'one' }, { t: 'two' }, { t: null }]);
    // In WHERE, ORDER BY and inside an aggregate
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE CASE WHEN age > 28 THEN 1 ELSE 0 END = 1 ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, name', ['cy']), [{ name: 'cy' }, { name: 'ann' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT SUM(CASE WHEN total > 8 THEN 1 ELSE 0 END) AS big FROM orders'), [{ big: 2 }]);
    await assert.rejects(() => db.query('SELECT CASE WHEN age > 1 FROM users'), /Expected THEN/);
  });

  test('arithmetic, string concatenation and negative numbers', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT 1 + 2 * 3 AS a, (1 + 2) * 3 AS b, 10 - 4 - 3 AS c, 7 / 2 AS d, 7 % 4 AS e, 5 / 0 AS f'), [{ a: 7, b: 9, c: 3, d: 3.5, e: 3, f: null }]);
    assert.deepStrictEqual(await rows(db, 'SELECT age-1 AS a, -age AS b, age - -1 AS c, age + NULL AS d FROM users WHERE id = 1'), [{ a: 29, b: -30, c: 31, d: null }]);
    assert.deepStrictEqual(await rows(db, "SELECT name || '@' || team_id AS tag FROM users WHERE id <= 2 ORDER BY id"), [{ tag: 'ann@1' }, { tag: 'bob@1' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM orders WHERE total * 2 > ? ORDER BY id', [20]), [{ id: 1 }, { id: 2 }]);
  });

  test('NOT LIKE and LIKE next to OR (still safe against %%%% patterns)', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, "SELECT name FROM users WHERE name NOT LIKE '%e%' OR id = 4 ORDER BY id"), [{ name: 'ann' }, { name: 'bob' }, { name: 'cy' }, { name: 'dee' }]);
    assert.deepStrictEqual(await rows(db, "SELECT name FROM users WHERE name NOT LIKE '%e%' ORDER BY id"), [{ name: 'ann' }, { name: 'bob' }, { name: 'cy' }]);
    const started = Date.now();
    await db.run('UPDATE users SET name = ? WHERE id = 1', ['a'.repeat(5000)]);
    assert.deepStrictEqual(await rows(db, `SELECT id FROM users WHERE name LIKE ? OR id = 0`, ['%a'.repeat(40) + 'b']), []);
    assert.ok(Date.now() - started < 2000, 'LIKE with many wildcards stays fast');
  });
});

describe('Subqueries', () => {
  test('IN (SELECT ...) and NOT IN (SELECT ...)', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE id IN (SELECT user_id FROM orders) ORDER BY id'), [{ name: 'ann' }, { name: 'cy' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE id NOT IN (SELECT user_id FROM orders) ORDER BY id'), [{ name: 'bob' }, { name: 'dee' }]);
    // The subquery returns a NULL (dee's team): NOT IN is then never true
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM teams WHERE id NOT IN (SELECT team_id FROM users)'), []);
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM teams WHERE id NOT IN (SELECT team_id FROM users WHERE team_id IS NOT NULL)'), [{ title: 'empty' }]);
    // Depending on the outer row
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users u WHERE 20 IN (SELECT total FROM orders o WHERE o.user_id = u.id)'), [{ name: 'ann' }]);
    await assert.rejects(() => db.query('SELECT name FROM users WHERE id IN (SELECT id, user_id FROM orders)'), /must return one column, not 2/);
  });

  test('EXISTS and NOT EXISTS', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id) ORDER BY id'), [{ name: 'ann' }, { name: 'cy' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users u WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id) ORDER BY id'), [{ name: 'bob' }, { name: 'dee' }]);
    // Not depending on the outer row: all or nothing
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users WHERE EXISTS (SELECT 1 FROM teams WHERE title = ?)', ['red']), [{ n: 4 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users WHERE EXISTS (SELECT 1 FROM teams WHERE title = ?)', ['pink']), [{ n: 0 }]);
  });

  test('scalar subqueries in the select list and in WHERE', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders FROM users u ORDER BY id'), [
      { name: 'ann', orders: 2 },
      { name: 'bob', orders: 0 },
      { name: 'cy', orders: 1 },
      { name: 'dee', orders: 0 },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE age = (SELECT MAX(age) FROM users)'), [{ name: 'cy' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT (SELECT title FROM teams t WHERE t.id = u.team_id) AS team FROM users u ORDER BY id'), [{ team: 'red' }, { team: 'red' }, { team: 'blue' }, { team: null }]);
    // No row: NULL. More than one row: an error that says so.
    assert.deepStrictEqual(await rows(db, 'SELECT (SELECT id FROM teams WHERE id = 99) AS x'), [{ x: null }]);
    await assert.rejects(() => db.query('SELECT (SELECT id FROM teams) AS x'), /returned more than one row/);
    // Two levels down, reading the outermost row
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users u WHERE EXISTS (SELECT 1 FROM teams t WHERE t.id = u.team_id AND EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.total > 15))'), [{ name: 'ann' }]);
  });

  test('a subquery in FROM', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT s.user_id, s.spent FROM (SELECT user_id, SUM(total) AS spent FROM orders GROUP BY user_id) AS s WHERE s.spent > 5 ORDER BY s.spent DESC'), [
      { user_id: 1, spent: 30.5 },
      { user_id: 3, spent: 7 },
    ]);
    assert.deepStrictEqual(await rows(db, 'SELECT u.name, s.n FROM users u JOIN (SELECT user_id, COUNT(*) AS n FROM orders GROUP BY user_id) s ON s.user_id = u.id ORDER BY u.id'), [
      { name: 'ann', n: 2 },
      { name: 'cy', n: 1 },
    ]);
    await assert.rejects(() => db.query('SELECT * FROM (SELECT 1)'), /A subquery in FROM needs a name/);
  });
});

describe('GROUP BY, HAVING, DISTINCT, ORDER BY, LIMIT', () => {
  test('HAVING filters groups', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT user_id, COUNT(*) AS n FROM orders GROUP BY user_id HAVING COUNT(*) > 1'), [{ user_id: 1, n: 2 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT user_id, SUM(total) AS spent FROM orders GROUP BY user_id HAVING SUM(total) < ? ORDER BY user_id', [10]), [
      { user_id: 3, spent: 7 },
      { user_id: 9, spent: 1 },
    ]);
    // The alias of an aggregate, and an aggregate that is not selected
    assert.deepStrictEqual(await rows(db, 'SELECT team_id, COUNT(*) AS n FROM users GROUP BY team_id HAVING n = 2'), [{ team_id: 1, n: 2 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT team_id FROM users GROUP BY team_id HAVING MAX(age) > 40'), [{ team_id: 2 }]);
    // HAVING without GROUP BY: the whole table is one group
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users HAVING COUNT(*) > 10'), []);
  });

  test('GROUP BY an expression, an alias and a position', async () => {
    const db = await shop();
    const expected = [
      { band: 'old', n: 2 },
      { band: 'young', n: 2 },
    ];
    const band = "CASE WHEN age >= 30 THEN 'old' ELSE 'young' END";
    assert.deepStrictEqual(await rows(db, `SELECT ${band} AS band, COUNT(*) AS n FROM users GROUP BY ${band} ORDER BY band`), expected);
    assert.deepStrictEqual(await rows(db, `SELECT ${band} AS band, COUNT(*) AS n FROM users GROUP BY band ORDER BY band`), expected);
    assert.deepStrictEqual(await rows(db, `SELECT ${band} AS band, COUNT(*) AS n FROM users GROUP BY 1 ORDER BY 1`), expected);
    await assert.rejects(() => db.query('SELECT name FROM users u WHERE COUNT(*) > 1 OR id = 1'), /Aggregate function COUNT\(\) is not allowed here/);
    await assert.rejects(() => db.query('SELECT SUM(COUNT(*)) FROM users'), /cannot be nested/);
    await assert.rejects(() => db.query('SELECT SUM(COUNT(*)) FROM users u'), /cannot be nested/);
  });

  test('SELECT DISTINCT', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT DISTINCT team_id FROM users ORDER BY team_id'), [{ team_id: null }, { team_id: 1 }, { team_id: 2 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT DISTINCT user_id FROM orders ORDER BY user_id DESC LIMIT 2'), [{ user_id: 9 }, { user_id: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(DISTINCT u.team_id) AS teams FROM users u JOIN orders o ON o.user_id = u.id'), [{ teams: 2 }]);
  });

  test('ORDER BY several terms, expressions and columns that are not selected; LIMIT and OFFSET as parameters', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users ORDER BY team_id DESC, age'), [{ name: 'cy' }, { name: 'bob' }, { name: 'ann' }, { name: 'dee' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM orders ORDER BY user_id, total DESC'), [{ id: 2 }, { id: 1 }, { id: 3 }, { id: 4 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM orders ORDER BY total * -1 LIMIT ?', [2]), [{ id: 2 }, { id: 1 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM users ORDER BY id LIMIT ? OFFSET ?', [2, 1]), [{ id: 2 }, { id: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT u.id FROM users u ORDER BY u.id DESC LIMIT 1 OFFSET 1'), [{ id: 3 }]);
    await assert.rejects(() => db.query('SELECT id FROM users LIMIT ?', [-1]), /LIMIT must be a whole number that is not negative/);
    await assert.rejects(() => db.query('SELECT id FROM users LIMIT ?', ['2; DROP TABLE users']), /LIMIT must be a whole number/);
    await assert.rejects(() => db.query('SELECT id FROM users u ORDER BY 3'), /Position 3 is not in the select list/);
  });

  test('SELECT without FROM', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, "SELECT 1 AS one, 'x' AS x, UPPER(?) AS up", ['hi']), [{ one: 1, x: 'x', up: 'HI' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT 1 AS one WHERE 1 = 2'), []);
  });
});

describe('UNION and UNION ALL', () => {
  test('UNION removes duplicates, UNION ALL keeps them', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'SELECT team_id FROM users WHERE team_id IS NOT NULL UNION SELECT id FROM teams ORDER BY team_id'), [{ team_id: 1 }, { team_id: 2 }, { team_id: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT team_id FROM users WHERE team_id IS NOT NULL UNION ALL SELECT id FROM teams ORDER BY 1'), [1, 1, 1, 2, 2, 3].map(team_id => ({ team_id })));
    // The names come from the first SELECT; ORDER BY and LIMIT apply to the whole
    assert.deepStrictEqual(await rows(db, 'SELECT name AS label FROM users WHERE age > 28 UNION SELECT title FROM teams ORDER BY label DESC LIMIT 3'), [{ label: 'red' }, { label: 'empty' }, { label: 'cy' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT 1 AS n UNION SELECT 2 UNION ALL SELECT 2 ORDER BY n'), [{ n: 1 }, { n: 2 }, { n: 2 }]);
    await assert.rejects(() => db.query('SELECT id, name FROM users UNION SELECT id FROM teams'), /same number of columns \(2 and 1\)/);
    await assert.rejects(() => db.query('SELECT id FROM users UNION SELECT id FROM teams ORDER BY age'), /ORDER BY of a UNION must name a result column/);
    await assert.rejects(() => db.query('SELECT id FROM users EXCEPT SELECT id FROM teams'), /EXCEPT is not supported/);
  });
});

describe('WITH and WITH RECURSIVE', () => {
  test('WITH names a query that the statement reads like a table', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'WITH big AS (SELECT * FROM orders WHERE total > 8) SELECT u.name, b.total FROM big b JOIN users u ON u.id = b.user_id ORDER BY b.total'), [
      { name: 'ann', total: 10.5 },
      { name: 'ann', total: 20 },
    ]);
    // Two tables, the second reads the first; column names given in the WITH
    assert.deepStrictEqual(
      await rows(db, 'WITH spent(uid, amount) AS (SELECT user_id, SUM(total) FROM orders GROUP BY user_id), top AS (SELECT uid FROM spent WHERE amount > ?) SELECT name FROM users WHERE id IN (SELECT uid FROM top)', [8]),
      [{ name: 'ann' }]
    );
    // Read twice, and inside a subquery
    assert.deepStrictEqual(await rows(db, 'WITH t AS (SELECT id FROM teams) SELECT (SELECT COUNT(*) FROM t) AS n, COUNT(*) AS m FROM t a JOIN t b ON b.id >= a.id'), [{ n: 3, m: 6 }]);
    await assert.rejects(() => db.query('WITH a(x, y) AS (SELECT 1) SELECT * FROM a'), /WITH a names 2 columns but its SELECT has 1/);
    await assert.rejects(() => db.query('WITH a AS (SELECT 1 AS x), a AS (SELECT 2 AS x) SELECT * FROM a'), /WITH names "a" twice/);
  });

  test('WITH RECURSIVE: counting, a tree walk, and a graph with a cycle', async () => {
    const db = await shop();
    assert.deepStrictEqual(await rows(db, 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5) SELECT n FROM c'), [1, 2, 3, 4, 5].map(n => ({ n })));
    assert.deepStrictEqual(await rows(db, 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n * 2 FROM c WHERE n < 100) SELECT SUM(n) AS total, COUNT(*) AS steps FROM c'), [{ total: 255, steps: 8 }]);

    await db.exec(`CREATE TABLE parts (id INTEGER PRIMARY KEY, parent INTEGER, label TEXT);
      INSERT INTO parts VALUES (1, NULL, 'car'), (2, 1, 'engine'), (3, 1, 'body'), (4, 2, 'piston'), (5, 4, 'ring'), (6, NULL, 'bike')`);
    assert.deepStrictEqual(
      await rows(db, 'WITH RECURSIVE sub(id, label, depth) AS (SELECT id, label, 0 FROM parts WHERE id = ? UNION ALL SELECT p.id, p.label, s.depth + 1 FROM parts p JOIN sub s ON p.parent = s.id) SELECT label, depth FROM sub ORDER BY depth, label', [1]),
      [
        { label: 'car', depth: 0 },
        { label: 'body', depth: 1 },
        { label: 'engine', depth: 1 },
        { label: 'piston', depth: 2 },
        { label: 'ring', depth: 3 },
      ]
    );

    // 1 → 2 → 3 → 1: UNION (without ALL) stops when nothing new turns up
    await db.exec('CREATE TABLE edges (a INTEGER, b INTEGER); INSERT INTO edges (a, b) VALUES (1, 2), (2, 3), (3, 1), (3, 4)');
    assert.deepStrictEqual(await rows(db, 'WITH RECURSIVE reach(n) AS (SELECT 1 UNION SELECT e.b FROM edges e JOIN reach r ON e.a = r.n) SELECT n FROM reach ORDER BY n'), [1, 2, 3, 4].map(n => ({ n })));
  });

  test('recursion stops at the limit with a clear error, and the limit can be raised', async () => {
    const db = await shop();
    await assert.rejects(() => db.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT COUNT(*) FROM c'), /WITH RECURSIVE c did not finish within 10000 steps and was stopped \(limits\.recursion\)/);
    // The cycle again, with UNION ALL: it never ends by itself
    await db.exec('CREATE TABLE edges (a INTEGER, b INTEGER); INSERT INTO edges (a, b) VALUES (1, 2), (2, 1)');
    await assert.rejects(() => db.query('WITH RECURSIVE reach(n) AS (SELECT 1 UNION ALL SELECT e.b FROM edges e JOIN reach r ON e.a = r.n) SELECT COUNT(*) FROM reach'), /did not finish within 10000 steps/);
    // The database still works afterwards
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM users'), [{ n: 4 }]);

    const small = new Antopus({ path: ':memory:', limits: { recursion: 50, recursiveRows: 1000 } });
    await assert.rejects(() => small.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 60) SELECT COUNT(*) FROM c'), /within 50 steps/);
    assert.deepStrictEqual((await small.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 50) SELECT COUNT(*) AS n FROM c')).rows, [{ n: 50 }]);
    // Rows that double every step hit the row limit long before the step limit
    await assert.rejects(
      () => small.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT a.n + 1 FROM c a JOIN (SELECT 1 AS x UNION ALL SELECT 2) two ON two.x > 0 WHERE a.n < 40) SELECT COUNT(*) FROM c'),
      /WITH RECURSIVE c produced more than 1000 rows and was stopped \(limits\.recursiveRows\)/
    );
    const big = new Antopus({ path: ':memory:', limits: { recursion: 30_000 } });
    assert.deepStrictEqual((await big.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 20000) SELECT MAX(n) AS n FROM c')).rows, [{ n: 20000 }]);
    assert.throws(() => new Antopus({ path: ':memory:', limits: { recursion: 0 } }), /limits\.recursion must be a number of at least 1/);
    assert.throws(() => new Antopus({ path: ':memory:', limits: { depth: 5 } as any }), /Unknown limit "depth"/);
    await small.close();
    await big.close();
  });

  test('the forms WITH RECURSIVE does not take are refused clearly', async () => {
    const db = await shop();
    await assert.rejects(() => db.query('WITH RECURSIVE c(n) AS (SELECT n + 1 FROM c) SELECT * FROM c'), /must have the form: <first SELECT> UNION \[ALL\] <SELECT that reads c>/);
    await assert.rejects(() => db.query('WITH RECURSIVE c(n) AS (SELECT n FROM c UNION ALL SELECT n + 1 FROM c) SELECT * FROM c'), /the first SELECT \(before UNION\) must not read c/);
    await assert.rejects(() => db.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1, 2 FROM c) SELECT * FROM c'), /same number of columns \(1 and 2\)/);
    // Without RECURSIVE a table cannot read itself: the name is simply not known inside
    await assert.rejects(() => db.query('WITH c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3) SELECT * FROM c'), /Table "c" does not exist/);
  });

  test('a long recursion and a big join do not block the event loop', async () => {
    const db = new Antopus({ path: ':memory:', limits: { recursion: 100_000 } });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await db.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 30000) SELECT COUNT(*) FROM c');
      assert.ok(ticks > 2, `timers ran during the recursion (${ticks})`);
      ticks = 0;
      // 700 x 700 row combinations, all in memory
      await db.query(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 700)
        SELECT COUNT(*) FROM c a JOIN c b ON b.n != a.n`);
      assert.ok(ticks > 2, `timers ran during the join (${ticks})`);
    } finally {
      clearInterval(timer);
      await db.close();
    }
  });

  test('a join that would look at too many row combinations is stopped', async () => {
    const db = new Antopus({ path: ':memory:', limits: { joinRows: 5000 } });
    await db.exec('CREATE TABLE n (v INTEGER)');
    await db.transaction(async () => {
      for (let i = 0; i < 100; i++) await db.run('INSERT INTO n (v) VALUES (?)', [i]);
    });
    await assert.rejects(() => db.query('SELECT COUNT(*) FROM n a, n b, n c'), /looked at more than 5000 row combinations in its joins and was stopped \(limits\.joinRows\)/);
    // With a condition the planner can use, the same tables join within the limit
    assert.deepStrictEqual((await db.query('SELECT COUNT(*) AS n FROM n a JOIN n b ON b.v = a.v JOIN n c ON c.v = b.v')).rows, [{ n: 100 }]);
    await db.close();
  });
});

describe('The simple statements still run the way they did', () => {
  test('a simple SELECT keeps its old handling of NULL in comparisons', async () => {
    const db = await shop();
    // One table, conditions joined by AND: unchanged from 0.2.x, where NULL != 25 counts as true
    assert.deepStrictEqual(await rows(db, 'SELECT name FROM users WHERE age != 25 ORDER BY id'), [{ name: 'ann' }, { name: 'cy' }, { name: 'dee' }]);
  });

  test('text after the end of a statement is an error, not ignored', async () => {
    const db = await shop();
    await assert.rejects(() => db.query('SELECT * FROM users WHERE id = 1 garbage'), /Unexpected "garbage" after SELECT/);
    await assert.rejects(() => db.query('DELETE FROM users WHERE id = 1 x OR 1 = 1'), /Unexpected "x" after DELETE/);
    await assert.rejects(() => db.query('UPDATE users SET age = 1 WHERE id = 1 SELECT'), /Unexpected "SELECT" after UPDATE/);
    await assert.rejects(() => db.query('DROP TABLE users teams'), /Unexpected "teams" after DROP TABLE/);
    assert.strictEqual((await rows(db, 'SELECT * FROM users')).length, 4);
  });
});

describe('Double-quoted names', () => {
  // A model called Order makes a table "Order"; ORDER is a reserved word, so SQL needs the quotes
  test('a double-quoted table name may be a reserved word, in FROM, JOIN, INSERT and aliases', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE "Order" (id INTEGER PRIMARY KEY, product_id INTEGER, qty INTEGER); CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price INTEGER)');
    await db.exec(`INSERT INTO "Order" (id, product_id, qty) VALUES (1, 1, 3); INSERT INTO products (id, name, price) VALUES (1, 'A', 5)`);
    assert.deepStrictEqual((await db.query('SELECT qty FROM "Order"')).rows, [{ qty: 3 }]);
    assert.deepStrictEqual((await db.query('SELECT o.qty FROM "Order" AS o')).rows, [{ qty: 3 }]);
    // New names (aliases, views, columns) stay plain words, quoted or not
    await assert.rejects(() => db.query('SELECT o.qty FROM "Order" AS "o"'), /Expected alias/);
    assert.deepStrictEqual((await db.query('SELECT SUM(o.qty * p.price) AS total FROM "Order" o JOIN products p ON p.id = o.product_id')).rows, [{ total: 15 }]);
    await db.close();
  });

  test('in a value position a double-quoted token is still a string, as before', async () => {
    const db = new Antopus(':memory:');
    await db.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO products (id, name) VALUES (1, 'A')`);
    assert.deepStrictEqual((await db.query('SELECT name FROM products WHERE name = "A"')).rows, [{ name: 'A' }]);
    await assert.rejects(() => db.query('SELECT * FROM ""'), /Expected identifier/);
    await db.close();
  });
});

describe('Double-quoted names stay plain words', () => {
  test('quotes do not let spaces, dots or symbols into a name', async () => {
    const db = new Antopus(':memory:');
    for (const sql of ['CREATE TABLE "x y" (id INTEGER PRIMARY KEY)', 'CREATE TABLE "a;b" (id INTEGER PRIMARY KEY)', 'SELECT * FROM "a.b"', 'CREATE TABLE "__proto__" (id INTEGER PRIMARY KEY)']) {
      await assert.rejects(() => db.query(sql), Error, sql);
    }
    await db.close();
  });
});
