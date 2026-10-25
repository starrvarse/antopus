import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, defaultDataDir, defaultDatabasePath, DEFAULT_DB_FILE } from './index.js';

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

  test('creates the data folder and persists to default.db', async () => {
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
