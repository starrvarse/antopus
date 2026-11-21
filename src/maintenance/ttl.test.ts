// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, antopus } from '../index.js';
import { Sweeper, expiryMs } from './ttl.js';

const child = fileURLToPath(new URL('../everyday.child.ts', import.meta.url));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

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

describe('TTL: expired rows hidden at once, swept in the background', () => {
  let dir: string;
  let file: string;
  const savedHome = process.env.ANTOPUS_HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-ttl-'));
    file = path.join(dir, 'ttl.arifdb');
    process.env.ANTOPUS_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const schema = { Session: { token: 'string', expiresAt: 'date?', $ttl: 'expiresAt' } } as const;

  test('$ttl model: hidden from reads before the sweep, deleted by it (in batches), live rows kept', async () => {
    const db = antopus(file, schema, { sweepInterval: 0 });
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + 3_600_000);
    await db.session.addMany(Array.from({ length: 250 }, (_, i) => ({ token: `old ${i}`, expiresAt: past })));
    await db.session.add({ token: 'live', expiresAt: future });
    await db.session.add({ token: 'forever' });
    assert.strictEqual(await db.session.count(), 2, 'expired rows are hidden at once');
    assert.deepStrictEqual((await db.session.find()).map(s => s.token).sort(), ['forever', 'live']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM Session')).rows[0].c, 252, 'still stored until swept');
    // 250 rows: three transactions of at most 100
    assert.strictEqual(await db.$db.sweepExpired(), 250);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM Session')).rows[0].c, 2);
    assert.strictEqual(await db.$db.sweepExpired(), 0);
    assert.strictEqual((await db.check()).ok, true);
    await db.close();
  });

  test('a row that expires later disappears from reads when its time comes', async () => {
    const db = antopus(':memory:', schema, { sweepInterval: 0 });
    await db.session.add({ token: 'short', expiresAt: new Date(Date.now() + 40) });
    assert.strictEqual(await db.session.count(), 1);
    await sleep(60);
    assert.strictEqual(await db.session.count(), 0);
    assert.strictEqual(await db.session.first({ token: 'short' }), null);
    await db.close();
  });

  test('the background sweep runs by itself and its timer never keeps the process alive', async () => {
    const db = antopus(file, schema, { sweepInterval: 25 });
    await db.session.add({ token: 'x', expiresAt: new Date(Date.now() - 1) });
    const deadline = Date.now() + 3000;
    while ((await db.query('SELECT COUNT(*) AS c FROM Session')).rows[0].c !== 0) {
      assert.ok(Date.now() < deadline, 'swept in time');
      await sleep(20);
    }
    await db.close();
  });

  test('collections with { ttl }: hidden at once, swept later; Date, number and text expiries', async () => {
    const db = new Antopus({ path: file, sweepInterval: 0 });
    const col = db.collection('cache', { ttl: 'expiresAt' });
    assert.strictEqual(db.collection('cache'), col, 'the same collection object');
    const now = Date.now();
    await col.insert({ _id: 'num', expiresAt: now - 10 });
    await col.insert({ _id: 'date', expiresAt: new Date(now - 10) } as any);
    await col.insert({ _id: 'text', expiresAt: new Date(now - 10).toISOString() });
    await col.insert({ _id: 'future', expiresAt: now + 3_600_000 });
    await col.insert({ _id: 'none' });
    assert.strictEqual(await col.findById('num'), null);
    assert.strictEqual(await col.findById('date'), null);
    assert.ok(await col.findById('future'));
    assert.deepStrictEqual((await col.find()).map(d => d._id).sort(), ['future', 'none']);
    assert.strictEqual(await col.count(), 2);
    assert.strictEqual(await col.count({ _id: 'num' }), 0);
    assert.strictEqual(await db.sweepExpired(), 3);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM _doc_cache')).rows[0].c, 2);
    // Nested field names work; a different field for the same collection is refused
    const nested = db.collection('nested', { ttl: 'meta.until' });
    await nested.insert({ meta: { until: now - 1 } });
    assert.strictEqual(await nested.count(), 0);
    assert.throws(() => db.collection('cache', { ttl: 'other' }), /already expires documents by "expiresAt"/);
    assert.throws(() => db.collection('bad', { ttl: '__proto__' }), /ttl must name a field/);
    assert.throws(() => db.collection('bad2', { ttl: 5 as any }), /ttl must name a field/);
    // A collection opened first without ttl can get one later
    const late = db.collection('late');
    await late.insert({ _id: 'gone', exp: now - 1 });
    db.collection('late', { ttl: 'exp' });
    assert.strictEqual(await late.count(), 0);
    assert.strictEqual(await db.sweepExpired(), 2);
    await db.close();
  });

  test('works on an encrypted database', async () => {
    const db = antopus(file, schema, { sweepInterval: 0, encryptionKey: 'ttl passphrase' });
    await db.session.add({ token: 'enc-old', expiresAt: new Date(Date.now() - 5) });
    await db.session.add({ token: 'enc-new', expiresAt: new Date(Date.now() + 60_000) });
    await db.$db.collection('c', { ttl: 'e' }).insert({ e: 1 });
    await db.kv.set('k', 1, { ttl: 1 });
    await sleep(10);
    assert.strictEqual(await db.$db.sweepExpired(), 3);
    assert.deepStrictEqual((await db.session.find()).map(s => s.token), ['enc-new']);
    assert.strictEqual((await db.check()).ok, true);
    await db.close();
  });

  test('two processes sweeping the same file do not fight: every expired row is deleted exactly once', async () => {
    const db = antopus(file, schema, { sweepInterval: 0 });
    const past = new Date(Date.now() - 1000);
    await db.session.addMany(Array.from({ length: 600 }, (_, i) => ({ token: `t${i}`, expiresAt: past })));
    await db.session.add({ token: 'keep', expiresAt: new Date(Date.now() + 60_000) });
    const kid = runChild(file, 'sweep');
    let mine = 0;
    for (let i = 0; i < 5; i++) mine += await db.$db.sweepExpired();
    const theirs = Number((await kid).match(/swept (\d+)/)![1]);
    assert.strictEqual(mine + theirs, 600);
    assert.deepStrictEqual((await db.session.find()).map(s => s.token), ['keep']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM Session')).rows[0].c, 1);
    assert.strictEqual((await db.check()).ok, true);
    await db.close();
  });

  test('a sweep waits its turn: it never runs inside the app\'s transaction and yields between batches', async () => {
    const db = antopus(':memory:', schema, { sweepInterval: 0 });
    await db.session.addMany(Array.from({ length: 300 }, (_, i) => ({ token: `t${i}`, expiresAt: new Date(Date.now() - 1) })));
    await assert.rejects(db.$tx(() => db.$db.sweepExpired()), /not possible inside a transaction/);
    // Other work gets in between the batches
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    const n = await db.$db.sweepExpired();
    clearInterval(timer);
    assert.strictEqual(n, 300);
    assert.ok(ticks >= 1, 'the event loop ran during the sweep');
    await db.close();
  });

  test('Sweeper: failures are warnings in the background, errors when called directly', async () => {
    const calls: string[] = [];
    const host = {
      transaction: <T>(fn: () => Promise<T>) => fn(),
      read: <T>(fn: () => Promise<T>) => fn(),
      isClosed: () => false,
    };
    const sweeper = new Sweeper(host, 0);
    sweeper.add({
      name: 'broken',
      due: async () => true,
      sweep: async () => {
        calls.push('sweep');
        throw new Error('disk on fire');
      },
    });
    await assert.rejects(sweeper.run(), /disk on fire/);
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    try {
      assert.strictEqual(await sweeper.run(true), 0);
      await sleep(5);
      assert.ok(warnings.some(w => w.message.includes('disk on fire')));
    } finally {
      process.off('warning', onWarning);
    }
    await sweeper.stop();
  });

  test('expiryMs reads numbers, Dates and date text', () => {
    assert.strictEqual(expiryMs(5), 5);
    assert.strictEqual(expiryMs(new Date(7)), 7);
    assert.strictEqual(expiryMs('1970-01-01T00:00:00.010Z'), 10);
    assert.strictEqual(expiryMs('not a date'), null);
    assert.strictEqual(expiryMs(null), null);
    assert.strictEqual(expiryMs({}), null);
    assert.strictEqual(expiryMs(NaN), null);
  });
});
