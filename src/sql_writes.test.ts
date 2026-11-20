// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// ALTER TABLE, INSERT ... ON CONFLICT, RETURNING, views, prepared statements and the statement cache.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus } from './index.js';

const child = fileURLToPath(new URL('./sql.child.ts', import.meta.url));

/** Run statements in another process on the same file; resolves to the rows of the last one */
function inOtherProcess(file: string, statements: string[]): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, JSON.stringify(statements)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    proc.on('error', reject);
    proc.on('exit', code => (code === 0 ? resolve(JSON.parse(out || '[]')) : reject(new Error(`child exited with ${code}: ${err}`))));
  });
}

const rows = async (db: Antopus, sql: string, params: any[] = []) => (await db.query(sql, params)).rows;

async function library(file = ':memory:'): Promise<Antopus> {
  const db = new Antopus(file);
  await db.exec(`
    CREATE TABLE books (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, isbn TEXT UNIQUE, shelf INTEGER);
    CREATE INDEX books_shelf ON books (shelf);
  `);
  await db.run("INSERT INTO books (title, isbn, shelf) VALUES ('Dune', 'd-1', 1), ('Emma', 'e-1', 1), ('Ulysses', 'u-1', 2)");
  return db;
}

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-sql-'));
  file = path.join(dir, 'app.arifdb');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ALTER TABLE', () => {
  test('ADD COLUMN: old rows read NULL, new rows hold a value, and it survives a reopen', async () => {
    const db = await library(file);
    await db.exec('ALTER TABLE books ADD COLUMN year INTEGER');
    assert.deepStrictEqual(await rows(db, 'SELECT id, year FROM books WHERE id = 1'), [{ id: 1, year: null }]);
    await db.run("INSERT INTO books (title, isbn, shelf, year) VALUES ('Ivanhoe', 'i-1', 3, 1819)");
    await db.run('UPDATE books SET year = 1965 WHERE id = 1');
    assert.deepStrictEqual(await rows(db, 'SELECT title, year FROM books WHERE year IS NOT NULL ORDER BY year'), [
      { title: 'Ivanhoe', year: 1819 },
      { title: 'Dune', year: 1965 },
    ]);
    // The new column can be indexed and used at once
    await db.exec('CREATE INDEX books_year ON books (year)');
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM books WHERE year = 1819'), [{ title: 'Ivanhoe' }]);
    assert.strictEqual((await rows(db, 'SELECT COUNT(*) AS n FROM books WHERE year IS NULL'))[0].n, 2);
    await db.close();

    const reopened = new Antopus(file);
    assert.deepStrictEqual(await rows(reopened, 'SELECT * FROM books WHERE id IN (1, 2) ORDER BY id'), [
      { id: 1, title: 'Dune', isbn: 'd-1', shelf: 1, year: 1965 },
      { id: 2, title: 'Emma', isbn: 'e-1', shelf: 1, year: null },
    ]);
    await reopened.close();
  });

  test('ADD COLUMN with UNIQUE and NOT NULL, and what it refuses', async () => {
    const db = await library();
    await db.exec('ALTER TABLE books ADD code TEXT UNIQUE');
    await db.run("UPDATE books SET code = 'A' WHERE id = 1");
    await assert.rejects(() => db.run("UPDATE books SET code = 'A' WHERE id = 2"), /Unique constraint violation/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN pages INTEGER NOT NULL'), /Cannot add NOT NULL column "pages" to "books": its 3 rows would have no value/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN title TEXT'), /Column "title" already exists in "books"/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN n INTEGER DEFAULT 0'), /does not take DEFAULT/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN k INTEGER PRIMARY KEY'), /cannot add a PRIMARY KEY column/);
    await assert.rejects(() => db.exec('ALTER TABLE nope ADD COLUMN x TEXT'), /Table "nope" does not exist/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN __proto__ TEXT'), /"__proto__" is not allowed as a name/);
    await assert.rejects(() => db.exec('ALTER TABLE books ADD COLUMN select TEXT'), /reserved word/);
    await assert.rejects(() => db.exec('ALTER TABLE books DROP COLUMN title'), /supports ADD COLUMN, RENAME TO and RENAME COLUMN/);
    // On an empty table NOT NULL is fine, and enforced from then on
    await db.exec('CREATE TABLE empty (id INTEGER PRIMARY KEY); ALTER TABLE empty ADD COLUMN must TEXT NOT NULL');
    await assert.rejects(() => db.run('INSERT INTO empty (id) VALUES (1)'), /NOT NULL constraint failed for empty.must/);
    // Nothing above left the table half changed
    assert.deepStrictEqual((await db.getTableSchema('books'))!.columns.map(c => c.name), ['id', 'title', 'isbn', 'shelf', 'code']);
  });

  test('RENAME COLUMN keeps the data, the indexes and the constraints', async () => {
    const db = await library(file);
    await db.exec('ALTER TABLE books RENAME COLUMN shelf TO rack');
    await db.exec('ALTER TABLE books RENAME isbn TO code');
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM books WHERE rack = 1 ORDER BY id'), [{ title: 'Dune' }, { title: 'Emma' }]);
    await assert.rejects(() => db.query('SELECT shelf FROM books b'), /Column "shelf" does not exist/);
    // The index on the renamed column is still the one that answers the lookup
    const plan = await rows(db, 'EXPLAIN SELECT title FROM books WHERE rack = 2');
    assert.strictEqual(plan[0].index, 'books_shelf');
    assert.strictEqual(plan[0].scan, 'index lookup');
    // The unique index follows too: still enforced, still found by its column, under its automatic name
    await assert.rejects(() => db.run("INSERT INTO books (title, code) VALUES ('Copy', 'd-1')"), /Unique constraint violation/);
    assert.deepStrictEqual(await rows(db, "SELECT title FROM books WHERE code = 'e-1'"), [{ title: 'Emma' }]);
    const schema = (await db.getTableSchema('books'))!;
    assert.deepStrictEqual([...schema.indexes.keys()], ['code', 'rack']);
    assert.strictEqual(schema.indexes.get('code')!.name, 'idx_books_code');
    // "CREATE INDEX IF NOT EXISTS" with the automatic name finds it there
    await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_books_code ON books (code)');
    // Updates keep both indexes right
    await db.run("UPDATE books SET rack = 9, code = 'z-9' WHERE id = 3");
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE rack = 9'), [{ id: 3 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE rack = 2'), []);
    await db.close();

    const reopened = new Antopus(file);
    assert.deepStrictEqual(await rows(reopened, "SELECT id, rack FROM books WHERE code = 'z-9'"), [{ id: 3, rack: 9 }]);
    await reopened.close();
  });

  test('RENAME COLUMN of the primary key keeps keys and the id counter', async () => {
    const db = await library();
    await db.exec('ALTER TABLE books RENAME COLUMN id TO book_id');
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM books WHERE book_id = 2'), [{ title: 'Emma' }]);
    const inserted = await db.run("INSERT INTO books (title) VALUES ('Next')");
    assert.strictEqual(inserted.insertId, 4);
    assert.deepStrictEqual(await rows(db, 'SELECT book_id FROM books ORDER BY book_id DESC LIMIT 1'), [{ book_id: 4 }]);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME COLUMN nope TO x'), /Column "nope" does not exist in "books"/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME COLUMN title TO shelf'), /Column "shelf" already exists in "books"/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME COLUMN title TO a.b'), /names cannot contain a dot/);
  });

  test('RENAME TO keeps rows, indexes and the id counter under the new name', async () => {
    const db = await library(file);
    await db.exec('ALTER TABLE books RENAME TO volumes');
    assert.deepStrictEqual(await db.getTables(), ['volumes']);
    await assert.rejects(() => db.query('SELECT * FROM books'), /Table "books" does not exist/);
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM volumes WHERE shelf = 1 ORDER BY id'), [{ title: 'Dune' }, { title: 'Emma' }]);
    assert.strictEqual((await rows(db, 'EXPLAIN SELECT title FROM volumes WHERE shelf = 1'))[0].index, 'books_shelf');
    // The counter goes on where it was; unique values are still unique
    assert.strictEqual((await db.run("INSERT INTO volumes (title, isbn) VALUES ('Next', 'n-1')")).insertId, 4);
    await assert.rejects(() => db.run("INSERT INTO volumes (title, isbn) VALUES ('Copy', 'n-1')"), /Unique constraint violation/);
    // The automatic index name follows the table
    assert.strictEqual((await db.getTableSchema('volumes'))!.indexes.get('isbn')!.name, 'idx_volumes_isbn');
    // The old name is free again
    await db.exec('CREATE TABLE books (id INTEGER PRIMARY KEY, note TEXT)');
    await db.run("INSERT INTO books VALUES (1, 'new table')");
    assert.strictEqual((await rows(db, 'SELECT COUNT(*) AS n FROM volumes'))[0].n, 4);
    await db.close();

    const reopened = new Antopus(file);
    assert.deepStrictEqual((await reopened.getTables()).sort(), ['books', 'volumes']);
    assert.deepStrictEqual(await rows(reopened, "SELECT id FROM volumes WHERE isbn = 'u-1'"), [{ id: 3 }]);
    assert.strictEqual((await reopened.run("INSERT INTO volumes (title) VALUES ('After reopen')")).insertId, 5);
    await reopened.close();
  });

  test('renames that cannot be done safely are refused, and a refused or rolled-back rename changes nothing', async () => {
    const db = await library();
    await db.exec('CREATE TABLE other (id INTEGER PRIMARY KEY)');
    await db.exec('CREATE VIEW shelf_one AS SELECT title FROM books WHERE shelf = 1');
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME TO other'), /Table "other" already exists/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME TO shelf_one'), /"shelf_one" is already the name of a view/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME TO _storage_objects'), /kept for Antopus itself/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME TO table'), /reserved word/);
    await assert.rejects(() => db.exec('ALTER TABLE shelf_one RENAME TO x'), /"shelf_one" is a view/);

    // A search index follows its table by name
    await db.search.defineIndex('book_search', { source: { table: 'books' }, fields: ['title'] });
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME TO volumes'), /Cannot rename "books": a search index follows this table by name/);
    await assert.rejects(() => db.exec('ALTER TABLE books RENAME COLUMN title TO name'), /Cannot rename a column of "books": a search index follows this table/);
    // Adding a column is harmless for it
    await db.exec('ALTER TABLE books ADD COLUMN note TEXT');
    assert.strictEqual((await db.search.index('book_search').search({ query: { match: { title: 'dune' } } })).hits.total.value, 1);

    // Tables Antopus keeps for itself (here: a document collection, the search registry)
    await db.collection('notes').insert({ text: 'hi' });
    await assert.rejects(() => db.exec('ALTER TABLE _doc_notes RENAME TO mine'), /"_doc_notes" is a table Antopus keeps for itself/);
    await assert.rejects(() => db.exec('ALTER TABLE _search_indexes ADD COLUMN x TEXT'), /keeps for itself/);

    // Inside a transaction that is rolled back
    await db.exec('BEGIN');
    await db.exec('ALTER TABLE other RENAME TO another');
    await db.exec('ALTER TABLE another ADD COLUMN x TEXT');
    await db.run('INSERT INTO another (id, x) VALUES (1, ?)', ['in tx']);
    await db.exec('ROLLBACK');
    assert.ok((await db.getTables()).includes('other'));
    assert.ok(!(await db.getTables()).includes('another'));
    assert.deepStrictEqual((await db.getTableSchema('other'))!.columns.map(c => c.name), ['id']);
    await db.run('INSERT INTO other (id) VALUES (1)');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM other'), [{ id: 1 }]);
  });

  test('another process sees an ALTER TABLE, and an open connection sees one made elsewhere', async () => {
    const db = await library(file);
    assert.strictEqual((await rows(db, 'SELECT COUNT(*) AS n FROM books'))[0].n, 3);
    const seen = await inOtherProcess(file, ['ALTER TABLE books ADD COLUMN year INTEGER', 'ALTER TABLE books RENAME COLUMN shelf TO rack', "INSERT INTO books (title, rack, year) VALUES ('Far', 5, 2001)", 'SELECT id, rack, year FROM books WHERE rack = 5']);
    assert.deepStrictEqual(seen, [{ id: 4, rack: 5, year: 2001 }]);
    // This connection was open the whole time
    assert.deepStrictEqual(await rows(db, 'SELECT title, year FROM books WHERE rack = 5'), [{ title: 'Far', year: 2001 }]);
    await inOtherProcess(file, ['ALTER TABLE books RENAME TO volumes']);
    assert.deepStrictEqual(await db.getTables(), ['volumes']);
    assert.strictEqual((await db.run("INSERT INTO volumes (title) VALUES ('Here')")).insertId, 5);
    await db.close();
  });
});

