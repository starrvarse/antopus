// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, adoptDefaultDatabase, defaultDataDir, defaultDatabasePath, DEFAULT_DB_FILE, LEGACY_DEFAULT_DB_FILE } from './index.js';

describe('Default database location', () => {
  test('Windows uses %LOCALAPPDATA%\\antopus', () => {
    assert.strictEqual(
      defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' }, 'win32', 'C:\\Users\\sam'),
      'C:\\Users\\sam\\AppData\\Local\\antopus'
    );
    assert.strictEqual(defaultDataDir({}, 'win32', 'C:\\Users\\sam'), 'C:\\Users\\sam\\AppData\\Local\\antopus');
  });

  test('macOS uses ~/Library/Application Support/antopus', () => {
    assert.strictEqual(defaultDataDir({}, 'darwin', '/Users/sam'), '/Users/sam/Library/Application Support/antopus');
  });

  test('Linux and Android follow XDG_DATA_HOME, defaulting to ~/.local/share/antopus', () => {
    assert.strictEqual(defaultDataDir({}, 'linux', '/home/sam'), '/home/sam/.local/share/antopus');
    assert.strictEqual(defaultDataDir({ XDG_DATA_HOME: '/data/xdg' }, 'linux', '/home/sam'), '/data/xdg/antopus');
    assert.strictEqual(defaultDataDir({ XDG_DATA_HOME: 'relative/dir' }, 'linux', '/home/sam'), '/home/sam/.local/share/antopus');
    assert.strictEqual(
      defaultDataDir({}, 'android', '/data/data/com.termux/files/home'),
      '/data/data/com.termux/files/home/.local/share/antopus'
    );
  });

  test('ANTOPUS_HOME overrides the folder on every platform', () => {
    const custom = path.join(os.tmpdir(), 'custom-antopus');
    for (const platform of ['win32', 'darwin', 'linux', 'android'] as const) {
      assert.strictEqual(defaultDataDir({ ANTOPUS_HOME: custom }, platform, '/home/sam'), custom);
    }
  });

  test('falls back to the temp folder when there is no home directory', () => {
    assert.strictEqual(defaultDataDir({}, 'linux', ''), path.join(os.tmpdir(), 'antopus'));
  });
});

describe('new Antopus() without a path', () => {
  let dir: string;
  let previous: string | undefined;

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-home-')), 'nested', 'antopus');
    previous = process.env.ANTOPUS_HOME;
    process.env.ANTOPUS_HOME = dir;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = previous;
    fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  });

  test('creates the data folder and persists to default.arifdb', async () => {
    assert.strictEqual(DEFAULT_DB_FILE, 'default.arifdb');
    let db = new Antopus();
    assert.strictEqual(db.path, path.join(dir, DEFAULT_DB_FILE));
    assert.strictEqual(db.path, defaultDatabasePath());
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [1, 'kept']);
    await db.close();
    assert.ok(fs.existsSync(path.join(dir, DEFAULT_DB_FILE)));

    db = new Antopus();
    assert.strictEqual((await db.query('SELECT v FROM t WHERE id = ?;', [1])).rows[0].v, 'kept');
    await db.close();
  });

  test('explicit paths and :memory: are unaffected', async () => {
    const mem = new Antopus(':memory:');
    assert.strictEqual(mem.path, ':memory:');
    await mem.close();
    assert.ok(!fs.existsSync(dir), 'in-memory databases must not create the data folder');
  });
});

