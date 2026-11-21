// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Pen-test round 3: attacks on what 0.3.0 added (encryption, the new SQL, the simple API, the
 * graph, key-value, AI tools, db.ask, MCP, the Studio's new endpoints, AI adapters, release
 * signatures). Each case throws (an assert) when an attack gets through.
 *
 * The cases take the library as an argument, so the same checks run against the source (the
 * committed test src/security.test.ts, in CI) and against the built package (test/pentest3.mts
 * runs them on src/ and on dist/). Nothing here is part of the package.
 */
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as IndexModule from './index.js';
import type * as StudioModule from './studio/index.js';
import type * as AiModule from './ai/index.js';
import type * as SignatureModule from './release/signature.js';
import { PREAMBLE_SIZE, SEALED_PAGE_SIZE } from './crypto/preamble.js';
import { stubServer } from './ai/stub.test-helper.js';

/** What the cases need from the library (loaded from src/ or from dist/) */
export interface Lib {
  index: typeof IndexModule;
  studio: typeof StudioModule;
  ai: typeof AiModule;
  signature: typeof SignatureModule;
  /** The built package folder, when testing a build (for the signature checks) */
  dist?: string;
}

export interface Case {
  area: string;
  name: string;
  run(lib: Lib, tmp: string): Promise<void>;
}

const KEY = '8f1c3a5e7b9d0f2468ace13579bdf02468ace13579bdf0123456789abcdef012';
const OTHER_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const API_KEY = 'AIzaSyD-PENTEST3-SECRET-0123456789abcdefXYZ';

async function failure(p: PromiseLike<unknown> | (() => PromiseLike<unknown>)): Promise<any> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (err) {
    return err;
  }
  assert.fail('expected the operation to be refused');
}

function noPollution(): void {
  for (const k of ['polluted', 'admin', 'x', 'isAdmin']) assert.equal(({} as any)[k], undefined, `Object.prototype.${k} was set`);
}

const fileIn = (tmp: string, name: string) => path.join(tmp, `${name}-${crypto.randomBytes(4).toString('hex')}.arifdb`);

async function encryptedFile(lib: Lib, tmp: string, rows = 200): Promise<string> {
  const file = fileIn(tmp, 'enc');
  const db = new lib.index.Antopus({ path: file, encryptionKey: KEY });
  await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT, amount INTEGER)');
  await db.transaction(async () => {
    for (let i = 0; i < rows; i++) await db.run('INSERT INTO ledger (id, memo, amount) VALUES (?, ?, ?)', [i, `PT3-MARKER-${i}-${'x'.repeat(40)}`, i * 10]);
  });
  await db.close();
  return file;
}

/** Open and read everything; the error, or null */
async function openAndRead(lib: Lib, file: string, key: string | null = KEY): Promise<any> {
  const db = new lib.index.Antopus({ path: file, ...(key ? { encryptionKey: key } : {}) });
  try {
    const rows = (await db.query('SELECT * FROM ledger')).rows;
    for (const r of rows) assert.match(String(r.memo), /^PT3-MARKER-\d+-x+$/, 'garbage came back instead of an error');
    return null;
  } catch (err) {
    return err;
  } finally {
    await db.close().catch(() => {});
  }
}

/** A raw HTTP request (fetch cannot set Host) */
function request(base: string, pathName: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; raw?: string | Buffer } = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  const url = new URL(pathName, base);
  return new Promise((resolve, reject) => {
    const data = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method ?? (data === undefined ? 'GET' : 'POST'),
        // A fresh connection each time: a server that refused a body closes its connection
        agent: false,
        headers: { ...(data !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}), ...opts.headers },
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
      }
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

/** A chat model that plays back fixed replies */
function scripted(replies: any[]): any {
  let i = 0;
  const fn = async () => replies[Math.min(i++, replies.length - 1)];
  (fn as any).model = 'scripted';
  return fn;
}

async function shop(lib: Lib) {
  const db = lib.index.antopus(
    ':memory:',
    {
      User: { email: 'string unique', name: 'string?', phone: 'string? encrypted lookup', password: 'password', tenant: 'int = 1', posts: 'Post[]' },
      Post: { title: 'string search', views: 'int = 0', author: 'User' },
    },
    { fieldKey: 'b'.repeat(64), sweepInterval: 0 }
  );
  await db.user.add({ email: 'ada@x.io', name: 'Ada', phone: '555-SECRET-1', password: 'pw-ada-secret', tenant: 1, posts: [{ title: 'Engines' }] });
  await db.user.add({ email: 'bob@x.io', name: 'Bob', phone: '555-SECRET-2', password: 'pw-bob-secret', tenant: 2, posts: [{ title: 'Pasta' }] });
  return db;
}

