// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus, SQLLexer, TokenType, splitStatements } from './index.js';

describe('SQL string quoting', () => {
  test("'' inside a single-quoted string is one quote (standard SQL)", () => {
    const tokens = new SQLLexer(`SELECT 'it''s', '''', '', 'a''''b'`).tokenize().filter(t => t.type === TokenType.STRING);
    assert.deepStrictEqual(tokens.map(t => t.value), ["it's", "'", '', "a''b"]);
  });

  test('the backslash escape still works, also next to doubled quotes', () => {
    const tokens = new SQLLexer(`SELECT 'a\\'b', 'c\\\\d', 'e''f\\'g'`).tokenize().filter(t => t.type === TokenType.STRING);
    assert.deepStrictEqual(tokens.map(t => t.value), ["a'b", 'c\\d', "e'f'g"]);
  });

  test('"" inside a double-quoted token is one double quote', () => {
    const tokens = new SQLLexer(`SELECT "say ""hi"""`).tokenize().filter(t => t.type === TokenType.STRING);
    assert.deepStrictEqual(tokens.map(t => t.value), ['say "hi"']);
  });

  test("INSERT, SELECT and WHERE with '' in literals", async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE q (id INTEGER PRIMARY KEY, s TEXT)');
    await db.query(`INSERT INTO q (id, s) VALUES (1, 'O''Brien'), (2, 'it''s ''quoted'''), (3, '')`);
    assert.deepStrictEqual((await db.query('SELECT s FROM q ORDER BY id')).rows.map(r => r.s), ["O'Brien", "it's 'quoted'", '']);
    assert.deepStrictEqual((await db.query(`SELECT id FROM q WHERE s = 'O''Brien'`)).rows, [{ id: 1 }]);
    assert.deepStrictEqual((await db.query(`SELECT id FROM q WHERE s LIKE '%''quoted''%'`)).rows, [{ id: 2 }]);
    assert.deepStrictEqual((await db.query(`SELECT 'x''y' AS v FROM q WHERE id = 1`)).rows, [{ v: "x'y" }]);
    await db.query(`UPDATE q SET s = 'Ma''am' WHERE s = 'O''Brien'`);
    assert.deepStrictEqual((await db.query('SELECT s FROM q WHERE id = 1')).rows, [{ s: "Ma'am" }]);
    await db.close();
  });

  test("a doubled quote cannot end the string early (no injection through '')", async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE q (id INTEGER PRIMARY KEY, s TEXT)');
    await db.query(`INSERT INTO q (id, s) VALUES (1, 'a'' OR ''1''=''1')`);
    assert.deepStrictEqual((await db.query(`SELECT id FROM q WHERE s = 'nope'' OR ''1''=''1'`)).rows, []);
    assert.strictEqual((await db.query('SELECT s FROM q')).rows[0].s, "a' OR '1'='1");
    await db.close();
  });
});

describe('db.exec() splits statements with the lexer', () => {
  test('splitStatements respects strings, quoted names and comments', () => {
    assert.deepStrictEqual(splitStatements(`INSERT INTO t VALUES ('a;b'); SELECT "x;y" FROM t;`), [`INSERT INTO t VALUES ('a;b')`, `SELECT "x;y" FROM t`]);
    assert.deepStrictEqual(splitStatements(`SELECT 1; -- one; two\nSELECT 2 /* a;b */; /* only a comment; */ ; ;`), ['SELECT 1', '-- one; two\nSELECT 2 /* a;b */']);
    assert.deepStrictEqual(splitStatements(`SELECT 'it''s;'; SELECT 'back\\';slash'`), [`SELECT 'it''s;'`, `SELECT 'back\\';slash'`]);
    assert.deepStrictEqual(splitStatements('   '), []);
    assert.deepStrictEqual(splitStatements('-- nothing but a comment'), []);
  });

  test('; inside strings, comments and quoted aliases does not split', async () => {
    const db = new Antopus(':memory:');
    await db.exec(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); -- a table; really
      /* the rows; two of them */
      INSERT INTO notes (id, body) VALUES (1, 'semi;colon');
      INSERT INTO notes (id, body) VALUES (2, 'it''s; fine') -- trailing; comment
      ;
      INSERT INTO notes (id, body) VALUES (3, 'back\\'slash; too');
    `);
    const rows = (await db.query('SELECT id, body FROM notes ORDER BY id')).rows;
    assert.deepStrictEqual(rows, [
      { id: 1, body: 'semi;colon' },
      { id: 2, body: "it's; fine" },
      { id: 3, body: "back'slash; too" },
    ]);
    await db.close();
  });

  test('a statement split in the middle of a string would have failed before; now the script runs whole', async () => {
    const db = new Antopus(':memory:');
    await db.exec(`CREATE TABLE s (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO s (id, v) VALUES (1, 'x;y;z');`);
    assert.strictEqual((await db.query('SELECT v FROM s')).rows[0].v, 'x;y;z');
    await db.close();
  });

  test('statements still run in order and an error stops the script', async () => {
    const db = new Antopus(':memory:');
    await assert.rejects(db.exec(`CREATE TABLE e (id INTEGER PRIMARY KEY); INSERT INTO e (id) VALUES (1); INSERT INTO nowhere (id) VALUES (2); INSERT INTO e (id) VALUES (3)`));
    assert.deepStrictEqual((await db.query('SELECT id FROM e')).rows, [{ id: 1 }]);
    await db.close();
  });

  test('block comments are ignored by the parser too', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE c (id INTEGER PRIMARY KEY, v TEXT)');
    await db.query(`INSERT /* not here */ INTO c (id, v) VALUES (1, '/* kept */')`);
    assert.deepStrictEqual((await db.query(`SELECT v /* ; */ FROM c WHERE id = 1 /* unclosed`)).rows, [{ v: '/* kept */' }]);
    await db.close();
  });
});
