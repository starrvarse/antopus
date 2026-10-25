import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LiteDB, defaultDataDir, defaultDatabasePath, DEFAULT_DB_FILE } from './index.js';

describe('Default database location', () => {
  test('Windows uses %LOCALAPPDATA%\\litedb', () => {
    assert.strictEqual(
      defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' }, 'win32', 'C:\\Users\\sam'),
      'C:\\Users\\sam\\AppData\\Local\\litedb'
    );
    assert.strictEqual(defaultDataDir({}, 'win32', 'C:\\Users\\sam'), 'C:\\Users\\sam\\AppData\\Local\\litedb');
  });

  test('macOS uses ~/Library/Application Support/litedb', () => {
    assert.strictEqual(defaultDataDir({}, 'darwin', '/Users/sam'), '/Users/sam/Library/Application Support/litedb');
  });

  test('Linux and Android follow XDG_DATA_HOME, defaulting to ~/.local/share/litedb', () => {
    assert.strictEqual(defaultDataDir({}, 'linux', '/home/sam'), '/home/sam/.local/share/litedb');
    assert.strictEqual(defaultDataDir({ XDG_DATA_HOME: '/data/xdg' }, 'linux', '/home/sam'), '/data/xdg/litedb');
    assert.strictEqual(defaultDataDir({ XDG_DATA_HOME: 'relative/dir' }, 'linux', '/home/sam'), '/home/sam/.local/share/litedb');
    assert.strictEqual(
      defaultDataDir({}, 'android', '/data/data/com.termux/files/home'),
      '/data/data/com.termux/files/home/.local/share/litedb'
    );
  });

  test('LITEDB_HOME overrides the folder on every platform', () => {
    const custom = path.join(os.tmpdir(), 'custom-litedb');
    for (const platform of ['win32', 'darwin', 'linux', 'android'] as const) {
      assert.strictEqual(defaultDataDir({ LITEDB_HOME: custom }, platform, '/home/sam'), custom);
    }
  });

  test('falls back to the temp folder when there is no home directory', () => {
    assert.strictEqual(defaultDataDir({}, 'linux', ''), path.join(os.tmpdir(), 'litedb'));
  });
});

describe('new LiteDB() without a path', () => {
  let dir: string;
  let previous: string | undefined;

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'litedb-home-')), 'nested', 'litedb');
    previous = process.env.LITEDB_HOME;
    process.env.LITEDB_HOME = dir;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.LITEDB_HOME;
    else process.env.LITEDB_HOME = previous;
    fs.rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  });

  test('creates the data folder and persists to default.db', async () => {
    let db = new LiteDB();
    assert.strictEqual(db.path, path.join(dir, DEFAULT_DB_FILE));
    assert.strictEqual(db.path, defaultDatabasePath());
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [1, 'kept']);
    await db.close();
    assert.ok(fs.existsSync(path.join(dir, DEFAULT_DB_FILE)));

    db = new LiteDB();
    assert.strictEqual((await db.query('SELECT v FROM t WHERE id = ?;', [1])).rows[0].v, 'kept');
    await db.close();
  });

  test('explicit paths and :memory: are unaffected', async () => {
    const mem = new LiteDB(':memory:');
    assert.strictEqual(mem.path, ':memory:');
    await mem.close();
    assert.ok(!fs.existsSync(dir), 'in-memory databases must not create the data folder');
  });
});