export const CASES: Case[] = [
  // ---------------------------------------------------------------- encryption
  {
    area: 'encryption',
    name: 'wrong key, no key, a key for a plain file: refused with WRONG_KEY / KEY_REQUIRED / NOT_ENCRYPTED, the file unchanged',
    async run(lib, tmp) {
      const file = await encryptedFile(lib, tmp, 20);
      const before = fs.readFileSync(file);
      assert.equal((await openAndRead(lib, file, OTHER_KEY))?.code, 'WRONG_KEY');
      assert.equal((await openAndRead(lib, file, 'a guessed passphrase'))?.code, 'WRONG_KEY');
      assert.equal((await openAndRead(lib, file, null))?.code, 'KEY_REQUIRED');
      assert.deepEqual(fs.readFileSync(file), before);
      assert.deepEqual(fs.readdirSync(tmp).filter(f => f.startsWith(path.basename(file))), [path.basename(file)], 'failed opens leave no log or lock behind');
      const plain = fileIn(tmp, 'plain');
      const db = new lib.index.Antopus(plain);
      await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT)');
      await db.close();
      assert.equal((await openAndRead(lib, plain, KEY))?.code, 'NOT_ENCRYPTED');
    },
  },
  {
    area: 'encryption',
    name: 'a flipped byte in any page: TAMPERED (or a format error), never garbage',
    async run(lib, tmp) {
      const file = await encryptedFile(lib, tmp);
      const pristine = fs.readFileSync(file);
      const pages = (pristine.length - PREAMBLE_SIZE) / SEALED_PAGE_SIZE;
      let refused = 0;
      for (let page = 0; page < pages; page++) {
        const bytes = Buffer.from(pristine);
        bytes[PREAMBLE_SIZE + page * SEALED_PAGE_SIZE + 100 + (page % 3000)] ^= 0x20;
        fs.writeFileSync(file, bytes);
        const err = await openAndRead(lib, file);
        if (err) {
          assert.ok(['TAMPERED', 'WRONG_KEY'].includes(err.code) || err.name === 'FormatError', `page ${page}: ${err.stack ?? err}`);
          refused++;
        }
      }
      // Only a freed page (nothing points at it) can change without notice
      assert.ok(refused >= pages - 2, `only ${refused} of ${pages} damaged pages were noticed`);
    },
  },
  {
    area: 'encryption',
    name: 'pages swapped within a file, and a page from another file with the same key: TAMPERED',
    async run(lib, tmp) {
      const file = await encryptedFile(lib, tmp);
      const other = await encryptedFile(lib, tmp);
      const pristine = fs.readFileSync(file);
      const at = (p: number) => PREAMBLE_SIZE + p * SEALED_PAGE_SIZE;
      const swapped = Buffer.from(pristine);
      pristine.copy(swapped, at(1), at(2), at(3));
      pristine.copy(swapped, at(2), at(1), at(2));
      fs.writeFileSync(file, swapped);
      assert.equal((await openAndRead(lib, file))?.code, 'TAMPERED');
      const foreign = Buffer.from(pristine);
      fs.readFileSync(other).copy(foreign, at(1), at(1), at(2));
      fs.writeFileSync(file, foreign);
      assert.equal((await openAndRead(lib, file))?.code, 'TAMPERED');
      // Truncated in the middle of a page
      fs.writeFileSync(file, pristine.subarray(0, at(2) + 1000));
      assert.ok(await openAndRead(lib, file));
      fs.writeFileSync(file, pristine);
      assert.equal(await openAndRead(lib, file), null);
    },
  },
  {
    area: 'encryption',
    name: 'hostile scrypt settings in a file are refused at once (no 17-second key stretch per open)',
    async run(lib, tmp) {
      const file = fileIn(tmp, 'scrypt');
      const db = new lib.index.Antopus({ path: file, encryptionKey: 'a passphrase for the test' });
      await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT)');
      await db.close();
      const bytes = fs.readFileSync(file);
      // logN 20, r 2, p 16: the most the memory bound allows, 128 times the default work
      bytes.writeUInt32LE(20, 164);
      bytes.writeUInt32LE(2, 168);
      bytes.writeUInt32LE(16, 172);
      fs.writeFileSync(file, bytes);
      const started = Date.now();
      const err = await openAndRead(lib, file, 'a passphrase for the test');
      assert.ok(err, 'a file with hostile scrypt settings opened');
      assert.ok(['UNSUPPORTED', 'TAMPERED', 'WRONG_KEY'].includes(err.code), String(err));
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    },
  },
  {
    area: 'encryption',
    name: 'no plaintext of rows in the file or the log, also mid-transaction',
    async run(lib, tmp) {
      const file = await encryptedFile(lib, tmp, 50);
      const db = new lib.index.Antopus({ path: file, encryptionKey: KEY });
      await db.run('INSERT INTO ledger (id, memo, amount) VALUES (?, ?, ?)', [9999, 'PT3-LIVE-SECRET', 1]);
      for (const f of [file, `${file}.wal`]) if (fs.existsSync(f)) assert.ok(!fs.readFileSync(f).includes('PT3-'), `${path.basename(f)} holds plaintext`);
      await db.close();
      assert.ok(!fs.readFileSync(file).includes('PT3-'));
    },
  },

  // ---------------------------------------------------------------- SQL
  {
    area: 'sql',
    name: 'parameters stay data in joins, CTEs, ON CONFLICT, RETURNING, views and subqueries',
    async run(lib) {
      const db = new lib.index.Antopus(':memory:');
      await db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT UNIQUE, secret TEXT)');
      await db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total INTEGER)');
      await db.run('INSERT INTO users (id, name, secret) VALUES (1, ?, ?)', ['admin', 'top']);
      await db.run('INSERT INTO orders (id, user_id, total) VALUES (1, 1, 10)');
      const evil = ["' OR '1'='1", "x'); DROP TABLE users; --", '1 OR 1=1', "admin' --", '"; DELETE FROM users; --'];
      for (const v of evil) {
        assert.equal((await db.query('SELECT u.name FROM users u JOIN orders o ON o.user_id = u.id AND u.name = ?', [v])).rows.length, 0);
        assert.equal((await db.query('WITH t AS (SELECT * FROM users WHERE name = ?) SELECT * FROM t', [v])).rows.length, 0);
        assert.equal((await db.query('SELECT * FROM users WHERE id IN (SELECT user_id FROM orders WHERE total = ?)', [v])).rows.length, 0);
        assert.equal((await db.query('SELECT * FROM users WHERE EXISTS (SELECT 1 FROM orders WHERE orders.user_id = users.id AND ? = 1)', [v])).rows.length, 0);
        const ret = await db.query('INSERT INTO users (name, secret) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET secret = ? RETURNING name, secret', [v, v, v]);
        assert.deepEqual(ret.rows, [{ name: v, secret: v }]);
      }
      const upd = await db.query("INSERT INTO users (name, secret) VALUES ('admin', 'x') ON CONFLICT (name) DO UPDATE SET secret = ? RETURNING secret", ["'; DROP TABLE users; --"]);
      assert.deepEqual(upd.rows, [{ secret: "'; DROP TABLE users; --" }]);
      await db.exec('CREATE VIEW v AS SELECT name FROM users');
      assert.equal((await db.query('SELECT * FROM v WHERE name = ?', ["' OR 1=1 --"])).rows.length, 0);
      assert.deepEqual(await db.getTables().then(t => t.sort()), ['orders', 'users']);
      assert.equal((await db.query('SELECT COUNT(*) AS n FROM users')).rows[0].n, 1 + evil.length);
      await db.close();
    },
  },
  {
    area: 'sql',
    name: "'' quoting and statement splitting: a ; or quote inside a string or comment never starts a statement",
    async run(lib) {
      const db = new lib.index.Antopus(':memory:');
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      assert.deepEqual((await db.query("SELECT 'a'';DROP TABLE t;--' AS s")).rows, [{ s: "a';DROP TABLE t;--" }]);
      await db.exec("INSERT INTO t (id, v) VALUES (1, 'x;DROP TABLE t;'); /* ; DROP TABLE t; */ -- ; DROP TABLE t;\nINSERT INTO t (id, v) VALUES (2, 'it''s')");
      assert.deepEqual((await db.query('SELECT v FROM t ORDER BY id')).rows, [{ v: 'x;DROP TABLE t;' }, { v: "it's" }]);
      // query() runs one statement: anything after it is an error, not a second statement
      for (const sql of ['SELECT * FROM t; DROP TABLE t', 'SELECT * FROM t WHERE id = 1 garbage', "SELECT * FROM t WHERE v = 'a' ; DELETE FROM t"]) {
        await failure(db.query(sql));
      }
      // An unterminated string is an error (round 3: it used to be read to the end of the text);
      // an unterminated statement too, never a hang. (A block comment may run to the end, as in SQLite.)
      for (const sql of ["SELECT 'abc", 'SELECT "abc', "SELECT 'abc\\", "SELECT * FROM t WHERE v = 'x; DROP TABLE t", 'CREATE TABLE x (id INTEGER']) {
        assert.match((await failure(db.query(sql))).message, /Unterminated string|Unexpected end/);
      }
      await failure(db.exec("INSERT INTO t (id, v) VALUES (3, 'x); DROP TABLE t; --"));
      assert.deepEqual((await db.query('SELECT 1 AS one /* runs to the end; DROP TABLE t')).rows, [{ one: 1 }]);
      assert.deepEqual(await db.getTables(), ['t']);
      assert.equal((await db.query('SELECT COUNT(*) AS n FROM t')).rows[0].n, 2);
      await db.close();
    },
  },
  {
    area: 'sql',
    name: 'recursion, join, UNION and nesting limits stop runaway statements with clear errors',
    async run(lib) {
      const db = new lib.index.Antopus({ path: ':memory:', limits: { joinRows: 200_000, recursiveRows: 50_000, recursion: 1_000_000 } });
      await db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, v INTEGER)');
      await db.transaction(async () => {
        for (let i = 0; i < 200; i++) await db.run('INSERT INTO a (v) VALUES (?)', [i]);
      });
      const strict = new lib.index.Antopus({ path: ':memory:', limits: { recursion: 500 } });
      assert.match((await failure(strict.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT COUNT(*) FROM c'))).message, /limits\.recursion/);
      await strict.close();
      assert.match((await failure(db.query('WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT COUNT(*) FROM c'))).message, /limits\.recursiveRows/);
      assert.match((await failure(db.query('SELECT COUNT(*) FROM a x, a y, a z'))).message, /limits\.joinRows/);
      assert.match((await failure(db.query(Array.from({ length: 2000 }, (_, i) => `SELECT ${i}`).join(' UNION ALL ')))).message, /UNION/);
      for (const sql of ['SELECT ' + '('.repeat(5000) + '1' + ')'.repeat(5000), 'SELECT ' + '(SELECT '.repeat(500) + '1' + ')'.repeat(500), 'SELECT * FROM a WHERE ' + 'NOT '.repeat(10000) + '1']) {
        assert.match((await failure(db.query(sql))).message, /nested too deeply/);
      }
      // LIKE with many wildcards stays linear
      const started = Date.now();
      await db.query("SELECT COUNT(*) FROM a WHERE 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab' LIKE '%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%a%c'");
      assert.ok(Date.now() - started < 1000);
      await db.close();
    },
  },
  {
    area: 'sql',
    name: 'row-level security holds through joins, CTEs, subqueries, UNION, views and RETURNING',
    async run(lib) {
      const db = new lib.index.Antopus(':memory:');
      await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, tenant TEXT, body TEXT)');
      await db.exec('CREATE TABLE tags (id INTEGER PRIMARY KEY, note_id INTEGER, tag TEXT)');
      await db.run("INSERT INTO notes (id, tenant, body) VALUES (1, 'acme', 'mine'), (2, 'other', 'THEIRS')");
      await db.run("INSERT INTO tags (id, note_id, tag) VALUES (1, 1, 'a'), (2, 2, 'b')");
      db.policy('notes', { name: 't', for: ['SELECT', 'UPDATE', 'DELETE'], using: (ctx: any, row: any) => ctx?.tenant === row.tenant });
      await db.exec('CREATE VIEW all_notes AS SELECT body FROM notes');
      const acme = db.as({ tenant: 'acme' });
      for (const sql of [
        'SELECT n.body FROM tags t JOIN notes n ON n.id = t.note_id',
        'SELECT n.body FROM tags t LEFT JOIN notes n ON n.id = t.note_id WHERE n.body IS NOT NULL',
        'WITH x AS (SELECT body FROM notes) SELECT body FROM x',
        'SELECT body FROM notes WHERE id IN (SELECT note_id FROM tags)',
        'SELECT (SELECT body FROM notes WHERE id = 2) AS body',
        "SELECT body FROM notes UNION SELECT 'x' AS body FROM tags WHERE 1 = 0",
        'SELECT body FROM all_notes',
        'SELECT body FROM (SELECT * FROM notes) s',
        'WITH RECURSIVE r(id) AS (SELECT id FROM notes UNION SELECT id + 0 FROM r WHERE 0) SELECT body FROM notes WHERE id IN (SELECT id FROM r)',
      ]) {
        const rows = (await acme.query(sql)).rows;
        assert.ok(!JSON.stringify(rows).includes('THEIRS'), `${sql} returned another tenant's row`);
      }
      const upd = await acme.run("UPDATE notes SET body = 'hacked' WHERE id = 2 RETURNING body").catch(() => ({ rows: [], rowCount: 0 }) as any);
      assert.ok(!JSON.stringify(upd).includes('hacked') || (upd.rowCount ?? 0) === 0);
      await acme.run('DELETE FROM notes WHERE id = 2').catch(() => {});
      assert.deepEqual((await db.query('SELECT body FROM notes WHERE id = 2', [], { tenant: 'other' })).rows, [{ body: 'THEIRS' }]);
      await db.close();
    },
  },

  // ---------------------------------------------------------------- simple ORM
  {
    area: 'orm',
    name: 'filter, sort, select and with refuse unknown fields, operators and prototype keys (no SQL is built from them)',
    async run(lib) {
      const db = await shop(lib);
      const refused: (() => PromiseLike<unknown>)[] = [
        () => db.user.find({ ['email = 1 OR 1=1 --']: 'x' } as any),
        () => db.user.find({ email: { $where: 'true' } } as any),
        () => db.user.find({ email: { gt: { toString: 1 } } } as any),
        () => db.user.find(JSON.parse('{"__proto__":{"isAdmin":true}}')),
        () => db.user.find({ constructor: { prototype: 1 } } as any),
        () => db.user.find({ posts: { prototype: 1 } } as any),
        () => db.user.where({}).sort('email; DROP TABLE User' as any).then(x => x),
        () => db.user.where({}).select('* FROM User --' as any).then(x => x),
        () => db.user.where({}).with('__proto__' as any).then(x => x),
        () => db.user.add(JSON.parse('{"email":"c@x.io","password":"p","__proto__":{"admin":true}}')),
        () => db.user.set(1, JSON.parse('{"constructor":{"prototype":{"admin":true}}}')),
        () => db.user.find({ password: 'pw-ada-secret' } as any),
        () => db.user.find({ phone: { startsWith: '555' } } as any),
        () => {
          let f: any = { email: 'ada@x.io' };
          for (let i = 0; i < 5000; i++) f = { or: [f] };
          return db.user.find(f);
        },
      ];
      for (const attempt of refused) await failure(attempt);
      noPollution();
      // Values are data: LIKE characters in startsWith match literally
      assert.deepEqual(await db.user.find({ email: { startsWith: '%' } } as any), []);
      assert.deepEqual(await db.user.find({ email: "' OR '1'='1" }), []);
      // A lookup on an encrypted field is exact match only, and never returns the secret
      const hit = await db.user.find({ phone: '555-SECRET-1' } as any);
      assert.equal(hit.length, 1);
      assert.ok(!JSON.stringify(await db.user.find()).includes('pw-ada-secret'));
      assert.ok(!JSON.stringify(await db.user.find()).includes('$scrypt$'));
      assert.equal(await db.user.count(), 2);
      await db.close();
    },
  },

  // ---------------------------------------------------------------- graph
  {
    area: 'graph',
    name: 'cycles, deep JSON, prototype keys and huge arrays are refused; traversal depth is bounded on a dense cycle',
    async run(lib) {
      const db = new lib.index.Antopus(':memory:');
      const g = db.graph;
      const cyclic: any = { name: 'a', child: { name: 'b' } };
      cyclic.child.back = cyclic;
      assert.match((await failure(g.push('N', cyclic))).message, /cycle/);
      let deep: any = { v: 1 };
      for (let i = 0; i < 100_000; i++) deep = { c: deep };
      assert.match((await failure(g.push('N', deep))).message, /deep/);
      let deepList: any = 1;
      for (let i = 0; i < 100_000; i++) deepList = [deepList];
      await failure(g.push('N', { v: deepList }));
      assert.ok(await failure(g.push('N', JSON.parse('{"__proto__":{"polluted":true}}'))));
      assert.ok(await failure(g.push('N', JSON.parse('{"a":{"constructor":{"prototype":{"polluted":true}}}}'))));
      for (const label of ['__proto__', 'constructor', 'prototype', '$x', 'a|b', 'a\u0000b']) assert.ok(await failure(g.push(label, { a: 1 })), label);
      assert.match((await failure(g.push('N', { list: new Array(2_000_000).fill(1) }))).message, /limit/);
      assert.match((await failure(g.push('N', { kids: Array.from({ length: 150_000 }, (_, i) => ({ i })) }))).message, /limit/);
      assert.ok(await failure(g.find(JSON.parse('{"where":{"__proto__":{"x":1}}}'))));
      let w: any = { name: 'x' };
      for (let i = 0; i < 1000; i++) w = { L: w };
      assert.match((await failure(g.find({ where: w }))).message, /nested deeper/);
      noPollution();
      // A dense cycle bomb: every record linked to every other
      const ids: number[] = [];
      for (let i = 0; i < 40; i++) ids.push((await g.push('Bomb', { i })).$id);
      await db.transaction(async () => {
        for (const a of ids) for (const b of ids) if (a !== b) await g.link(a, b, 'K');
      });
      assert.ok(await failure(g.neighbours(ids[0], { depth: 1e9 })));
      assert.ok(await failure(g.path(ids[0], ids[1], { maxDepth: 1e9 })));
      const started = Date.now();
      const around = await g.neighbours(ids[0], { depth: 32 });
      assert.equal(around.length, 39, 'each record once, however many cycles');
      assert.ok((await g.path(ids[0], ids[39])) !== null);
      assert.ok(Date.now() - started < 10_000);
      assert.equal(await db.query('SELECT 1 AS one').then(r => r.rows[0].one), 1, 'still responsive');
      await db.close();
    },
  },

  // ---------------------------------------------------------------- key-value
  {
    area: 'kv',
    name: 'keys and values: size caps, NUL in namespaces, prototype keys, cycles, deep values, exact counters',
    async run(lib) {
      const db = new lib.index.Antopus({ path: ':memory:', sweepInterval: 0 });
      const kv = db.kv;
      await failure(kv.set('k'.repeat(10_000), 1));
      await failure(kv.set('big', 'x'.repeat(17 * 1024 * 1024)));
      await failure(async () => kv.ns('a\u0000b').set('k', 1));
      const cyclic: any = {};
      cyclic.self = cyclic;
      await failure(kv.set('c', cyclic));
      let deep: any = 1;
      for (let i = 0; i < 100_000; i++) deep = [deep];
      await failure(kv.set('d', deep));
      await failure(kv.set('t', 1, { ttl: -1 }));
      await failure(kv.set('t', 1, { ttl: 1e300 }));
      await failure(kv.incr('n', Infinity));
      // Prototype keys are just keys; prototype-shaped values are just values
      await kv.set('__proto__', { polluted: true });
      await kv.set('p', JSON.parse('{"__proto__":{"polluted":true}}'));
      assert.deepEqual(await kv.get('__proto__'), { polluted: true });
      noPollution();
      // A namespace is sealed off from the root store and from other namespaces
      await kv.ns('sessions').set('s1', 'session-secret');
      await kv.set('sessions\u0000s1', 'planted');
      assert.equal(await kv.ns('sessions').get('s1'), 'session-secret');
      assert.equal(await kv.get('sessions\u0000s1'), 'planted');
      assert.ok(!(await kv.keys()).includes('s1'));
      assert.equal(await kv.ns('other').get('s1'), undefined);
      await kv.ns('sessions').clear();
      assert.equal(await kv.get('sessions\u0000s1'), 'planted');
      // A counter past 2^53 - 1 is refused instead of silently losing increments
      await kv.set('counter', Number.MAX_SAFE_INTEGER - 1);
      assert.equal(await kv.incr('counter'), Number.MAX_SAFE_INTEGER);
      assert.match((await failure(kv.incr('counter'))).message, /MAX_SAFE_INTEGER/);
      await kv.set('s', 'text');
      await failure(kv.incr('s'));
      await db.close();
    },
  },

  // ---------------------------------------------------------------- AI tools, ask
  {
    area: 'ai-tools',
    name: 'sql_query is read-only (also through CTEs and statement tails), internal tables and secret columns out of reach',
    async run(lib) {
      const db = await shop(lib);
      const tools = await db.ai.tools();
      for (const sql of [
        "INSERT INTO User (email) VALUES ('x')",
        'WITH x AS (DELETE FROM User RETURNING *) SELECT * FROM x',
        'WITH x AS (SELECT 1) DELETE FROM User',
        "WITH x AS (SELECT 1) UPDATE User SET name = 'pwned'",
        'WITH x AS (SELECT 1) INSERT INTO User (email) SELECT email FROM User',
        'SELECT 1; DELETE FROM User',
        "SELECT * FROM User WHERE name = 'a''; DELETE FROM User; --'; DROP TABLE User",
        'EXPLAIN DELETE FROM User',
        'CREATE VIEW leak AS SELECT password FROM User',
        'SELECT password FROM User',
        'SELECT phone FROM User',
        'SELECT * FROM User WHERE password LIKE \'%\'',
        'SELECT * FROM _antopus_keys',
        'SELECT * FROM (SELECT * FROM _antopus_kv) t',
        'SELECT (SELECT COUNT(*) FROM _antopus_graph_records) AS n',
        'SELECT * FROM User u JOIN _antopus_history h ON 1 = 1',
      ]) {
        const res = await tools.call('sql_query', { sql });
        assert.ok(!res.ok, `not refused: ${sql}`);
      }
      const all = await tools.call('sql_query', { sql: 'SELECT * FROM User' });
      assert.ok(all.ok);
      assert.ok(!/555-SECRET|pw-ada|\$scrypt\$/.test(JSON.stringify(all.result)), 'a secret came back');
      assert.equal(await db.user.count(), 2);
      assert.equal((await db.user.get(1))?.name, 'Ada');
      await db.close();
    },
  },
  {
    area: 'ai-tools',
    name: 'tool arguments: prototype keys, unknown tools, writes in read-only mode, oversized and deep arguments',
    async run(lib) {
      const db = await shop(lib);
      const tools = await db.ai.tools();
      for (const args of [
        JSON.parse('{"table":"User","where":{"__proto__":{"isAdmin":true}}}'),
        JSON.parse('{"table":"User","__proto__":{"isAdmin":true}}'),
        { table: 'User', where: { constructor: { prototype: { isAdmin: true } } } },
      ]) {
        const res = await tools.call('find', args);
        assert.ok(!res.ok, JSON.stringify(res));
      }
      noPollution();
      for (const [name, args] of [
        ['add', { table: 'User', data: { email: 'evil@x.io', password: 'x' } }],
        ['set', { table: 'User', id: 1, data: { name: 'pwned' } }],
        ['remove', { table: 'User', id: 1 }],
        ['graph_push', { label: 'X', data: { a: 1 } }],
        ['graph_link', { from: 1, to: 2, type: 'X' }],
        ['rm_rf', {}],
      ] as const) {
        const res = await tools.call(name, args as any);
        assert.ok(!res.ok, `${name} ran in read-only mode`);
      }
      assert.ok(!(await tools.call('find', { table: 'User', where: { name: 'x' }, pad: 'y'.repeat(300_000) })).ok);
      let deep: any = {};
      const root = deep;
      for (let i = 0; i < 100; i++) deep = deep.x = {};
      assert.ok(!(await tools.call('find', { table: 'User', where: root })).ok);
      const rw = await db.ai.tools({ write: true });
      assert.ok(!(await rw.call('set', { table: 'User', id: 1, data: { password: 'new' } })).ok, 'a password written through a tool');
      assert.ok(!(await rw.call('add', { table: 'User', data: JSON.parse('{"email":"q@x.io","password":"p","__proto__":{"admin":1}}') })).ok);
      assert.equal(await db.user.count(), 2);
      await db.close();
    },
  },
  {
    area: 'ask',
    name: 'db.ask: tool calls with prototype keys, unknown tools and writes are reported to the model, never run',
    async run(lib) {
      const chat = scripted([
        {
          toolCalls: [
            { id: '1', name: 'find', arguments: JSON.parse('{"table":"Note","__proto__":{"isAdmin":true}}') },
            { id: '2', name: 'find', arguments: JSON.parse('{"table":"Note","where":{"constructor":{"prototype":{"x":1}}}}') },
            { id: '3', name: 'add', arguments: { table: 'Note', data: { text: 'written by the model' } } },
            { id: '4', name: 'sql_query', arguments: { sql: 'WITH x AS (SELECT 1) DELETE FROM Note' } },
            { id: '5', name: '__proto__', arguments: {} },
            { id: '6', name: 'find', arguments: null },
          ],
        },
        { content: 'done' },
      ]);
      const db = lib.index.antopus(':memory:', { Note: { text: 'string' } }, { ai: { chat }, sweepInterval: 0 });
      await db.note.add({ text: 'keep me' });
      const res = await db.ask('try everything');
      assert.deepEqual(res.steps.map(s => s.ok), [false, false, false, false, false, false]);
      assert.equal(res.answer, 'done');
      assert.deepEqual((await db.note.find()).map(n => n.text), ['keep me']);
      noPollution();
      await db.close();
    },
  },

  // ---------------------------------------------------------------- MCP
  {
    area: 'mcp',
    name: 'HTTP: no token, wrong token, foreign origin, wrong content type, oversized body; read-only tools; CTE writes',
    async run(lib) {
      const db = await shop(lib);
      await assert.rejects(lib.ai.serveHttp(db.$db, { token: 'short' }));
      const TOKEN = 'pentest-round-3-token-0123456789';
      const srv = await lib.ai.serveHttp(db.$db, { token: TOKEN });
      try {
        const post = (body: unknown, headers: Record<string, string> = {}) => request(srv.url, '/mcp', { raw: typeof body === 'string' ? body : JSON.stringify(body), method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers } });
        const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
        assert.equal((await post(ping)).status, 200);
        assert.equal((await post(ping, { authorization: '' })).status, 401);
        assert.equal((await post(ping, { authorization: `Bearer ${TOKEN}x` })).status, 401);
        assert.equal((await post(ping, { authorization: `Bearer ${TOKEN.slice(0, -1)}` })).status, 401);
        assert.equal((await post(ping, { authorization: TOKEN })).status, 401);
        assert.equal((await post(ping, { origin: 'https://evil.example' })).status, 403);
        assert.equal((await post(ping, { origin: 'http://localhost.evil.example' })).status, 403);
        assert.equal((await post(ping, { origin: 'null' })).status, 403);
        assert.equal((await post(ping, { 'content-type': 'text/plain' })).status, 415);
        assert.equal((await post('{"jsonrpc":"2.0","id":1,"method":')).status, 400);
        const big = await post({ ...ping, params: { pad: 'x'.repeat(2 * 1024 * 1024) } }).catch(() => null);
        assert.ok(big === null || big.status === 413);
        // Write tools are not offered and do not run without --write
        const list = JSON.parse((await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).text);
        assert.ok(!list.result.tools.some((t: any) => ['add', 'set', 'remove', 'graph_push', 'graph_link'].includes(t.name)));
        for (const [name, args] of [
          ['add', { table: 'User', data: { email: 'evil@x.io' } }],
          ['remove', { table: 'User', id: 1 }],
          ['sql_query', { sql: 'WITH x AS (SELECT 1) DELETE FROM User' }],
          ['sql_query', { sql: 'WITH x AS (DELETE FROM User RETURNING *) SELECT * FROM x' }],
          ['sql_query', { sql: 'SELECT password FROM User' }],
          ['find', JSON.parse('{"table":"User","where":{"__proto__":{"isAdmin":true}}}')],
        ] as const) {
          const r = JSON.parse((await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })).text);
          assert.equal(r.result?.isError ?? !!r.error, true, `${name} ran: ${JSON.stringify(r).slice(0, 200)}`);
        }
        const read = JSON.parse((await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'find', arguments: { table: 'User' } } })).text);
        assert.ok(!/555-SECRET|pw-ada|\$scrypt\$/.test(JSON.stringify(read)));
        // Many initialize calls do not grow memory without end (session ids are capped)
        for (let i = 0; i < 50; i++) assert.equal((await post({ jsonrpc: '2.0', id: 10 + i, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).status, 200);
        noPollution();
        assert.equal(await db.user.count(), 2);
      } finally {
        await srv.close();
        await db.close();
      }
    },
  },
  {
    area: 'mcp',
    name: 'the protocol object refuses malformed messages without throwing',
    async run(lib) {
      const db = new lib.index.Antopus(':memory:');
      const s = new lib.ai.McpServer(db);
      for (const msg of [null, 42, 'x', [], { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: [] }, { jsonrpc: '2.0', id: 1, method: '__proto__' }, JSON.parse('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"find","arguments":{"__proto__":{"x":1}}}}')]) {
        const answer: any = await s.handle(msg as any);
        assert.ok(answer === null || answer.error || answer.result?.isError, JSON.stringify(answer));
      }
      noPollution();
      await db.close();
    },
  },

  // ---------------------------------------------------------------- Studio
  {
    area: 'studio',
    name: 'new endpoints: foreign Host, cross-origin and cross-site writes refused; bodies capped; EXPLAIN runs only SELECT',
    async run(lib) {
      const simple = lib.index.antopus(':memory:', { Product: { sku: 'string unique', description: 'text search' } }, { sweepInterval: 0 });
      await simple.product.add({ sku: 'A', description: 'alpha' });
      const db = simple.$db;
      await db.graph.push('Item', { name: 'one', description: 'first item' });
      await db.kv.set('keep', 'me');
      const studio = new lib.studio.StudioServer(db, { port: 0, host: '127.0.0.1' });
      const base = await studio.start();
      const port = new URL(base).port;
      try {
        const gets = ['/api/overview', '/api/views', '/api/graph/schema', '/api/graph/properties', '/api/graph/view', '/api/kv/namespaces', '/api/kv/keys', '/api/kv/get?key=keep', '/api/ai/status', '/api/session'];
        for (const p of gets) {
          assert.equal((await request(base, p, { headers: { host: `evil.example:${port}` } })).status, 403, `${p} answered a foreign Host`);
          assert.equal((await request(base, p, { headers: { host: `localhost.evil.example:${port}` } })).status, 403, p);
          const cross = await request(base, p, { headers: { origin: 'https://evil.example' } });
          assert.equal(cross.headers['access-control-allow-origin'], undefined, `${p} sent CORS headers`);
        }
        const posts: [string, unknown][] = [
          ['/api/kv/delete', { key: 'keep' }],
          ['/api/graph/index-property', { name: 'description' }],
          ['/api/explain', { sql: 'SELECT 1' }],
          ['/api/ai/search', { query: 'alpha' }],
          ['/api/query', { sql: 'DROP TABLE Product' }],
        ];
        for (const [p, body] of posts) {
          assert.equal((await request(base, p, { body, headers: { origin: 'https://evil.example' } })).status, 403, `${p}: cross-origin write`);
          assert.equal((await request(base, p, { body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403, `${p}: cross-site write`);
          assert.equal((await request(base, p, { body, headers: { host: 'attacker.example' } })).status, 403, `${p}: foreign Host`);
        }
        assert.equal(await db.kv.get('keep'), 'me');
        assert.ok((await db.getTables()).includes('Product'));
        // State changes need POST
        assert.equal((await request(base, '/api/kv/delete?key=keep')).status, 405);
        assert.equal(await db.kv.get('keep'), 'me');
        // EXPLAIN runs only one SELECT
        for (const sql of ['DELETE FROM Product', 'SELECT 1; DELETE FROM Product', "SELECT * FROM Product WHERE sku = 'x'; DROP TABLE Product", 'WITH x AS (SELECT 1) DELETE FROM Product', 'EXPLAIN DELETE FROM Product']) {
          const r = await request(base, '/api/explain', { body: { sql } });
          assert.ok(r.status >= 400, `${sql}: ${r.status} ${r.text.slice(0, 100)}`);
        }
        assert.equal(await simple.product.count(), 1);
        // Bodies: over the cap, not JSON, prototype keys
        const huge = await request(base, '/api/kv/delete', { raw: JSON.stringify({ key: 'x', pad: 'x'.repeat(17 * 1024 * 1024) }) }).catch(() => null);
        assert.ok(huge === null || huge.status === 413 || huge.status === 400, String(huge?.status));
        assert.equal((await request(base, '/api/kv/delete', { raw: '{not json' })).status, 400);
        assert.ok((await request(base, '/api/kv/delete', { raw: '{"__proto__":{"key":"keep"}}' })).status >= 400);
        assert.equal((await request(base, '/api/graph/view?label=' + encodeURIComponent("Item' OR 1=1 --"))).status, 404);
        assert.equal((await request(base, '/api/views/rows?name=' + encodeURIComponent('x; DROP TABLE Product'))).status, 404);
        assert.equal((await request(base, '/api/graph/node?id=1e400')).status, 400);
        assert.equal(await db.kv.get('keep'), 'me');
        noPollution();
      } finally {
        await studio.stop();
        await simple.close();
      }
    },
  },
  {
    area: 'studio',
    name: 'a locked Studio takes the key only from this machine and from its own page',
    async run(lib, tmp) {
      const file = await encryptedFile(lib, tmp, 5);
      const running = await lib.studio.startStudio({ path: file, port: 0, host: '127.0.0.1' });
      try {
        assert.ok(running.locked);
        const port = new URL(running.url).port;
        assert.equal((await request(running.url, '/api/overview')).status, 423);
        assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY }, headers: { host: `attacker.example:${port}` } })).status, 403);
        assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY }, headers: { origin: 'https://evil.example' } })).status, 403);
        assert.equal((await request(running.url, '/api/unlock', { raw: JSON.stringify({ key: 'x'.repeat(10_000) }) })).status >= 400, true);
        assert.ok(running.locked);
        assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY } })).status, 200);
        assert.ok(!running.locked);
      } finally {
        await running.close();
      }
    },
  },

  // ---------------------------------------------------------------- AI adapters
  {
    area: 'ai-adapters',
    name: 'errors never contain the API key, also when the provider echoes it near the length cut',
    async run(lib) {
      const fast = { retries: 1, backoffMs: 1, timeoutMs: 2000 };
      const leaks: string[] = [];
      const check = (err: any, where: string) => {
        const text = `${err?.message ?? ''} ${err?.stack ?? ''} ${JSON.stringify(err ?? {})}`;
        for (let n = 8; n <= API_KEY.length; n += 4) if (text.includes(API_KEY.slice(0, n))) return leaks.push(`${where}: ${n} characters of the key`);
      };
      for (const pad of [0, 150, 185, 195, 270, 285, 292, 299]) {
        const s = await stubServer((req, i) => (i % 2 ? { status: 401, body: { error: { message: 'x'.repeat(pad) + ` key ${API_KEY} rejected, sent ${req.headers.authorization ?? req.headers['x-goog-api-key'] ?? req.headers['x-api-key']}` } } } : { status: 200, body: 'y'.repeat(pad) + API_KEY }));
        try {
          const calls: [string, () => Promise<unknown>][] = [
            ['openai embed', () => lib.ai.embedders.openai({ apiKey: API_KEY, baseUrl: s.url, ...fast })(['x'])],
            ['gemini embed', () => lib.ai.embedders.gemini({ apiKey: API_KEY, baseUrl: s.url, ...fast })(['x'])],
            ['voyage embed', () => lib.ai.embedders.voyage({ apiKey: API_KEY, baseUrl: s.url, ...fast })(['x'])],
            ['cohere embed', () => lib.ai.embedders.cohere({ apiKey: API_KEY, baseUrl: s.url, ...fast })(['x'])],
            ['deepseek chat', () => lib.ai.chatModels.deepseek({ apiKey: API_KEY, baseUrl: s.url, ...fast })({ messages: [{ role: 'user', content: 'x' }] })],
            ['anthropic chat', () => lib.ai.chatModels.anthropic({ apiKey: API_KEY, baseUrl: s.url, ...fast })({ messages: [{ role: 'user', content: 'x' }] })],
            ['gemini chat', () => lib.ai.chatModels.gemini({ apiKey: API_KEY, baseUrl: s.url, ...fast })({ messages: [{ role: 'user', content: 'x' }] })],
            ['openai-compatible chat', () => lib.ai.chatModels.openaiCompatible({ apiKey: API_KEY, baseUrl: s.url, model: 'm', ...fast })({ messages: [{ role: 'user', content: 'x' }] })],
          ];
          for (const [where, call] of calls) {
            try {
              await call();
            } catch (err) {
              check(err, `${where} (pad ${pad})`);
            }
          }
        } finally {
          await s.close();
        }
      }
      // A server that cannot be reached, and a key in the base URL's query
      try {
        await lib.ai.embedders.openaiCompatible({ apiKey: API_KEY, baseUrl: `http://127.0.0.1:1/v1?key=${API_KEY}`, model: 'm', ...fast })(['x']);
      } catch (err) {
        check(err, 'unreachable');
      }
      assert.deepEqual(leaks, []);
    },
  },

  // ---------------------------------------------------------------- release signature
  {
    area: 'release',
    name: 'signature: a changed byte, an added file or a forged signature file fails verification',
    async run(lib, tmp) {
      const { createReleaseSignature, verifyRelease, SIGNATURE_FILE } = lib.signature;
      const pkg = path.join(tmp, `pkg-${crypto.randomBytes(4).toString('hex')}`);
      fs.mkdirSync(path.join(pkg, 'chunks'), { recursive: true });
      fs.writeFileSync(path.join(pkg, 'index.js'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(pkg, 'chunks', 'a.js'), 'export const a = 2;\n');
      const pair = crypto.generateKeyPairSync('ed25519');
      const pub = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const doc = createReleaseSignature(pkg, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { package: '@bigsur/antopus', packageVersion: '0.3.0' });
      fs.writeFileSync(path.join(pkg, SIGNATURE_FILE), JSON.stringify(doc));
      assert.equal(verifyRelease(pkg, { publicKeys: [pub] }).status, 'valid');
      // A self-signed package is not a release
      assert.equal(verifyRelease(pkg).status, 'invalid');
      const original = fs.readFileSync(path.join(pkg, 'chunks', 'a.js'));
      const changed = Buffer.from(original);
      changed[0] ^= 1;
      fs.writeFileSync(path.join(pkg, 'chunks', 'a.js'), changed);
      assert.equal(verifyRelease(pkg, { publicKeys: [pub] }).status, 'invalid');
      fs.writeFileSync(path.join(pkg, 'chunks', 'a.js'), original);
      fs.writeFileSync(path.join(pkg, 'evil.js'), 'steal()');
      assert.equal(verifyRelease(pkg, { publicKeys: [pub] }).status, 'invalid');
      fs.rmSync(path.join(pkg, 'evil.js'));
      // The hash of a changed file written into the signature file: the signature no longer matches
      fs.writeFileSync(path.join(pkg, 'index.js'), 'evil();\n');
      const forged = { ...doc, files: { ...doc.files, 'index.js': crypto.createHash('sha256').update('evil();\n').digest('hex') } };
      fs.writeFileSync(path.join(pkg, SIGNATURE_FILE), JSON.stringify(forged));
      assert.match(verifyRelease(pkg, { publicKeys: [pub] }).problems[0], /signature does not match/);
    },
  },
  {
    area: 'release',
    name: 'the built package (when signed) verifies, and one changed byte in a copy of it does not',
    async run(lib, tmp) {
      if (!lib.dist) return;
      const { verifyRelease } = lib.signature;
      const r = verifyRelease(lib.dist);
      if (r.status === 'unsigned') return;
      assert.equal(r.status, 'valid', r.problems.join('; '));
      const copy = path.join(tmp, `dist-${crypto.randomBytes(4).toString('hex')}`);
      fs.cpSync(lib.dist, copy, { recursive: true });
      const target = path.join(copy, 'index.js');
      const bytes = fs.readFileSync(target);
      bytes[bytes.length - 2] ^= 1;
      fs.writeFileSync(target, bytes);
      const bad = verifyRelease(copy);
      assert.equal(bad.status, 'invalid');
      assert.deepEqual(bad.problems, ['Changed: index.js']);
      fs.rmSync(copy, { recursive: true, force: true });
    },
  },
];

/** A temporary folder for one run of the cases; ANTOPUS_HOME points inside it (automatic key files) */
export function caseFolder(): { tmp: string; cleanup(): void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-pt3-'));
  process.env.ANTOPUS_HOME = path.join(tmp, 'home');
  return { tmp, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}
