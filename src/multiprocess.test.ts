// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus } from './index.js';

const child = fileURLToPath(new URL('./multiprocess.child.ts', import.meta.url));

/** Run the helper in its own process */
function runChild(file: string, mode: string, arg = ''): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => (stderr += d));
    proc.on('error', reject);
    proc.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child exited with ${code}: ${stderr}`))));
  });
}

describe('Several processes on one database', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-mp-'));
    file = path.join(dir, 'app.db');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('an open connection sees tables and rows another process created', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT);');
    assert.deepStrictEqual(await db.getTables(), ['clients']);

    await runChild(file, 'create');

    assert.deepStrictEqual((await db.getTables()).sort(), ['clients', 'ent_invoices']);
    assert.deepStrictEqual((await db.query('SELECT * FROM ent_invoices ORDER BY id;')).rows, [
      { id: 1, total: 9.5 },
      { id: 2, total: 20 },
    ]);
    // And it can keep writing to the shared file
    await db.run('INSERT INTO ent_invoices (total) VALUES (?);', [1]);
    await db.close();

    const reopened = new Antopus(file);
    assert.strictEqual((await reopened.query('SELECT COUNT(*) AS n FROM ent_invoices;')).rows[0].n, 3);
    await reopened.close();
    assert.ok(!fs.existsSync(file + '.wal'), 'the last connection to close removes the log');
    assert.ok(!fs.existsSync(file + '.lock'));
  });

  test('two processes write the same table at the same time', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE shared (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT, n INTEGER);');
    const childDone = runChild(file, 'insert', '600');
    for (let i = 0; i < 600; i++) await db.run('INSERT INTO shared (who, n) VALUES (?, ?);', ['parent', i]);
    await childDone;

    const rows = (await db.query('SELECT who, COUNT(*) AS n FROM shared GROUP BY who ORDER BY who;')).rows;
    assert.deepStrictEqual(rows, [{ who: 'child', n: 600 }, { who: 'parent', n: 600 }]);
    const ids = (await db.query('SELECT id FROM shared;')).rows.map(r => r.id);
    assert.strictEqual(new Set(ids).size, 1200, 'no id was handed out twice');
    await db.close();

    const reopened = new Antopus(file);
    assert.strictEqual((await reopened.query('SELECT COUNT(*) AS n FROM shared;')).rows[0].n, 1200);
    await reopened.close();
  });

  test('reads stay correct while another process checkpoints the log', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT);');
    const childDone = runChild(file, 'big', '30');
    let done = false;
    childDone.finally(() => (done = true)).catch(() => {});
    let last = 0;
    while (!done) {
      const n = (await db.query('SELECT COUNT(*) AS n FROM big;')).rows[0].n;
      assert.ok(n % 500 === 0, `whole transactions only, got ${n}`);
      assert.ok(n >= last, 'never goes back in time');
      last = n;
      await new Promise(r => setTimeout(r, 2));
    }
    await childDone;
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM big;')).rows[0].n, 15000);
    const rows = (await db.query('SELECT id FROM big ORDER BY id DESC LIMIT 3;')).rows;
    assert.deepStrictEqual(rows, [{ id: 15000 }, { id: 14999 }, { id: 14998 }]);
    await db.close();
  });

  test('a lock left by a crashed process does not block writers', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    await db.close();
    // A pid that is not running
    fs.writeFileSync(file + '.lock', '999999:dead');
    db = new Antopus(file);
    await db.run('INSERT INTO t (id) VALUES (1);');
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM t;')).rows[0].n, 1);
    await db.close();
  });
});
