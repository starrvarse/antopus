// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, antopus } from './index.js';

const child = fileURLToPath(new URL('./everyday.child.ts', import.meta.url));

/** Run the child; resolves with its output, or fails if it does not end by itself within ms */
function runChild(file: string, mode: string, arg: string, env: Record<string, string> = {}, ms = 20_000): Promise<{ out: string; err: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`child ${mode} did not exit by itself within ${ms}ms (kept alive)`));
    }, ms);
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    proc.on('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err, ms: Date.now() - started });
      else reject(new Error(`child ${mode} exited with ${code}: ${err}`));
    });
  });
}

describe('clean close on process exit', () => {
  let dir: string;
  let file: string;
  const savedHome = process.env.ANTOPUS_HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-exit-'));
    file = path.join(dir, 'e.arifdb');
    process.env.ANTOPUS_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a database left open is checkpointed and closed when the process ends; watchers and timers do not keep it alive', async () => {
    const { out, err } = await runChild(file, 'no-close', '25');
    assert.match(out, /written/);
    assert.strictEqual(err.trim(), '', 'no warning, no error');
    // Closed cleanly: everything is in the database file, the log is gone, no lock is left
    assert.ok(!fs.existsSync(`${file}.wal`), 'the log was checkpointed and removed');
    assert.ok(!fs.existsSync(`${file}.lock`));
    const db = antopus(file, { Item: { name: 'string' } });
    assert.strictEqual(await db.item.count(), 25);
    await db.close();
  });

  test('same for an encrypted database', async () => {
    const { err } = await runChild(file, 'no-close', '5', { ANTOPUS_TEST_KEY: 'exit passphrase' });
    assert.strictEqual(err.trim(), '');
    assert.ok(!fs.existsSync(`${file}.wal`));
    const db = antopus(file, { Item: { name: 'string' } }, { encryptionKey: 'exit passphrase' });
    assert.strictEqual(await db.item.count(), 5);
    await db.close();
  });

  test('a database the app closed itself (twice, and at once) is not closed again on exit', async () => {
    const { out, err } = await runChild(file, 'close-twice', '');
    assert.match(out, /closed/);
    assert.strictEqual(err.trim(), '');
    const db = new Antopus(file);
    assert.deepStrictEqual((await db.query('SELECT name FROM t')).rows, [{ name: 'once' }]);
    await db.close();
  });

  test('close() is idempotent: concurrent calls share one close, later calls do nothing', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const a = db.close();
    const b = db.close();
    assert.strictEqual(a, b, 'the same close');
    await a;
    await db.close();
    await db.close();
    // A database that never opened closes quietly too, any number of times
    fs.writeFileSync(path.join(dir, 'junk'), Buffer.alloc(4096, 9));
    const bad = new Antopus(path.join(dir, 'junk'));
    await assert.rejects(bad.initPromise);
    await bad.close();
    await bad.close();
  });
});
