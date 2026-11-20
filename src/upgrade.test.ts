// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, HEADER_STAMP } from './index.js';
import { peekFile, v1BackupPath, UpgradeStep } from './storage/upgrade.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const child = fileURLToPath(new URL('./upgrade.child.ts', import.meta.url));

/** Run the helper; resolves with how it ended */
function runChild(file: string, mode: string, arg = ''): Promise<{ code: number | null; signal: string | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => (stderr += d));
    proc.on('error', reject);
    proc.on('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
}

const version = (file: string) => fs.readFileSync(file).readUInt32LE(8);
const logMagic = (file: string) => fs.readFileSync(file + '.wal').subarray(0, 8).toString('latin1');

describe('Upgrade of format-v1 files (written by 0.2.x)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-upgrade-'));
    // An old-style name on purpose: files are recognised by content
    file = path.join(dir, 'app.db');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Put a fixture (and its log, if it has one) in place as the database */
  function place(name: string, withLog = false, target = file): void {
    fs.copyFileSync(fixture(`${name}.fixture`), target);
    if (withLog) fs.copyFileSync(fixture(`${name}.log.fixture`), target + '.wal');
  }

  /** Everything the v1-wal fixture held when its process "died" */
  async function assertWalData(db: Antopus, extraRows = 0): Promise<void> {
    assert.deepStrictEqual((await db.getTables()).sort(), ['items', 'late']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n, 35 + extraRows);
    assert.strictEqual((await db.query('SELECT qty FROM items WHERE label = ?;', ['base0'])).rows[0].qty, 999);
    assert.strictEqual((await db.query('SELECT qty FROM items WHERE label = ?;', ['logged14'])).rows[0].qty, 114);
    assert.deepStrictEqual((await db.query('SELECT * FROM late;')).rows, [{ id: 1, note: 'only in the log' }]);
  }

  test('the fixtures really are format v1', () => {
    assert.strictEqual(peekFile(fixture('v1-basic.fixture')), 'v1');
    assert.strictEqual(peekFile(fixture('v1-wal.fixture')), 'v1');
    assert.strictEqual(peekFile(fixture('v1-logonly.fixture')), 'blank');
    for (const name of ['v1-wal', 'v1-logonly']) {
      assert.strictEqual(fs.readFileSync(fixture(`${name}.log.fixture`)).subarray(0, 8).toString('latin1'), 'LWAL0002');
    }
  });

  test('a v1 file opens, is upgraded, and keeps all its data', async () => {
    place('v1-basic');
    const original = fs.readFileSync(file);
    const db = new Antopus(file);

    assert.deepStrictEqual((await db.getTables()).sort(), ['_doc_notes', '_storage_buckets', '_storage_chunks', '_storage_objects', 'users']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    assert.deepStrictEqual((await db.query('SELECT * FROM users WHERE id = ?;', [13])).rows, []);
    // Unique index and secondary index still answer
    assert.deepStrictEqual((await db.query('SELECT id, name, age FROM users WHERE email = ?;', ['u7@example.com'])).rows, [{ id: 8, name: 'user7', age: 20 }]);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users WHERE age = ?;', [22])).rows[0].n, 6);
    await assert.rejects(() => db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['dup', 'u7@example.com']));
    // Auto-increment carries on where v1 stopped
    await db.run('INSERT INTO users (name, email, age) VALUES (?, ?, ?);', ['new', 'new@example.com', 50]);
    assert.strictEqual((await db.query('SELECT id FROM users WHERE email = ?;', ['new@example.com'])).rows[0].id, 41);
    // Documents and stored files
    const notes = await db.collection('notes').find({});
    assert.deepStrictEqual(notes.map(n => n.title).sort(), ['first', 'second']);
    const stored = await db.storage.bucket('docs').download('hello.txt');
    assert.strictEqual(Buffer.from(stored!.data).toString(), 'hello from format v1');
    assert.strictEqual(db.about().formatVersion, 2);
    await db.close();

    // On disk: v2 header with the stamp, and the untouched v1 file as backup
    const now = fs.readFileSync(file);
    assert.strictEqual(now.subarray(0, 8).toString(), 'ANTOPUS1');
    assert.strictEqual(now.readUInt32LE(8), 2);
    assert.strictEqual(now.readUInt32LE(20), 0);
    assert.ok(now.subarray(24, 56).equals(Buffer.from(HEADER_STAMP)));
    assert.ok(fs.readFileSync(v1BackupPath(file)).equals(original), 'the backup is the v1 file, byte for byte');
    assert.ok(!fs.existsSync(v1BackupPath(file) + '.tmp'));

    // And it opens again as a plain v2 file
    const again = new Antopus(file);
    assert.strictEqual((await again.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 40);
    await again.close();
  });

  test('the backup is made once and never written again', async () => {
    place('v1-basic');
    const original = fs.readFileSync(file);
    let db = new Antopus(file);
    await db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['later', 'later@example.com']);
    await db.close();
    const stat = fs.statSync(v1BackupPath(file));

    db = new Antopus(file);
    await db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['later2', 'later2@example.com']);
    await db.close();
    const after = fs.statSync(v1BackupPath(file));
    assert.strictEqual(after.mtimeMs, stat.mtimeMs);
    assert.strictEqual(after.ino, stat.ino);
    assert.ok(fs.readFileSync(v1BackupPath(file)).equals(original));
  });

  test('an existing backup is never overwritten', async () => {
    place('v1-basic');
    fs.writeFileSync(v1BackupPath(file), 'an earlier backup the user still needs');
    const db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    await db.close();
    assert.strictEqual(version(file), 2);
    assert.strictEqual(fs.readFileSync(v1BackupPath(file), 'utf8'), 'an earlier backup the user still needs');
  });

  test('the backup itself is a working v1 file', async () => {
    place('v1-wal', true);
    const db = new Antopus(file);
    await db.run('DELETE FROM items;');
    await db.close();

    const restored = path.join(dir, 'restored.db');
    fs.copyFileSync(v1BackupPath(file), restored);
    assert.strictEqual(version(restored), 1);
    const old = new Antopus(restored);
    await assertWalData(old);
    await old.close();
  });

  test('a v1 file whose process died with commits still in the log is recovered with the v1 rules', async () => {
    place('v1-wal', true);
    // Without the log the file only has the first 20 rows and no second table
    const db = new Antopus(file);
    await assertWalData(db);
    await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', ['after-upgrade', 1]);
    await db.close();
    assert.strictEqual(version(file), 2);
    assert.ok(!fs.existsSync(file + '.wal'), 'the log is removed on close as usual');

    const again = new Antopus(file);
    await assertWalData(again, 1);
    await again.close();
  });

  test('a brand-new v1 database that only exists in its log is recovered', async () => {
    place('v1-logonly', true);
    const db = new Antopus(file);
    assert.deepStrictEqual((await db.query('SELECT * FROM fresh ORDER BY id;')).rows, [{ id: 1, v: 'one' }, { id: 2, v: 'two' }]);
    await db.close();
    assert.strictEqual(version(file), 2);
    assert.strictEqual(version(v1BackupPath(file)), 1);
  });

  test('a torn write at the end of a v1 log is ignored; earlier commits are kept', async () => {
    place('v1-wal', true);
    // Cut into the last COMMIT record: the last transaction (the row of "late") never happened
    fs.truncateSync(file + '.wal', fs.statSync(file + '.wal').size - 10);
    const db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n, 35);
    assert.deepStrictEqual((await db.query('SELECT * FROM late;')).rows, []);
    await db.close();
    assert.strictEqual(version(file), 2);
  });

  test('a v1 log with a damaged record stops there and is not mistaken for v2', async () => {
    place('v1-wal', true);
    const wal = fs.readFileSync(file + '.wal');
    // Damage the first page image: no transaction in the log can be trusted any more
    wal[16 + 16 + 100] ^= 0xff;
    fs.writeFileSync(file + '.wal', wal);
    const db = new Antopus(file);
    assert.deepStrictEqual(await db.getTables(), ['items']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n, 20);
    await db.close();
  });

  // ---- A process that dies part-way: opening again must finish the job ----

  const expectations: Record<UpgradeStep, { db: number; log: string; backup: boolean; partial: boolean }> = {
    locked: { db: 1, log: 'LWAL0002', backup: false, partial: false },
    recovered: { db: 1, log: 'LWAL0002', backup: false, partial: false },
    'backup-copied': { db: 1, log: 'LWAL0002', backup: false, partial: true },
    'backed-up': { db: 1, log: 'LWAL0002', backup: true, partial: false },
    'log-converted': { db: 1, log: 'ANTWAL02', backup: true, partial: false },
    stamped: { db: 2, log: 'ANTWAL02', backup: true, partial: false },
  };

  for (const step of Object.keys(expectations) as UpgradeStep[]) {
    test(`process killed right after "${step}": the next open finishes the upgrade`, async () => {
      place('v1-wal', true);
      const ended = await runChild(file, 'die-at', step);
      assert.strictEqual(ended.signal, 'SIGKILL', ended.stderr);

      // The state the dead process left behind is the one this test claims to cover
      const expected = expectations[step];
      assert.strictEqual(version(file), expected.db);
      assert.strictEqual(logMagic(file), expected.log);
      assert.strictEqual(fs.existsSync(v1BackupPath(file)), expected.backup);
      assert.strictEqual(fs.existsSync(v1BackupPath(file) + '.tmp'), expected.partial);
      assert.ok(fs.existsSync(file + '.lock'), 'the dead process still "holds" the write lock');

      const db = new Antopus(file);
      await assertWalData(db);
      await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', ['after-crash', 1]);
      await db.close();

      assert.strictEqual(version(file), 2);
      assert.ok(fs.readFileSync(file).subarray(24, 56).equals(Buffer.from(HEADER_STAMP)));
      assert.strictEqual(version(v1BackupPath(file)), 1);
      assert.ok(!fs.existsSync(v1BackupPath(file) + '.tmp'), 'no half-written backup is left');
      assert.ok(!fs.existsSync(file + '.lock'));

      // The backup holds everything v1 had (it was taken after the v1 log was recovered)
      const restored = path.join(dir, 'restored.db');
      fs.copyFileSync(v1BackupPath(file), restored);
      const old = new Antopus(restored);
      await assertWalData(old);
      await old.close();

      const again = new Antopus(file);
      await assertWalData(again, 1);
      await again.close();
    });
  }

  test('process killed twice in a row at different steps still ends well', async () => {
    place('v1-wal', true);
    assert.strictEqual((await runChild(file, 'die-at', 'backup-copied')).signal, 'SIGKILL');
    assert.strictEqual((await runChild(file, 'die-at', 'log-converted')).signal, 'SIGKILL');
    const db = new Antopus(file);
    await assertWalData(db);
    await db.close();
    assert.strictEqual(version(file), 2);
    assert.strictEqual(version(v1BackupPath(file)), 1);
  });

  test('died in the middle of copying the v1 log into the file: the copy is simply done again', async () => {
    place('v1-wal', true);
    // Apply only the first page image of the log to the file, as a checkpoint cut short would
    const wal = fs.readFileSync(file + '.wal');
    assert.strictEqual(wal[16], 1, 'first record is a page record');
    const pageId = wal.readUInt32LE(16 + 8);
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, wal, 16 + 16, 4096, pageId * 4096);
    fs.closeSync(fd);

    const db = new Antopus(file);
    await assertWalData(db);
    await db.close();
    assert.strictEqual(version(file), 2);
  });

  test('half-written backup left by a dead process is replaced, not trusted', async () => {
    place('v1-basic');
    const original = fs.readFileSync(file);
    fs.writeFileSync(v1BackupPath(file) + '.tmp', original.subarray(0, 5000));
    const db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    await db.close();
    assert.ok(fs.readFileSync(v1BackupPath(file)).equals(original));
    assert.ok(!fs.existsSync(v1BackupPath(file) + '.tmp'));
  });

  test('a v2 file with an (empty) v1 log next to it opens', async () => {
    // Make a v2 file, then put the header of a v1 log beside it
    place('v1-basic');
    let db = new Antopus(file);
    await db.close();
    const header = Buffer.alloc(16);
    header.write('LWAL0002', 0, 'latin1');
    fs.writeFileSync(file + '.wal', header);

    db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    await db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['x', 'x@example.com']);
    assert.strictEqual(logMagic(file), 'ANTWAL02');
    await db.close();
    const again = new Antopus(file);
    assert.strictEqual((await again.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 40);
    await again.close();
  });

  // ---- Several processes ----

  test('three processes open the same v1 file at once: one upgrade, one backup, no lost rows', async () => {
    place('v1-wal', true);
    const results = await Promise.all(['a', 'b', 'c'].map(name => runChild(file, 'open-insert', name)));
    assert.ok(!fs.existsSync(file + '.wal'), 'the last one to close removed the log');
    for (const r of results) assert.strictEqual(r.code, 0, r.stderr);

    assert.strictEqual(version(file), 2);
    assert.strictEqual(version(v1BackupPath(file)), 1);
    assert.ok(!fs.existsSync(v1BackupPath(file) + '.tmp'));
    assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.includes('.bak')), ['app.db.v1.bak']);

    const db = new Antopus(file);
    await assertWalData(db, 75);
    const ids = (await db.query('SELECT id FROM items;')).rows.map(r => r.id);
    assert.strictEqual(new Set(ids).size, 110, 'no id was handed out twice');
    await db.close();

    // The backup is the state before any of the three wrote
    const restored = path.join(dir, 'restored.db');
    fs.copyFileSync(v1BackupPath(file), restored);
    const old = new Antopus(restored);
    await assertWalData(old);
    await old.close();
  });

  for (const step of ['locked', 'recovered', 'backed-up', 'log-converted'] as UpgradeStep[]) {
    test(`opening while another process is in the middle of the upgrade (at "${step}") waits for it`, async () => {
      place('v1-wal', true);
      const other = runChild(file, 'pause-at', step);
      while (!fs.existsSync(file + '.paused')) await new Promise(r => setTimeout(r, 5));
      // The other process holds the lock with the upgrade half done
      assert.strictEqual(version(file), 1);
      const db = new Antopus(file);
      await assertWalData(db);
      await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', ['second-process', 1]);
      const ended = await other;
      assert.strictEqual(ended.code, 0, ended.stderr);
      await assertWalData(db, 1);
      await db.close();
      assert.strictEqual(version(file), 2);
      assert.strictEqual(version(v1BackupPath(file)), 1);
      const again = new Antopus(file);
      await assertWalData(again, 1);
      await again.close();
    });
  }

  test('a second process opens while the first still has the freshly upgraded file open', async () => {
    place('v1-wal', true);
    const db = new Antopus(file);
    await assertWalData(db);
    const ended = await runChild(file, 'open-insert', 'child');
    assert.strictEqual(ended.code, 0, ended.stderr);
    await assertWalData(db, 25);
    await db.close();
  });

  test('two connections in one process on the same v1 file', async () => {
    place('v1-wal', true);
    const a = new Antopus(file);
    const b = new Antopus(file);
    await Promise.all([assertWalData(a), assertWalData(b)]);
    await a.run('INSERT INTO items (label, qty) VALUES (?, ?);', ['from-a', 1]);
    await b.run('INSERT INTO items (label, qty) VALUES (?, ?);', ['from-b', 2]);
    await assertWalData(a, 2);
    await a.close();
    await b.close();
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['app.db', 'app.db.v1.bak']);
  });

  // ---- compact ----

  test('Antopus.compact on a v1 file gives a v2 file with all the data', async () => {
    place('v1-basic');
    const original = fs.readFileSync(file);
    const sizes = await Antopus.compact(file);
    assert.ok(sizes.after > 0);
    assert.strictEqual(version(file), 2);
    assert.ok(fs.readFileSync(file).subarray(24, 56).equals(Buffer.from(HEADER_STAMP)));
    assert.ok(fs.readFileSync(v1BackupPath(file)).equals(original));

    const db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM users;')).rows[0].n, 39);
    assert.deepStrictEqual((await db.query('SELECT id FROM users WHERE email = ?;', ['u39@example.com'])).rows, [{ id: 40 }]);
    const stored = await db.storage.bucket('docs').download('hello.txt');
    assert.strictEqual(Buffer.from(stored!.data).toString(), 'hello from format v1');
    await db.close();
  });
});