describe('INSERT ... ON CONFLICT', () => {
  test('DO NOTHING skips rows that collide, on the key or on a unique column', async () => {
    const db = await library();
    const result = await db.run("INSERT INTO books (id, title, isbn) VALUES (1, 'Clash', 'x-1'), (10, 'Fresh', 'f-1') ON CONFLICT (id) DO NOTHING");
    assert.strictEqual(result.rowCount, 1);
    assert.deepStrictEqual(await rows(db, 'SELECT id, title FROM books WHERE id IN (1, 10) ORDER BY id'), [
      { id: 1, title: 'Dune' },
      { id: 10, title: 'Fresh' },
    ]);
    // On the unique column; and without naming one (any of them)
    assert.strictEqual((await db.run("INSERT INTO books (title, isbn) VALUES ('Clash', 'e-1') ON CONFLICT (isbn) DO NOTHING")).rowCount, 0);
    assert.strictEqual((await db.run("INSERT INTO books (id, title, isbn) VALUES (77, 'Clash', 'u-1'), (2, 'Clash', 'q-1'), (78, 'Fine', 'q-2') ON CONFLICT DO NOTHING")).rowCount, 1);
    assert.strictEqual((await rows(db, 'SELECT COUNT(*) AS n FROM books'))[0].n, 5);
    // A collision on a column that was not named is still an error, and nothing of the statement stays
    await assert.rejects(() => db.run("INSERT INTO books (id, title, isbn) VALUES (90, 'Ok', 'ok-1'), (91, 'Clash', 'd-1') ON CONFLICT (id) DO NOTHING"), /Unique constraint violation/);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE id >= 90'), []);
  });

  test('DO UPDATE changes the row that is there, with excluded.* for the new values', async () => {
    const db = await library();
    await db.run("INSERT INTO books (id, title, isbn, shelf) VALUES (1, 'Dune (2nd ed.)', 'd-2', 4) ON CONFLICT (id) DO UPDATE SET title = excluded.title, shelf = books.shelf + excluded.shelf");
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM books WHERE id = 1'), [{ id: 1, title: 'Dune (2nd ed.)', isbn: 'd-1', shelf: 5 }]);
    // The shelf index moved with the value
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE shelf = 5'), [{ id: 1 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE shelf = 1'), [{ id: 2 }]);

    // A counter: insert the first time, add after that
    await db.exec('CREATE TABLE hits (page TEXT PRIMARY KEY, n INTEGER)');
    const hit = db.prepare('INSERT INTO hits (page, n) VALUES (?, 1) ON CONFLICT (page) DO UPDATE SET n = n + 1');
    for (const page of ['/a', '/b', '/a', '/a']) await hit.run([page]);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM hits ORDER BY page'), [
      { page: '/a', n: 3 },
      { page: '/b', n: 1 },
    ]);

    // WHERE decides whether the update happens; a row it leaves alone is not counted
    const kept = await db.run("INSERT INTO hits (page, n) VALUES ('/a', 100) ON CONFLICT (page) DO UPDATE SET n = excluded.n WHERE excluded.n < hits.n");
    assert.strictEqual(kept.rowCount, 0);
    assert.deepStrictEqual(await rows(db, "SELECT n FROM hits WHERE page = '/a'"), [{ n: 3 }]);
    // On a unique column, with parameters on both sides of the statement
    await db.run('INSERT INTO books (title, isbn, shelf) VALUES (?, ?, ?) ON CONFLICT (isbn) DO UPDATE SET shelf = ?', ['ignored', 'e-1', 0, 8]);
    assert.deepStrictEqual(await rows(db, "SELECT title, shelf FROM books WHERE isbn = 'e-1'"), [{ title: 'Emma', shelf: 8 }]);
  });

  test('DO UPDATE still obeys the constraints, and mistakes are named', async () => {
    const db = await library();
    await assert.rejects(() => db.run("INSERT INTO books (id, title, isbn) VALUES (1, 'x', 'zz') ON CONFLICT (id) DO UPDATE SET isbn = 'e-1'"), /Unique constraint violation/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET title = NULL"), /NOT NULL constraint failed for books.title/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (shelf) DO NOTHING"), /"shelf" is not the primary key or a unique column of "books"/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (nope) DO NOTHING"), /column "nope" does not exist in "books"/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET nope = 1"), /Column "nope" does not exist in "books"/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET title = excluded.nope"), /Column "nope" does not exist in "excluded"/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (id, isbn) DO NOTHING"), /ON CONFLICT takes one column/);
    await assert.rejects(() => db.run("INSERT INTO books (id, title) VALUES (1, 'x') ON CONFLICT (id) DO DELETE"), /Expected NOTHING or UPDATE/);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM books WHERE id = 1'), [{ id: 1, title: 'Dune', isbn: 'd-1', shelf: 1 }]);
  });
});

