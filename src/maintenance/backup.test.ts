// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, EncryptionError, antopus, inspectFile } from '../index.js';

const child = fileURLToPath(new URL('../everyday.child.ts', import.meta.url));

function runChild(file: string, mode: string, arg = '', env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    proc.on('error', reject);
    proc.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`child ${mode} exited with ${code}: ${err}`))));
  });
}

/** Start a child that keeps the database open; resolves once it said "open" */
function holdOpen(file: string, rows: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, 'hold', String(rows)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => {
      out += d;
      if (out.includes('open')) resolve(proc);
    });
    proc.stderr.on('data', d => (err += d));
    proc.on('exit', code => reject(new Error(`hold child ended (${code}) before it was open: ${err}`)));
  });
}

function kill(proc: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    proc.removeAllListeners('exit');
    proc.on('exit', () => resolve());
    proc.kill('SIGKILL');
  });
}

describe('backup and restore', () => {
  let dir: string;
  let file: string;
  const savedHome = process.env.ANTOPUS_HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-backup-'));
    file = path.join(dir, 'main.arifdb');
    process.env.ANTOPUS_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a backup is a complete database holding everything committed before it started', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER); CREATE INDEX t_n ON t (n)');
    for (let i = 0; i < 500; i++) await db.run('INSERT INTO t (name, n) VALUES (?, ?)', [`row ${i}`, i % 13]);
    await db.kv.set('k', { v: 1 });
    const result = await db.backup(path.join(dir, 'backups', 'b1.arifdb'));
    assert.strictEqual(result.encrypted, false);
    assert.strictEqual(result.keyFile, null);
    assert.strictEqual(result.method, 'snapshot');
    assert.strictEqual(result.bytes, fs.statSync(result.file).size);
    // Writes after the backup are not in it
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['after', 1]);
    const b = new Antopus(result.file);
    assert.strictEqual((await b.query('SELECT COUNT(*) AS c FROM t')).rows[0].c, 500);
    assert.deepStrictEqual(await b.kv.get('k'), { v: 1 });
    assert.deepStrictEqual((await b.query('SELECT name FROM t WHERE n = 12 ORDER BY id LIMIT 1')).rows, [{ name: 'row 12' }]);
    assert.deepStrictEqual(await b.check().then(r => [r.ok, r.problems]), [true, []]);
    await b.close();
    // No temporary file is left next to the backup
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'backups')), ['b1.arifdb']);
    await db.close();
  });

  test('consistent while writers keep going: a writer loop here and in another process', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE IF NOT EXISTS loop (id INTEGER PRIMARY KEY AUTOINCREMENT, pad TEXT)');
    for (let i = 0; i < 2000; i++) await db.run('INSERT INTO loop (pad) VALUES (?)', ['y'.repeat(500)]);
    let stop = false;
    let written = 0;
    const local = (async () => {
      while (!stop) {
        await db.transaction(async () => {
          await db.run('INSERT INTO loop (pad) VALUES (?)', ['z'.repeat(800)]);
          await db.run('UPDATE loop SET pad = ? WHERE id = ?', ['u', 1 + (written % 2000)]);
        });
        written++;
        // (Commits here finish without waiting for any I/O callback: give timers and child
        // process events their turn, as any real app does between requests)
        await new Promise(r => setImmediate(r));
      }
    })();
    const remote = runChild(file, 'write-loop', '1500');
    const backups: string[] = [];
    for (let i = 0; i < 3; i++) {
      const target = path.join(dir, `during-${i}.arifdb`);
      await db.backup(target);
      backups.push(target);
    }
    await remote;
    stop = true;
    await local;
    assert.ok(written > 0, 'the local writer ran during the backups');
    for (const target of backups) {
      const b = new Antopus(target);
      const check = await b.check();
      assert.deepStrictEqual(check.problems, [], target);
      assert.ok(check.ok);
      const n = (await b.query('SELECT COUNT(*) AS c FROM loop')).rows[0].c;
      assert.ok(n >= 2000, `${target}: ${n} rows`);
      await b.close();
    }
    assert.deepStrictEqual((await db.check()).problems, []);
    await db.close();
  });

  test('refuses this database, an open database, and calls inside a transaction', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    await assert.rejects(db.backup(file), /is this database/);
    await assert.rejects(db.backup(`${file}.wal`), /is this database/);
    const other = path.join(dir, 'other.arifdb');
    const otherDb = new Antopus(other);
    await otherDb.exec('CREATE TABLE o (id INTEGER PRIMARY KEY)');
    await assert.rejects(db.backup(other), /open in this process/);
    await otherDb.close();
    await assert.rejects(db.transaction(() => db.backup(path.join(dir, 'x.arifdb'))), /inside a transaction/);
    await assert.rejects(db.backup(''), /must be a path/);
    await db.close();
    await assert.rejects(db.backup(path.join(dir, 'y.arifdb')), /closed/);
  });

  test('an in-memory database backs up to a plain database file', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE m (id INTEGER PRIMARY KEY, v TEXT)');
    await db.run('INSERT INTO m (id, v) VALUES (?, ?)', [1, 'from memory']);
    const r = await db.backup(path.join(dir, 'mem.arifdb'));
    assert.strictEqual(r.method, 'memory');
    const b = new Antopus(r.file);
    assert.deepStrictEqual((await b.query('SELECT v FROM m')).rows, [{ v: 'from memory' }]);
    assert.ok((await b.check()).ok);
    await b.close();
    await db.close();
  });

  test('restore puts a backup in place; the target\'s old log is not replayed onto it', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['in backup', 1]);
    const backup = path.join(dir, 'b.arifdb');
    await db.backup(backup);
    await db.close();

    // A target whose process crashed with committed pages still in its log
    const target = path.join(dir, 'target.arifdb');
    const holder = await holdOpen(target, 30);
    await kill(holder);
    assert.ok(fs.existsSync(`${target}.wal`) && fs.statSync(`${target}.wal`).size > 16, 'the crash left a log with commits');
    const r = await Antopus.restore(backup, target);
    assert.strictEqual(r.encrypted, false);
    assert.strictEqual(r.bytes, fs.statSync(backup).size);
    assert.ok(!fs.existsSync(`${target}.wal`));
    const t = new Antopus(target);
    assert.deepStrictEqual((await t.query('SELECT name FROM t')).rows, [{ name: 'in backup' }]);
    assert.ok((await t.check()).ok);
    await t.close();
    // Restoring onto a path that does not exist yet works too
    const fresh = path.join(dir, 'new', 'fresh.arifdb');
    await Antopus.restore(backup, fresh);
    const f = new Antopus(fresh);
    assert.strictEqual((await f.query('SELECT COUNT(*) AS c FROM t')).rows[0].c, 1);
    await f.close();
  });

  test('restore refuses to overwrite an open database (here or in another process) and checks the backup', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const backup = path.join(dir, 'b.arifdb');
    await db.backup(backup);
    await assert.rejects(Antopus.restore(backup, file), /open in this process/);
    await db.close();
    const busy = path.join(dir, 'busy.arifdb');
    const holder = await holdOpen(busy, 1);
    try {
      await assert.rejects(Antopus.restore(backup, busy), /open in another process \(pid \d+\)/);
    } finally {
      await kill(holder);
    }
    // Not a database / missing / empty / same file
    const junk = path.join(dir, 'junk.bin');
    fs.writeFileSync(junk, Buffer.alloc(8192, 7));
    await assert.rejects(Antopus.restore(junk, path.join(dir, 'z.arifdb')), /not an Antopus database/);
    await assert.rejects(Antopus.restore(path.join(dir, 'nope'), path.join(dir, 'z.arifdb')), /does not exist/);
    fs.writeFileSync(path.join(dir, 'empty'), '');
    await assert.rejects(Antopus.restore(path.join(dir, 'empty'), path.join(dir, 'z.arifdb')), /empty/);
    await assert.rejects(Antopus.restore(backup, backup), /same file/);
    assert.ok(!fs.existsSync(path.join(dir, 'z.arifdb')), 'nothing was created by a refused restore');
  });

  test('encrypted database: the backup is encrypted, opens with the same key, holds no plaintext', async () => {
    const key = 'backup passphrase';
    const db = antopus(file, { Secret: { text: 'string' } }, { encryptionKey: key });
    await db.secret.add({ text: 'plaintext-marker-xyz' });
    const r = await db.backup(path.join(dir, 'enc-backup.arifdb'));
    assert.strictEqual(r.encrypted, true);
    assert.strictEqual(r.keyFile, null);
    await db.close();
    assert.ok(!fs.readFileSync(r.file).includes('plaintext-marker-xyz'));
    assert.strictEqual(inspectFile(r.file).encrypted, true);
    await assert.rejects(new Antopus({ path: r.file }).initPromise, (e: any) => e instanceof EncryptionError && e.code === 'KEY_REQUIRED');
    await assert.rejects(new Antopus({ path: r.file, encryptionKey: 'wrong' }).initPromise, (e: any) => e.code === 'WRONG_KEY');
    const b = antopus(r.file, { Secret: { text: 'string' } }, { encryptionKey: key });
    assert.deepStrictEqual((await b.secret.find()).map(s => s.text), ['plaintext-marker-xyz']);
    assert.ok((await b.check()).ok);
    await b.close();
    // Restore keeps it encrypted
    const target = path.join(dir, 'restored.arifdb');
    assert.strictEqual((await Antopus.restore(r.file, target)).encrypted, true);
    const t = new Antopus({ path: target, encryptionKey: key });
    assert.strictEqual((await t.query('SELECT COUNT(*) AS c FROM Secret')).rows[0].c, 1);
    await t.close();
  });

  test('automatic key file: the backup names the key file it needs; restore elsewhere needs a copy of it', async () => {
    const db = new Antopus({ path: file, encryption: true });
    await db.exec('CREATE TABLE s (id INTEGER PRIMARY KEY, v TEXT)');
    await db.run('INSERT INTO s (id, v) VALUES (1, ?)', ['key file data']);
    const r = await db.backup(path.join(dir, 'kf-backup.arifdb'));
    await db.close();
    assert.ok(r.keyFile && fs.existsSync(r.keyFile), 'the key file it needs is named');
    assert.ok(r.keyFile!.startsWith(path.join(dir, 'home', 'keys')));
    const savedKey = path.join(dir, 'saved.key');
    fs.copyFileSync(r.keyFile!, savedKey);
    // Same machine: opens with the key file that is there
    const same = new Antopus({ path: r.file });
    assert.strictEqual((await same.query('SELECT v FROM s')).rows[0].v, 'key file data');
    await same.close();

    // "Another machine": a data folder without the key file
    process.env.ANTOPUS_HOME = path.join(dir, 'other-home');
    const target = path.join(dir, 'elsewhere.arifdb');
    await assert.rejects(Antopus.restore(r.file, target), (e: any) => e instanceof EncryptionError && e.code === 'KEY_REQUIRED' && /keyFile/.test(e.message));
    assert.ok(!fs.existsSync(target));
    // A key file that is not this database's key is refused before anything is installed
    const wrongKey = path.join(dir, 'wrong.key');
    fs.writeFileSync(wrongKey, `antopus-key-v1:${'ab'.repeat(32)}\n`);
    await assert.rejects(Antopus.restore(r.file, target, { keyFile: wrongKey }), (e: any) => e.code === 'WRONG_KEY');
    fs.writeFileSync(path.join(dir, 'garbage.key'), 'nothing');
    await assert.rejects(Antopus.restore(r.file, target, { keyFile: path.join(dir, 'garbage.key') }), (e: any) => e.code === 'KEY_FILE');
    await Antopus.restore(r.file, target, { keyFile: savedKey });
    assert.ok(fs.existsSync(r.keyFile!.replace(path.join(dir, 'home'), path.join(dir, 'other-home'))), 'installed in this data folder');
    const t = new Antopus({ path: target });
    assert.strictEqual((await t.query('SELECT v FROM s')).rows[0].v, 'key file data');
    await t.close();
  });

  test('the simple client has db.backup and db.check', async () => {
    const db = antopus(file, { Thing: { name: 'string' } });
    await db.thing.add({ name: 'one' });
    const r = await db.backup(path.join(dir, 'simple.arifdb'));
    assert.ok(fs.existsSync(r.file));
    assert.deepStrictEqual(await db.check().then(c => c.ok), true);
    assert.deepStrictEqual(await db.as({ user: 1 }).check().then(c => c.ok), true);
    await db.close();
  });
});