describe('default.db from before 0.3.0 becomes default.arifdb', () => {
  const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  let dir: string;
  let previous: string | undefined;
  let oldFile: string;
  let newFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-rename-'));
    previous = process.env.ANTOPUS_HOME;
    process.env.ANTOPUS_HOME = dir;
    oldFile = path.join(dir, LEGACY_DEFAULT_DB_FILE);
    newFile = path.join(dir, DEFAULT_DB_FILE);
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the old default file is renamed, upgraded, and keeps its data', async () => {
    fs.copyFileSync(fixture('v1-basic.fixture'), oldFile);
    const db = new Antopus();
    assert.strictEqual(db.path, newFile);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    await db.close();
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.arifdb', 'default.arifdb.v1.bak']);
    assert.strictEqual(fs.readFileSync(newFile).readUInt32LE(8), 2);
  });

  test('its log moves with it, so commits that were only in the log are not lost', async () => {
    fs.copyFileSync(fixture('v1-wal.fixture'), oldFile);
    fs.copyFileSync(fixture('v1-wal.log.fixture'), oldFile + '.wal');
    const db = new Antopus();
    assert.strictEqual(db.path, newFile);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n, 35);
    assert.deepStrictEqual((await db.query('SELECT note FROM late;')).rows, [{ note: 'only in the log' }]);
    await db.close();
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.arifdb', 'default.arifdb.v1.bak']);
  });

  test('an earlier upgrade backup and stale lock files are handled', () => {
    fs.writeFileSync(oldFile, 'db');
    fs.writeFileSync(oldFile + '.v1.bak', 'backup');
    // Left by a process that no longer exists
    fs.writeFileSync(oldFile + '.lock', '999999999:abcd');
    fs.writeFileSync(oldFile + '.conns', '999999999:abcd');
    fs.writeFileSync(oldFile + '.lock-wait', '');
    assert.strictEqual(adoptDefaultDatabase(), newFile);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.arifdb', 'default.arifdb.v1.bak']);
    assert.strictEqual(fs.readFileSync(newFile + '.v1.bak', 'utf8'), 'backup');
  });

  test('nothing is renamed when default.arifdb already exists', async () => {
    fs.copyFileSync(fixture('v1-basic.fixture'), oldFile);
    const before = fs.readFileSync(oldFile);
    let db = new Antopus();
    await db.close();
    // Someone puts a default.db back: it is left alone from now on
    fs.writeFileSync(oldFile, before);
    db = new Antopus();
    assert.strictEqual(db.path, newFile);
    await db.close();
    assert.ok(fs.readFileSync(oldFile).equals(before));
  });

  test('a rename that was interrupted after the log moved is finished', async () => {
    fs.copyFileSync(fixture('v1-wal.fixture'), oldFile);
    fs.copyFileSync(fixture('v1-wal.log.fixture'), newFile + '.wal');
    const db = new Antopus();
    assert.strictEqual(db.path, newFile);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n, 35);
    await db.close();
    assert.ok(!fs.existsSync(oldFile));
  });

  test('while an older Antopus still has default.db open it is used as it is', () => {
    fs.writeFileSync(oldFile, 'db');
    fs.writeFileSync(oldFile + '.wal', 'log');
    // A lock held by a process that is alive (this one)
    fs.writeFileSync(oldFile + '.lock', `${process.pid}:abcd`);
    assert.strictEqual(adoptDefaultDatabase(), oldFile);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.db', 'default.db.lock', 'default.db.wal']);
    fs.rmSync(oldFile + '.lock');
    fs.writeFileSync(oldFile + '.conns', `999999999:dead\n${process.pid}:abcd`);
    assert.strictEqual(adoptDefaultDatabase(), oldFile);
    fs.writeFileSync(oldFile + '.conns', '999999999:dead');
    assert.strictEqual(adoptDefaultDatabase(), newFile);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.arifdb', 'default.arifdb.wal']);
  });

  test('a new folder just gets default.arifdb, and calling it twice changes nothing', () => {
    assert.strictEqual(adoptDefaultDatabase(), newFile);
    assert.strictEqual(adoptDefaultDatabase(), newFile);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  test('a path given by the user is never renamed, whatever it is called', async () => {
    const mine = path.join(dir, 'default.db');
    const other = path.join(dir, 'shop.db');
    for (const file of [mine, other]) {
      const db = new Antopus(file);
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
      assert.strictEqual(db.path, file);
      await db.close();
    }
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['default.db', 'shop.db']);
  });
});