describe('RETURNING', () => {
  test('INSERT ... RETURNING gives the rows as stored, with generated ids', async () => {
    const db = await library();
    const result = await db.run("INSERT INTO books (title, shelf) VALUES ('One', 7), ('Two', 7) RETURNING id, title");
    assert.deepStrictEqual(result.rows, [
      { id: 4, title: 'One' },
      { id: 5, title: 'Two' },
    ]);
    assert.strictEqual(result.rowCount, 2);
    assert.strictEqual(result.insertId, 5);
    assert.deepStrictEqual((await db.run("INSERT INTO books (title) VALUES (?) RETURNING *", ['Three'])).rows, [{ id: 6, title: 'Three', isbn: null, shelf: null }]);
    // Expressions and aliases; an upsert returns the row either way
    assert.deepStrictEqual((await db.run("INSERT INTO books (title, shelf) VALUES ('Four', 2) RETURNING UPPER(title) AS shout, shelf * 10 AS s")).rows, [{ shout: 'FOUR', s: 20 }]);
    assert.deepStrictEqual((await db.run("INSERT INTO books (id, title) VALUES (1, 'Again') ON CONFLICT (id) DO UPDATE SET shelf = 3 RETURNING id, title, shelf")).rows, [{ id: 1, title: 'Dune', shelf: 3 }]);
    assert.deepStrictEqual((await db.run("INSERT INTO books (id, title) VALUES (1, 'Again') ON CONFLICT (id) DO NOTHING RETURNING id")).rows, []);
  });

  test('UPDATE ... RETURNING gives the new values, DELETE ... RETURNING the rows that went', async () => {
    const db = await library();
    assert.deepStrictEqual((await db.run('UPDATE books SET shelf = shelf + 10 WHERE shelf = 1 RETURNING id, shelf')).rows, [
      { id: 1, shelf: 11 },
      { id: 2, shelf: 11 },
    ]);
    assert.deepStrictEqual((await db.run('UPDATE books SET title = ? WHERE id = ? RETURNING *', ['Ulysses!', 3])).rows, [{ id: 3, title: 'Ulysses!', isbn: 'u-1', shelf: 2 }]);
    assert.deepStrictEqual((await db.run('UPDATE books SET shelf = 0 WHERE id = 99 RETURNING id')).rows, []);
    const gone = await db.run('DELETE FROM books WHERE shelf = 11 RETURNING title');
    assert.deepStrictEqual(gone.rows, [{ title: 'Dune' }, { title: 'Emma' }]);
    assert.strictEqual(gone.rowCount, 2);
    assert.deepStrictEqual((await db.run('DELETE FROM books RETURNING id')).rows, [{ id: 3 }]);
    assert.strictEqual((await rows(db, 'SELECT COUNT(*) AS n FROM books'))[0].n, 0);
    await assert.rejects(() => db.run('DELETE FROM books RETURNING nope'), /Column "nope" does not exist/);
    await assert.rejects(() => db.run('DELETE FROM books RETURNING COUNT(*)'), /Aggregate function COUNT\(\) is not allowed here/);
  });

  test('UPDATE and DELETE with the full expression syntax', async () => {
    const db = await library();
    // Every value comes from the row as it was (a swap works)
    await db.exec('CREATE TABLE pair (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER); INSERT INTO pair VALUES (1, 10, 20)');
    await db.run('UPDATE pair SET a = b, b = a');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM pair'), [{ id: 1, a: 20, b: 10 }]);
    assert.strictEqual((await db.run("UPDATE books SET title = title || ' *' WHERE shelf = 1 OR isbn IN ('u-1')")).rowCount, 3);
    assert.strictEqual((await db.run('UPDATE books SET shelf = (SELECT MAX(shelf) FROM books) + id WHERE id BETWEEN 1 AND 2')).rowCount, 2);
    assert.deepStrictEqual(await rows(db, 'SELECT id, title, shelf FROM books ORDER BY id'), [
      { id: 1, title: 'Dune *', shelf: 3 },
      { id: 2, title: 'Emma *', shelf: 4 },
      { id: 3, title: 'Ulysses *', shelf: 2 },
    ]);
    // The index was kept right through the expression update
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE shelf = 4'), [{ id: 2 }]);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books WHERE shelf = 1'), []);
    // Two rows cannot be given the same unique value, and then nothing is changed
    await assert.rejects(() => db.run("UPDATE books SET isbn = 'same-' || (shelf - shelf) WHERE id IN (1, 2)"), /gives "isbn" = "same-0" to more than one row/);
    assert.deepStrictEqual(await rows(db, 'SELECT isbn FROM books WHERE id = 1'), [{ isbn: 'd-1' }]);
    // Moving the key
    await db.run('UPDATE books SET id = id + 100 WHERE id >= 2');
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books ORDER BY id'), [{ id: 1 }, { id: 102 }, { id: 103 }]);
    assert.deepStrictEqual(await rows(db, "SELECT id FROM books WHERE isbn = 'u-1'"), [{ id: 103 }]);
    assert.strictEqual((await db.run('DELETE FROM books WHERE id NOT IN (SELECT MIN(id) FROM books) AND (shelf > 2 OR shelf IS NULL)')).rowCount, 1);
    assert.deepStrictEqual(await rows(db, 'SELECT id FROM books ORDER BY id'), [{ id: 1 }, { id: 103 }]);
  });
});

