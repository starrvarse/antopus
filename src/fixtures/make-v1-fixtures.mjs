// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
//
// Builds the format-v1 fixture files used by the upgrade tests. They must be written by real v1
// code (the last one is the git tag "pre-0.3.0", package version 0.2.7), so this script takes the
// path of a v1 build:
//
//   git worktree add scratch/v1 pre-0.3.0 && (cd scratch/v1 && npm ci && npm run build)
//   node src/fixtures/make-v1-fixtures.mjs scratch/v1/dist/index.js
//
// The fixtures are checked in; there is no need to run this again unless a test needs new data.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const build = process.argv[2];
if (!build) throw new Error('Usage: node make-v1-fixtures.mjs <path to a v1 dist/index.js>');
const { Antopus } = await import(pathToFileURL(path.resolve(build)).href);
const out = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-v1-fixtures-'));

// 1. v1-basic: a database that was closed properly (no log left behind)
{
  const file = path.join(dir, 'basic.db');
  const db = new Antopus(file);
  await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT UNIQUE, age INTEGER);');
  await db.exec('CREATE INDEX idx_users_age ON users (age);');
  for (let i = 0; i < 40; i++) await db.run('INSERT INTO users (name, email, age) VALUES (?, ?, ?);', [`user${i}`, `u${i}@example.com`, 20 + (i % 7)]);
  await db.run('DELETE FROM users WHERE id = ?;', [13]);
  const notes = db.collection('notes');
  await notes.insert({ title: 'first', tags: ['a', 'b'] });
  await notes.insert({ title: 'second', tags: [] });
  await db.storage.createBucket('docs');
  const bucket = db.storage.bucket('docs');
  await bucket.upload('hello.txt', 'hello from format v1', { contentType: 'text/plain' });
  await db.close();
  fs.copyFileSync(file, path.join(out, 'v1-basic.fixture'));
}

// 2. v1-wal: a database whose process died with committed work still in the log
{
  const file = path.join(dir, 'wal.db');
  let db = new Antopus(file);
  await db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, qty INTEGER);');
  for (let i = 0; i < 20; i++) await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', [`base${i}`, i]);
  await db.close();
  db = new Antopus(file);
  for (let i = 0; i < 15; i++) await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', [`logged${i}`, 100 + i]);
  await db.run('UPDATE items SET qty = ? WHERE label = ?;', [999, 'base0']);
  await db.exec('CREATE TABLE late (id INTEGER PRIMARY KEY, note TEXT);');
  await db.run('INSERT INTO late (id, note) VALUES (?, ?);', [1, 'only in the log']);
  // Copied while still open: exactly what a killed process leaves behind
  fs.copyFileSync(file, path.join(out, 'v1-wal.fixture'));
  fs.copyFileSync(file + '.wal', path.join(out, 'v1-wal.log.fixture'));
  await db.close();
}

// 3. v1-logonly: a brand-new database killed before its first checkpoint (the file itself is
//    still blank, everything is in the log)
{
  const file = path.join(dir, 'logonly.db');
  const db = new Antopus(file);
  await db.exec('CREATE TABLE fresh (id INTEGER PRIMARY KEY, v TEXT);');
  await db.run('INSERT INTO fresh (id, v) VALUES (?, ?), (?, ?);', [1, 'one', 2, 'two']);
  fs.copyFileSync(file, path.join(out, 'v1-logonly.fixture'));
  fs.copyFileSync(file + '.wal', path.join(out, 'v1-logonly.log.fixture'));
  await db.close();
}

fs.rmSync(dir, { recursive: true, force: true });
for (const name of fs.readdirSync(out).filter(n => n.includes('.fixture'))) console.log(name, fs.statSync(path.join(out, name)).size);
