// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, antopus, MAX_KV_KEY_BYTES } from '../index.js';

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

describe('key-value store', () => {
  let dir: string;
  let file: string;
  const savedHome = process.env.ANTOPUS_HOME;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-kv-'));
    file = path.join(dir, 'kv.arifdb');
    process.env.ANTOPUS_HOME = path.join(dir, 'home');
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('set / get / has / del with JSON values and bytes', async () => {
    const db = new Antopus(file);
    const value = { name: 'Ada', tags: ['x', 'y'], n: 1.5, ok: true, none: null, nested: { deep: [1, { a: 2 }] } };
    await db.kv.set('user:1', value);
    await db.kv.set('str', 'text');
    await db.kv.set('num', 42);
    await db.kv.set('nil', null);
    await db.kv.set('bytes', new Uint8Array([0, 1, 2, 255]));
    assert.deepStrictEqual(await db.kv.get('user:1'), value);
    assert.strictEqual(await db.kv.get('str'), 'text');
    assert.strictEqual(await db.kv.get('num'), 42);
    assert.strictEqual(await db.kv.get('nil'), null);
    assert.ok(await db.kv.has('nil'), 'a stored null is there');
    const bytes = await db.kv.get('bytes');
    assert.ok(bytes instanceof Uint8Array);
    assert.deepStrictEqual([...bytes], [0, 1, 2, 255]);
    assert.strictEqual(await db.kv.get('missing'), undefined);
    assert.strictEqual(await db.kv.has('missing'), false);
    // Dates come back as JSON gives them
    await db.kv.set('when', { at: new Date(0) } as any);
    assert.deepStrictEqual(await db.kv.get('when'), { at: '1970-01-01T00:00:00.000Z' });
    // Replace, delete
    await db.kv.set('str', 'other');
    assert.strictEqual(await db.kv.get('str'), 'other');
    assert.strictEqual(await db.kv.del('str'), true);
    assert.strictEqual(await db.kv.del('str'), false);
    assert.strictEqual(await db.kv.get('str'), undefined);
    // A big value goes to overflow pages and comes back whole
    const big = 'z'.repeat(200_000);
    await db.kv.set('big', big);
    assert.strictEqual(await db.kv.get('big'), big);
    await db.close();
    // Durable
    const again = new Antopus(file);
    assert.deepStrictEqual(await again.kv.get('user:1'), value);
    assert.strictEqual(await again.kv.get('big'), big);
    await again.close();
  });

  test('values that are not JSON, bad keys and limits are refused with clear errors', async () => {
    const db = new Antopus(':memory:');
    await assert.rejects(db.kv.set('f', (() => 1) as any), /not a JSON value/);
    await assert.rejects(db.kv.set('u', undefined as any), /not a JSON value/);
    await assert.rejects(db.kv.set('b', 10n as any), /cannot be stored/);
    const cyclic: any = {};
    cyclic.self = cyclic;
    await assert.rejects(db.kv.set('c', cyclic), /cannot be stored/);
    await assert.rejects(db.kv.set('', 1), /non-empty string/);
    await assert.rejects(db.kv.set(5 as any, 1), /non-empty string/);
    await assert.rejects(db.kv.set('x'.repeat(MAX_KV_KEY_BYTES + 1), 1), /longer than 512 bytes/);
    await assert.rejects(db.kv.set('é'.repeat(300), 1), /longer than 512 bytes/, 'counted in UTF-8 bytes');
    await assert.rejects(db.kv.set('\uD800', 1), /lone surrogate/);
    await assert.rejects(db.kv.set('k', 1, { ttl: 0 }), /ttl/);
    await assert.rejects(db.kv.set('k', 1, { ttl: -5 }), /ttl/);
    await assert.rejects(db.kv.set('k', 1, { ttl: NaN }), /ttl/);
    await assert.rejects(db.kv.incr('k', NaN), /finite number/);
    assert.throws(() => db.kv.ns(''), /non-empty/);
    assert.throws(() => db.kv.ns('a\u0000b'), /\\0/);
    assert.throws(() => db.kv.ns('n'.repeat(200)), /longer than 128/);
    // Prototype keys are plain keys, and JSON with __proto__ does not pollute anything
    await db.kv.set('__proto__', { polluted: true });
    await db.kv.set('obj', JSON.parse('{"__proto__": {"polluted": true}}'));
    assert.deepStrictEqual(await db.kv.get('__proto__'), { polluted: true });
    assert.strictEqual(({} as any).polluted, undefined);
    assert.strictEqual(Object.getPrototypeOf(await db.kv.get('obj')), Object.prototype);
    await db.close();
  });

  test('incr: starts at 0, adds, keeps the expiry, refuses non-numbers', async () => {
    const db = new Antopus(':memory:');
    assert.strictEqual(await db.kv.incr('hits'), 1);
    assert.strictEqual(await db.kv.incr('hits', 10), 11);
    assert.strictEqual(await db.kv.incr('hits', -2.5), 8.5);
    await db.kv.set('name', 'x');
    await assert.rejects(db.kv.incr('name'), /holds a string, not a number/);
    await db.kv.set('blob', new Uint8Array([1]));
    await assert.rejects(db.kv.incr('blob'), /holds bytes/);
    await db.kv.set('limited', 5, { ttl: 60_000 });
    assert.strictEqual(await db.kv.incr('limited'), 6);
    await db.kv.set('short', 5, { ttl: 30 });
    await sleep(50);
    // Expired: counts from 0 again
    assert.strictEqual(await db.kv.incr('short'), 1);
    await db.close();
  });

  test('incr is atomic across processes', async () => {
    const db = new Antopus(file);
    await db.kv.set('counter', 0);
    const kids = [runChild(file, 'incr', '40'), runChild(file, 'incr', '40')];
    for (let i = 0; i < 40; i++) await db.kv.incr('counter');
    await Promise.all(kids);
    assert.strictEqual(await db.kv.get('counter'), 120);
    await db.close();
  });

  test('ttl: hidden at once on read, gone from keys(), removed by the sweep', async () => {
    const db = new Antopus({ path: file, sweepInterval: 0 });
    await db.kv.set('soon', 'a', { ttl: 20 });
    await db.kv.set('later', 'b', { ttl: 60_000 });
    await db.kv.set('never', 'c');
    assert.strictEqual(await db.kv.get('soon'), 'a');
    await sleep(40);
    assert.strictEqual(await db.kv.get('soon'), undefined, 'hidden before any sweep');
    assert.strictEqual(await db.kv.has('soon'), false);
    assert.deepStrictEqual(await db.kv.keys(), ['later', 'never']);
    assert.strictEqual(await db.kv.del('soon'), false, 'an expired key counts as not there');
    await db.kv.set('soon2', 'x', { ttl: 10 });
    // Setting again without ttl drops the expiry
    await db.kv.set('kept', 'v', { ttl: 10 });
    await db.kv.set('kept', 'v2');
    await sleep(30);
    assert.strictEqual(await db.sweepExpired(), 1);
    assert.strictEqual(await db.kv.get('kept'), 'v2');
    const kvRows = (await db.query('SELECT k FROM _antopus_kv')).rows.map(r => r.k.split('\u0000')[1]).sort();
    assert.deepStrictEqual(kvRows, ['kept', 'later', 'never']);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM _antopus_kv_ttl')).rows[0].c, 1, 'only "later" has an expiry entry');
    await db.close();
  });

  test('the background sweep runs on its own (unref\'ed timer)', async () => {
    const db = new Antopus({ path: file, sweepInterval: 30 });
    await db.kv.set('t', 1, { ttl: 5 });
    await sleep(150);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM _antopus_kv')).rows[0].c, 0);
    await db.close();
    assert.throws(() => new Antopus({ path: ':memory:', sweepInterval: -1 }), /sweepInterval/);
  });

  test('namespaces are isolated; keys(prefix) and clear() stay inside one', async () => {
    const db = new Antopus(':memory:');
    const sessions = db.kv.ns('sessions');
    const cache = db.kv.ns('cache');
    await db.kv.set('a', 'root');
    await sessions.set('a', 'session');
    await sessions.set('ab', 'session 2');
    await sessions.set('b', 'session 3');
    await cache.set('a', 'cached');
    await sessions.ns('deep').set('a', 'deep');
    assert.strictEqual(await db.kv.get('a'), 'root');
    assert.strictEqual(await sessions.get('a'), 'session');
    assert.strictEqual(await cache.get('a'), 'cached');
    assert.strictEqual(await db.kv.ns('sessions.deep').get('a'), 'deep');
    assert.strictEqual(sessions.ns('deep').namespace, 'sessions.deep');
    assert.deepStrictEqual(await sessions.keys(), ['a', 'ab', 'b']);
    assert.deepStrictEqual(await sessions.keys('a'), ['a', 'ab']);
    assert.deepStrictEqual(await sessions.keys('', { limit: 2 }), ['a', 'ab']);
    assert.deepStrictEqual(await db.kv.keys(), ['a']);
    assert.strictEqual(await sessions.clear(), 3);
    assert.deepStrictEqual(await sessions.keys(), []);
    assert.strictEqual(await cache.get('a'), 'cached');
    assert.strictEqual(await db.kv.get('a'), 'root');
    assert.strictEqual(await db.kv.ns('sessions.deep').get('a'), 'deep');
    await db.close();
  });

  test('kv joins transactions: rolled back with the rest', async () => {
    const db = new Antopus(':memory:');
    await assert.rejects(
      db.transaction(async () => {
        await db.kv.set('in-tx', 1);
        await db.kv.incr('n');
        throw new Error('undo');
      })
    );
    assert.strictEqual(await db.kv.get('in-tx'), undefined);
    assert.strictEqual(await db.kv.get('n'), undefined);
    await db.close();
  });

  test('row-level security does not apply: db.as(ctx).kv is the same store (Antopus and simple client)', async () => {
    const db = antopus(':memory:', { Doc: { title: 'string' } });
    await db.kv.set('shared', 1);
    assert.strictEqual(await db.as({ user: 'x' }).kv.get('shared'), 1);
    await db.as({ user: 'y' }).kv.set('from-y', 2);
    assert.strictEqual(await db.kv.get('from-y'), 2);
    assert.strictEqual(db.$db.as({ user: 'z' }).kv, db.$db.kv);
    await db.close();
  });

  test('works on an encrypted database: nothing readable in the file', async () => {
    const key = 'kv passphrase';
    const db = new Antopus({ path: file, encryptionKey: key });
    await db.kv.set('secret-key-marker', { v: 'secret-value-marker' }, { ttl: 60_000 });
    assert.strictEqual(await db.kv.incr('count'), 1);
    await db.close();
    const raw = fs.readFileSync(file);
    assert.ok(!raw.includes('secret-key-marker') && !raw.includes('secret-value-marker'));
    const again = new Antopus({ path: file, encryptionKey: key });
    assert.deepStrictEqual(await again.kv.get('secret-key-marker'), { v: 'secret-value-marker' });
    await again.close();
  });
});