describe('Views', () => {
  test('CREATE VIEW, reading it like a table, DROP VIEW', async () => {
    const db = await library();
    await db.exec('CREATE VIEW shelf_one AS SELECT id, title FROM books WHERE shelf = 1');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM shelf_one ORDER BY id'), [
      { id: 1, title: 'Dune' },
      { id: 2, title: 'Emma' },
    ]);
    // A view always shows the table as it is now
    await db.run("INSERT INTO books (title, shelf) VALUES ('Fresh', 1)");
    assert.deepStrictEqual(await rows(db, 'SELECT title FROM shelf_one WHERE id > ? ORDER BY title DESC LIMIT 2', [1]), [{ title: 'Fresh' }, { title: 'Emma' }]);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM shelf_one'), [{ n: 3 }]);
    // Joined, with its own column names, and a view over a view
    await db.exec('CREATE VIEW per_shelf (shelf_no, books) AS SELECT shelf, COUNT(*) FROM books GROUP BY shelf');
    assert.deepStrictEqual(await rows(db, 'SELECT b.title, p.books FROM books b JOIN per_shelf p ON p.shelf_no = b.shelf WHERE b.id = 3'), [{ title: 'Ulysses', books: 1 }]);
    await db.exec('CREATE VIEW busy AS SELECT shelf_no FROM per_shelf WHERE books > 1');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM busy'), [{ shelf_no: 1 }]);
    assert.deepStrictEqual((await db.getViews()).map(v => v.name).sort(), ['busy', 'per_shelf', 'shelf_one']);
    assert.deepStrictEqual(await db.getTables(), ['books']);

    await db.exec('CREATE VIEW IF NOT EXISTS busy AS SELECT 1 AS x');
    await assert.rejects(() => db.exec('CREATE VIEW busy AS SELECT 1 AS x'), /View "busy" already exists/);
    await db.exec('DROP VIEW busy');
    await assert.rejects(() => db.query('SELECT * FROM busy'), /Table "busy" does not exist/);
    await assert.rejects(() => db.exec('DROP VIEW busy'), /View "busy" does not exist/);
    await db.exec('DROP VIEW IF EXISTS busy');
  });

  test('views are read-only and share their names with tables', async () => {
    const db = await library();
    await db.exec('CREATE VIEW shelf_one AS SELECT id, title FROM books WHERE shelf = 1');
    for (const sql of [
      "INSERT INTO shelf_one (id, title) VALUES (9, 'x')",
      "UPDATE shelf_one SET title = 'x'",
      "UPDATE shelf_one SET title = title || 'x' WHERE id = 1",
      'DELETE FROM shelf_one',
      'DELETE FROM shelf_one WHERE id = 1 OR id = 2',
      'CREATE INDEX v_idx ON shelf_one (title)',
      'ALTER TABLE shelf_one ADD COLUMN x TEXT',
      "INSERT INTO shelf_one (id, title) VALUES (1, 'x') ON CONFLICT (id) DO NOTHING",
    ]) {
      await assert.rejects(() => db.run(sql), /"shelf_one" is a view: views can be read with SELECT but not changed/, sql);
    }
    await assert.rejects(() => db.exec('DROP TABLE shelf_one'), /"shelf_one" is a view: use DROP VIEW/);
    await assert.rejects(() => db.exec('DROP VIEW books'), /"books" is a table, not a view: use DROP TABLE/);
    await assert.rejects(() => db.exec('CREATE TABLE shelf_one (id INTEGER PRIMARY KEY)'), /"shelf_one" is already the name of a view/);
    await assert.rejects(() => db.exec('CREATE VIEW books AS SELECT 1 AS x'), /"books" is already the name of a table/);
    assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM books'), [{ n: 3 }]);
  });

  test('a view must make sense when it is created, and says what is wrong when its table goes away', async () => {
    const db = await library();
    await assert.rejects(() => db.exec('CREATE VIEW broken AS SELECT * FROM nowhere'), /Table "nowhere" does not exist/);
    await assert.rejects(() => db.exec('CREATE VIEW broken AS SELECT nope FROM books b'), /Column "nope" does not exist/);
    await assert.rejects(() => db.exec('CREATE VIEW broken (a, b) AS SELECT id FROM books'), /View "broken" names 2 columns but its SELECT has 1/);
    await assert.rejects(() => db.query('CREATE VIEW broken AS SELECT * FROM books WHERE id = ?', [1]), /A view cannot contain parameters/);
    await assert.rejects(() => db.exec('CREATE VIEW _search_mine AS SELECT 1 AS x'), /kept for Antopus itself/);
    await assert.rejects(() => db.exec('CREATE VIEW loop AS SELECT * FROM loop'), /Table "loop" does not exist/);
    assert.deepStrictEqual(await db.getViews(), []);

    await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); CREATE VIEW all_notes AS SELECT body FROM notes');
    await db.exec('DROP TABLE notes');
    await assert.rejects(() => db.query('SELECT * FROM all_notes'), /View "all_notes" cannot be used: Table "notes" does not exist \(was a table or column it reads dropped or renamed\?\)/);
    await assert.rejects(() => db.query('SELECT b.id FROM books b JOIN all_notes n ON n.body = b.title'), /View "all_notes" cannot be used/);
    // Put the table back and the view works again
    await db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'back')");
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM all_notes'), [{ body: 'back' }]);
  });

  test('views survive a reopen, are seen by other processes, and are kept by compact', async () => {
    const db = await library(file);
    await db.exec('CREATE VIEW shelf_one AS SELECT id, title FROM books WHERE shelf = 1');
    await db.exec('CREATE VIEW titles (name) AS SELECT title FROM books');
    await db.exec('BEGIN');
    await db.exec('CREATE VIEW undone AS SELECT 1 AS x');
    await db.exec('DROP VIEW titles');
    await db.exec('ROLLBACK');
    assert.deepStrictEqual((await db.getViews()).map(v => v.name).sort(), ['shelf_one', 'titles']);

    // Another process reads the views, and makes one more while this connection is open
    assert.deepStrictEqual(await inOtherProcess(file, ['SELECT * FROM shelf_one ORDER BY id']), [
      { id: 1, title: 'Dune' },
      { id: 2, title: 'Emma' },
    ]);
    await inOtherProcess(file, ['CREATE VIEW from_child AS SELECT COUNT(*) AS n FROM books', 'DROP VIEW titles']);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM from_child'), [{ n: 3 }]);
    await assert.rejects(() => db.query('SELECT * FROM titles'), /Table "titles" does not exist/);
    await db.close();

    const reopened = new Antopus(file);
    assert.deepStrictEqual((await reopened.getViews()).map(v => v.name).sort(), ['from_child', 'shelf_one']);
    assert.deepStrictEqual(await rows(reopened, 'SELECT title FROM shelf_one WHERE id = 2'), [{ title: 'Emma' }]);
    assert.deepStrictEqual(await reopened.getTables(), ['books']);
    await reopened.close();

    await Antopus.compact(file);
    const compacted = new Antopus(file);
    assert.deepStrictEqual(await compacted.getViews(), [
      { name: 'from_child', sql: 'SELECT COUNT(*) AS n FROM books', columns: undefined },
      { name: 'shelf_one', sql: 'SELECT id, title FROM books WHERE shelf = 1', columns: undefined },
    ]);
    assert.deepStrictEqual(await rows(compacted, 'SELECT * FROM from_child'), [{ n: 3 }]);
    await compacted.close();

    // Encrypted databases keep them through compact too
    const secret = path.join(dir, 'secret.arifdb');
    const enc = new Antopus({ path: secret, encryptionKey: 'correct horse battery staple' });
    await enc.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE VIEW vs (value) AS SELECT v FROM t');
    await enc.run("INSERT INTO t VALUES (1, 'x')");
    await enc.close();
    await Antopus.compact(secret, { encryptionKey: 'correct horse battery staple' });
    const encAgain = new Antopus({ path: secret, encryptionKey: 'correct horse battery staple' });
    assert.deepStrictEqual(await rows(encAgain, 'SELECT * FROM vs'), [{ value: 'x' }]);
    await encAgain.close();
  });
});

describe('Prepared statements and the statement cache', () => {
  test('prepare once, run many times: all, get, run', async () => {
    const db = await library();
    const byShelf = db.prepare<{ id: number; title: string }>('SELECT id, title FROM books WHERE shelf = ? ORDER BY id');
    assert.strictEqual(byShelf.sql, 'SELECT id, title FROM books WHERE shelf = ? ORDER BY id');
    assert.deepStrictEqual(await byShelf.all([1]), [
      { id: 1, title: 'Dune' },
      { id: 2, title: 'Emma' },
    ]);
    assert.deepStrictEqual(await byShelf.get([2]), { id: 3, title: 'Ulysses' });
    assert.strictEqual(await byShelf.get([99]), undefined);
    const insert = db.prepare('INSERT INTO books (title, shelf) VALUES (?, ?)');
    for (let i = 0; i < 5; i++) assert.strictEqual((await insert.run([`Book ${i}`, 7])).insertId, 4 + i);
    assert.strictEqual((await byShelf.all([7])).length, 5);
    assert.strictEqual((await db.prepare('UPDATE books SET shelf = 8 WHERE shelf = ?').run([7])).rowCount, 5);
    assert.deepStrictEqual(await db.prepare('SELECT COUNT(*) AS n FROM books b WHERE b.shelf IN (?, ?)').get([8, 2]), { n: 6 });
    // Without parameters; and a syntax error shows at prepare, not later
    assert.strictEqual((await db.prepare('SELECT * FROM books').all()).length, 8);
    assert.throws(() => db.prepare('SELEC * FROM books'), /Unexpected SQL start token/);
    assert.throws(() => db.prepare('SELECT * FROM books WHERE'), /Expected a value, got end of query/);
  });

  test('a prepared statement follows schema changes', async () => {
    const db = await library(file);
    const all = db.prepare('SELECT * FROM books WHERE id = ?');
    const joined = db.prepare('SELECT b.title FROM books b WHERE b.shelf = ? OR b.id = ?');
    assert.deepStrictEqual(await all.get([1]), { id: 1, title: 'Dune', isbn: 'd-1', shelf: 1 });
    // A new column shows up in SELECT *
    await db.exec('ALTER TABLE books ADD COLUMN year INTEGER');
    assert.deepStrictEqual(await all.get([1]), { id: 1, title: 'Dune', isbn: 'd-1', shelf: 1, year: null });
    // A renamed column is an error that names it, for as long as it lasts
    await db.exec('ALTER TABLE books RENAME COLUMN shelf TO rack');
    await assert.rejects(() => joined.all([1, 3]), /Column "shelf" does not exist in "b"/);
    await db.exec('ALTER TABLE books RENAME COLUMN rack TO shelf');
    assert.deepStrictEqual(await joined.all([2, 1]), [{ title: 'Dune' }, { title: 'Ulysses' }]);
    // A new index is used by the statement that was prepared before it existed
    const byTitle = db.prepare("EXPLAIN SELECT id FROM books WHERE title = 'Emma'");
    assert.strictEqual((await byTitle.all())[0].scan, 'full scan');
    await db.exec('CREATE INDEX books_title ON books (title)');
    assert.strictEqual((await byTitle.all())[0].index, 'books_title');
    // Dropped and created again with other columns
    await db.exec('DROP TABLE books');
    await assert.rejects(() => all.get([1]), /Table "books" does not exist/);
    await db.exec("CREATE TABLE books (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO books VALUES (1, 'new')");
    assert.deepStrictEqual(await all.get([1]), { id: 1, label: 'new' });
    // Changed by another process
    await inOtherProcess(file, ['ALTER TABLE books ADD COLUMN note TEXT', "UPDATE books SET note = 'from child' WHERE id = 1"]);
    assert.deepStrictEqual(await all.get([1]), { id: 1, label: 'new', note: 'from child' });
    await inOtherProcess(file, ['DROP TABLE books', 'CREATE TABLE books (id INTEGER PRIMARY KEY, other INTEGER)', 'INSERT INTO books VALUES (1, 42)']);
    assert.deepStrictEqual(await all.get([1]), { id: 1, other: 42 });
    await db.close();
  });

  test('statements that create things can be prepared and run again', async () => {
    const db = new Antopus(':memory:');
    const create = db.prepare('CREATE TABLE IF NOT EXISTS log (line TEXT)');
    await create.run();
    await create.run();
    await db.run("INSERT INTO log (line) VALUES ('a')");
    await db.exec('DROP TABLE log');
    await create.run();
    // The table made by the second use has its own columns (the hidden key was not added twice)
    assert.deepStrictEqual((await db.getTableSchema('log'))!.columns.map(c => c.name), ['_id', 'line']);
    await db.run("INSERT INTO log (line) VALUES ('b')");
    assert.deepStrictEqual(await rows(db, 'SELECT line FROM log'), [{ line: 'b' }]);
  });

  test('the same SQL text gives the same result with the cache on, off, full and overflowing', async () => {
    for (const statementCacheSize of [0, 1, 3, 500]) {
      const db = new Antopus({ path: ':memory:', statementCacheSize });
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)');
      for (let i = 1; i <= 20; i++) await db.run('INSERT INTO t (id, v) VALUES (?, ?)', [i, i * i]);
      for (let round = 0; round < 3; round++) {
        for (let i = 1; i <= 20; i++) {
          // Alternating texts push each other out of a small cache
          assert.deepStrictEqual(await rows(db, 'SELECT v FROM t WHERE id = ?', [i]), [{ v: i * i }]);
          assert.deepStrictEqual(await rows(db, `SELECT v + ${i % 5} AS w FROM t WHERE id = ?`, [i]), [{ w: i * i + (i % 5) }]);
          assert.deepStrictEqual(await rows(db, 'SELECT COUNT(*) AS n FROM t WHERE v > ? AND id < ?', [0, i]), [{ n: i - 1 }]);
        }
      }
      // A cached statement is not changed by being run: different parameters, same text
      assert.deepStrictEqual(await rows(db, 'SELECT id FROM t WHERE v IN (?, ?) ORDER BY id', [4, 9]), [{ id: 2 }, { id: 3 }]);
      assert.deepStrictEqual(await rows(db, 'SELECT id FROM t WHERE v IN (?, ?) ORDER BY id', [16, 400]), [{ id: 4 }, { id: 20 }]);
      await db.exec('DROP TABLE t; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      await db.run('INSERT INTO t (id, v) VALUES (?, ?)', [1, 'text now']);
      assert.deepStrictEqual(await rows(db, 'SELECT v FROM t WHERE id = ?', [1]), [{ v: 'text now' }]);
      await db.close();
    }
    assert.throws(() => new Antopus({ path: ':memory:', statementCacheSize: -1 }), /statementCacheSize must be a whole number/);
  });
});
