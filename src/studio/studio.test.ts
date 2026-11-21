// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The Studio's 0.3.0 endpoints, each on a real server on a random port: overview, views,
 * EXPLAIN, graph (view, node, schema, properties, index-property), semantic search, key-value,
 * the locked page of an encrypted database, and the request guard (Host, Origin,
 * Sec-Fetch-Site, body caps, identifier injection, hidden graph records).
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { Antopus, antopus } from '../index.js';
import { StudioServer } from './server.js';
import { startStudio } from './index.js';

interface Reply {
  status: number;
  body: any;
  text: string;
  headers: http.IncomingHttpHeaders;
}

/** A raw request (fetch cannot set Host, and sends its own Origin rules) */
function request(base: string, pathName: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; raw?: string | Buffer } = {}): Promise<Reply> {
  const url = new URL(pathName, base);
  return new Promise((resolve, reject) => {
    const data = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const req = http.request(
      { host: url.hostname, port: url.port, path: url.pathname + url.search, method: opts.method ?? (data === undefined ? 'GET' : 'POST'), headers: { ...(data !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}), ...opts.headers } },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () => {
          let body: any = null;
          try {
            body = JSON.parse(text);
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const SCHEMA = {
  Product: { sku: 'string unique', name: 'string', description: 'text search embed', price: 'float' },
} as const;

describe('Studio 0.3.0 endpoints', () => {
  let db: Antopus;
  let studio: StudioServer;
  let base: string;
  let ids: Record<string, number>;
  const get = (p: string, headers?: Record<string, string>) => request(base, p, { headers });
  const post = (p: string, body: unknown, headers?: Record<string, string>) => request(base, p, { body, headers });

  before(async () => {
    const simple = antopus(':memory:', SCHEMA, { sweepInterval: 0 });
    await simple.product.addMany([
      { sku: 'AC-H100', name: 'Acoustica H100 Headphones', description: 'Over-ear wireless headphones with noise cancelling', price: 189 },
      { sku: 'KT-GRIND', name: 'Kettlo Burr Grinder', description: 'Conical burr coffee grinder for espresso and pour-over', price: 139 },
      { sku: 'KT-BREW', name: 'Kettlo Brew Kettle', description: 'Electric kettle with temperature control for tea and coffee', price: 64 },
    ]);
    db = simple.$db;
    await db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, total REAL)');
    await db.exec('CREATE INDEX idx_orders_customer ON orders (customer)');
    for (const [c, t] of [['Priya', 120], ['Rahul', 80], ['Priya', 45]] as const) await db.run('INSERT INTO orders (customer, total) VALUES (?, ?)', [c, t]);
    await db.exec('CREATE VIEW big_orders AS SELECT customer, total FROM orders WHERE total > 50');
    const audio = await db.graph.push('Category', { name: 'Audio' });
    const kitchen = await db.graph.push('Category', { name: 'Kitchen' });
    const h100 = await db.graph.push('Product', { name: 'Acoustica H100', description: 'wireless headphones with noise cancelling' });
    const grinder = await db.graph.push('Product', { name: 'Kettlo Grinder', description: 'burr coffee grinder for espresso' });
    await db.graph.link(h100.$id, audio.$id, 'IN_CATEGORY');
    await db.graph.link(grinder.$id, kitchen.$id, 'IN_CATEGORY');
    // A record only admins may see, linked to a visible one, with an indexed text
    const secret = await db.graph.push('Secret', { name: 'Supplier margins', description: 'coffee grinder purchase price and margin', margin: 0.42 });
    await db.graph.link(grinder.$id, secret.$id, 'COSTS');
    db.graph.policy('Secret', { for: ['SELECT'], using: (ctx: any) => ctx?.admin === true });
    await db.graph.indexProperty('description');
    ids = { audio: audio.$id, kitchen: kitchen.$id, h100: h100.$id, grinder: grinder.$id, secret: secret.$id };
    await db.kv.set('settings:currency', 'INR');
    await db.kv.set('cart:priya', { items: [{ sku: 'AC-H100', qty: 1 }] }, { ttl: 3_600_000 });
    await db.kv.set('thumb:1', new Uint8Array([1, 2, 3, 255]));
    await db.kv.incr('counter:visits', 5);
    await db.kv.ns('sessions').set('s1', { user: 'priya' });
    studio = new StudioServer(db, { port: 0, host: '127.0.0.1' });
    base = await studio.start();
  });

  after(async () => {
    await studio.stop();
    await db.close();
  });

  test('overview: counts of tables, views, graph, key-value and the database details', async () => {
    const r = await get('/api/overview');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.tables.map((t: any) => [t.name, t.rows]).sort(), [['Product', 3], ['orders', 3]]);
    assert.ok(r.body.systemTables > 0, 'system tables are counted, not listed');
    assert.ok(!r.body.tables.some((t: any) => t.name.startsWith('_')), 'no internal table is listed');
    assert.equal(r.body.views, 1);
    assert.equal(r.body.graph.records, 4, 'the Secret record is not counted for a caller without context');
    assert.ok(!r.body.graph.labels.some((l: any) => l.label === 'Secret'));
    assert.equal(r.body.kvKeys, 5);
    assert.equal(r.body.vectorIndexes, 2);
    assert.equal(r.body.about.signature, 'Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved');
    assert.equal(r.body.about.formatVersion, 2);
  });

  test('internal _antopus_ tables are not listed and not browsable as tables', async () => {
    const tables = (await get('/api/tables')).body.map((t: any) => t.name);
    assert.deepEqual(tables.sort(), ['Product', 'orders']);
    for (const t of ['_antopus_kv', '_antopus_graph_records', '_antopus_vectors']) {
      const r = await get(`/api/rows?table=${t}`);
      assert.ok(r.status >= 400, t);
      assert.match(r.body.error, /does not exist/);
    }
    // ...and a graph table read with SQL shows nothing once a graph policy exists
    const q = await post('/api/query', { sql: 'SELECT * FROM _antopus_graph_records' });
    assert.equal(q.status, 200);
    assert.ok(!JSON.stringify(q.body.rows).includes('Supplier margins'));
  });

  test('views: listed with their SQL, rows read by exact name only', async () => {
    const v = await get('/api/views');
    assert.deepEqual(v.body.views.map((x: any) => x.name), ['big_orders']);
    assert.match(v.body.views[0].sql, /SELECT customer, total FROM orders/);
    const rows = await get('/api/views/rows?name=big_orders&limit=10');
    assert.equal(rows.status, 200);
    assert.deepEqual(rows.body.rows.map((r: any) => r.total).sort(), [120, 80]);
    for (const evil of ['big_orders; DROP TABLE orders', 'big_orders--', 'orders', '__proto__', '']) {
      const r = await get('/api/views/rows?name=' + encodeURIComponent(evil));
      assert.ok(r.status === 404 || r.status === 400, `${evil}: ${r.status}`);
    }
    assert.equal((await get('/api/views/rows?name=big_orders&limit=0')).status, 400);
    assert.equal((await get('/api/views/rows?name=big_orders&limit=99999')).status, 400);
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM orders')).rows[0].n, 3, 'orders untouched');
  });

  test('EXPLAIN: the plan of one SELECT, nothing else is run', async () => {
    const r = await post('/api/explain', { sql: "SELECT * FROM orders WHERE customer = 'Priya';" });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body.plan.some((p: any) => p.index === 'idx_orders_customer'), JSON.stringify(r.body.plan));
    const again = await post('/api/explain', { sql: 'EXPLAIN SELECT * FROM orders' });
    assert.equal(again.status, 200);
    for (const sql of ['DELETE FROM orders', 'DROP TABLE orders', 'SELECT 1; DROP TABLE orders', 'SELECT * FROM orders; DELETE FROM orders', "INSERT INTO orders (customer) VALUES ('x')", 'EXPLAIN DELETE FROM orders']) {
      const bad = await post('/api/explain', { sql });
      assert.equal(bad.status, 400, `${sql}: ${bad.text}`);
    }
    assert.equal((await post('/api/explain', {})).status, 400);
    assert.equal((await post('/api/explain', { sql: 42 })).status, 400);
    assert.equal((await get('/api/explain')).status, 405);
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM orders')).rows[0].n, 3);
    assert.ok(await db.getTableSchema('orders'));
  });

  test('graph schema, properties and view through db.graph: the hidden label never appears', async () => {
    const schema = await get('/api/graph/schema');
    assert.deepEqual(schema.body.labels.map((l: any) => l.label), ['Category', 'Product']);
    assert.ok(!schema.body.relations.some((r: any) => r.type === 'COSTS'));
    const props = await get('/api/graph/properties');
    assert.ok(!props.body.properties.some((p: any) => p.label === 'Secret' || p.name === 'margin'));
    const productProps = await get('/api/graph/properties?label=Product');
    assert.deepEqual(productProps.body.properties.map((p: any) => p.name), ['description', 'name']);
    assert.deepEqual(productProps.body.indexed, [{ label: null, name: 'description' }]);
    assert.equal((await get('/api/graph/properties?label=Secret')).status, 404, 'a hidden label is unknown');
    const view = await get('/api/graph/view?limit=50');
    assert.equal(view.status, 200);
    assert.equal(view.body.nodes.length, 4);
    assert.ok(!view.text.includes('Supplier margins') && !view.text.includes('0.42'));
    assert.equal(view.body.edges.length, 2);
    const byLabel = await get('/api/graph/view?label=Category');
    assert.ok(byLabel.body.nodes.some((n: any) => n.$label === 'Product'), 'neighbours of the label are drawn too');
  });

  test('graph node: neighbours without hidden records; the hidden record itself is not found', async () => {
    const r = await get(`/api/graph/node?id=${ids.grinder}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.record.name, 'Kettlo Grinder');
    assert.deepEqual(r.body.neighbours.map((n: any) => n.record.$label), ['Category']);
    assert.ok(!r.text.includes('Supplier'));
    assert.equal((await get(`/api/graph/node?id=${ids.secret}`)).status, 404);
    // With a context the policy lets in, the record is there
    const admin = await get(`/api/graph/node?id=${ids.secret}&context=${encodeURIComponent('{"admin":true}')}`);
    assert.equal(admin.status, 200);
    assert.equal(admin.body.record.name, 'Supplier margins');
    // A prototype key in the context grants nothing
    const poisoned = await get(`/api/graph/node?id=${ids.secret}&context=${encodeURIComponent('{"__proto__":{"admin":true}}')}`);
    assert.equal(poisoned.status, 404);
    const poisoned2 = await get(`/api/graph/view?context=${encodeURIComponent('{"constructor":{"prototype":{"admin":true}}}')}`);
    assert.ok(!poisoned2.text.includes('Supplier'));
    assert.equal(({} as any).admin, undefined);
    for (const bad of ['abc', '1.5', '-1', '0', '1e400', "1 OR 1=1"]) assert.equal((await get('/api/graph/node?id=' + encodeURIComponent(bad))).status, 400, bad);
    assert.equal((await get('/api/graph/node?id=999999')).status, 404);
    assert.equal((await get('/api/graph/view?context=' + encodeURIComponent('{not json'))).status, 400);
    assert.equal((await get('/api/graph/view?context=' + encodeURIComponent(JSON.stringify({ a: 'x'.repeat(5000) })))).status, 400);
  });

  test('labels with injection or odd characters are refused', async () => {
    for (const label of ["Product' OR '1'='1", 'Product; DROP TABLE orders', '../../etc', '__proto__', 'x'.repeat(300)]) {
      const r = await get('/api/graph/view?label=' + encodeURIComponent(label));
      assert.ok(r.status === 404 || r.status === 400, `${label}: ${r.status} ${r.text}`);
      const p = await get('/api/graph/properties?label=' + encodeURIComponent(label));
      assert.ok(p.status === 404 || p.status === 400, label);
    }
  });

  test('semantic search on a graph index and on a model field (offline basic() embedder), hidden records excluded', async () => {
    const status = await get('/api/ai/status');
    assert.equal(status.status, 200);
    const names = status.body.indexes.map((i: any) => i.name).sort();
    assert.deepEqual(names, ['graph:*.description', 'orm:Product.description']);
    assert.match(status.body.embedder.model, /^basic/);
    const g = await post('/api/ai/search', { index: 'graph:*.description', query: 'coffee grinder', mode: 'semantic', limit: 5 });
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.kind, 'graph');
    assert.equal(g.body.hits[0].name, 'Kettlo Grinder');
    assert.ok(!g.body.hits.some((h: any) => h.$label === 'Secret'), 'the hidden record is not a hit');
    const asAdmin = await post('/api/ai/search', { index: 'graph:*.description', query: 'coffee grinder margin', mode: 'semantic', limit: 5, context: { admin: true } });
    assert.ok(asAdmin.body.hits.some((h: any) => h.$label === 'Secret'), 'with the right context it is');
    const t = await post('/api/ai/search', { index: 'orm:Product.description', query: 'coffee', mode: 'semantic', limit: 2 });
    assert.equal(t.status, 200, t.text);
    assert.equal(t.body.kind, 'table');
    assert.equal(t.body.hits.length, 2);
    assert.ok(t.body.hits.every((h: any) => typeof h._score === 'number'));
    assert.ok(t.body.hits.every((h: any) => /coffee/.test(h.description)));
    const hybrid = await post('/api/ai/search', { index: 'graph:*.description', query: 'headphones', limit: 3 });
    assert.equal(hybrid.body.hits[0].name, 'Acoustica H100');
    // Refusals
    assert.equal((await post('/api/ai/search', { index: 'orm:Nope.x', query: 'a' })).status, 404);
    assert.equal((await post('/api/ai/search', { index: "orm:Product.description' OR 1=1", query: 'a' })).status, 404);
    assert.equal((await post('/api/ai/search', { index: 'orm:Product.description', query: '' })).status, 400);
    assert.equal((await post('/api/ai/search', { index: 'orm:Product.description', query: '   ' })).status, 400);
    assert.equal((await post('/api/ai/search', { index: 'orm:Product.description', query: 'x'.repeat(3000) })).status, 400);
    assert.equal((await post('/api/ai/search', { index: 'orm:Product.description', query: 'a', mode: 'magic' })).status, 400);
    assert.equal((await post('/api/ai/search', { index: 'orm:Product.description', query: 'a', limit: 1000 })).status, 400);
    assert.equal((await get('/api/ai/search')).status, 405);
  });

  test('index-property: only a text property the graph has', async () => {
    const ok = await post('/api/graph/index-property', { name: 'name', label: 'Category' });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.created, true);
    assert.equal((await post('/api/graph/index-property', { name: 'name', label: 'Category' })).body.created, false);
    assert.equal((await post('/api/graph/index-property', { name: 'nope', label: 'Category' })).status, 404);
    assert.equal((await post('/api/graph/index-property', { name: 'margin', label: 'Secret' })).status, 404, 'not for a hidden label');
    assert.equal((await post('/api/graph/index-property', { name: 'name; DROP TABLE orders' })).status, 404);
    assert.equal((await post('/api/graph/index-property', { name: 42 })).status, 400);
  });

  test('key-value: namespaces, keys by prefix, values (JSON and bytes), delete', async () => {
    const ns = await get('/api/kv/namespaces');
    assert.deepEqual(ns.body.namespaces.map((n: any) => n.name), ['', 'sessions']);
    const all = await get('/api/kv/keys');
    assert.deepEqual(all.body.keys.map((k: any) => k.key), ['cart:priya', 'counter:visits', 'settings:currency', 'thumb:1']);
    const cart = all.body.keys.find((k: any) => k.key === 'cart:priya');
    assert.equal(cart.type, 'object');
    assert.ok(cart.expiresAt > Date.now());
    assert.equal(all.body.keys.find((k: any) => k.key === 'thumb:1').type, 'bytes');
    const prefixed = await get('/api/kv/keys?prefix=' + encodeURIComponent('settings:'));
    assert.deepEqual(prefixed.body.keys.map((k: any) => k.key), ['settings:currency']);
    const limited = await get('/api/kv/keys?limit=2');
    assert.equal(limited.body.keys.length, 2);
    assert.equal(limited.body.more, true);
    const sessions = await get('/api/kv/keys?ns=sessions');
    assert.deepEqual(sessions.body.keys.map((k: any) => k.key), ['s1']);
    const value = await get('/api/kv/get?key=' + encodeURIComponent('cart:priya'));
    assert.deepEqual(value.body.value, { items: [{ sku: 'AC-H100', qty: 1 }] });
    assert.ok(value.body.expiresAt > Date.now());
    const bytes = await get('/api/kv/get?key=thumb:1');
    assert.equal(bytes.body.type, 'bytes');
    assert.deepEqual(bytes.body.bytes, { length: 4, hex: '010203ff' });
    assert.equal((await get('/api/kv/get?key=missing')).status, 404);
    assert.equal((await get('/api/kv/get?key=s1')).status, 404, 'another namespace');
    assert.equal((await get('/api/kv/get?ns=sessions&key=s1')).body.value.user, 'priya');
    // Refusals
    assert.equal((await get('/api/kv/get?key=' + 'k'.repeat(600))).status, 400);
    assert.equal((await get('/api/kv/keys?ns=' + encodeURIComponent('a\u0000b'))).status, 400);
    assert.equal((await get('/api/kv/keys?limit=5000')).status, 400);
    assert.equal((await get('/api/kv/delete?key=settings:currency')).status, 405);
    // Delete
    const del = await post('/api/kv/delete', { key: 'settings:currency' });
    assert.equal(del.body.deleted, true);
    assert.equal(await db.kv.get('settings:currency'), undefined);
    assert.equal((await post('/api/kv/delete', { key: 'settings:currency' })).body.deleted, false);
    assert.equal((await post('/api/kv/delete', { ns: 'sessions', key: 's1' })).body.deleted, true);
    assert.equal((await post('/api/kv/delete', {})).status, 400);
  });

  test('guard: DNS rebinding (Host), cross-origin and cross-site writes are refused; same origin works', async () => {
    const port = new URL(base).port;
    const rebound = await get('/api/overview', { host: `evil.example:${port}` });
    assert.equal(rebound.status, 403);
    assert.match(rebound.body.error, /only answers to localhost/);
    assert.equal((await get('/', { host: 'evil.example' })).status, 403);
    assert.equal((await get('/api/overview', { host: `localhost:${port}` })).status, 200);
    assert.equal((await get('/api/overview', { host: `127.0.0.1:${port}` })).status, 200);
    for (const p of ['/api/kv/delete', '/api/explain', '/api/query', '/api/graph/index-property', '/api/drop-table']) {
      const evil = await post(p, { key: 'counter:visits', sql: 'SELECT 1', table: 'orders', name: 'name' }, { origin: 'https://evil.example' });
      assert.equal(evil.status, 403, p);
      assert.match(evil.body.error, /Cross-origin/);
      const nullOrigin = await post(p, { key: 'counter:visits', sql: 'SELECT 1' }, { origin: 'null' });
      assert.equal(nullOrigin.status, 403, p);
      const site = await post(p, { key: 'counter:visits', sql: 'SELECT 1' }, { 'sec-fetch-site': 'cross-site' });
      assert.equal(site.status, 403, p);
    }
    assert.equal(await db.kv.get('counter:visits'), 5, 'nothing was deleted');
    assert.ok(await db.getTableSchema('orders'));
    const same = await post('/api/explain', { sql: 'SELECT 1' }, { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' });
    assert.equal(same.status, 200, same.text);
    // Reading cross-origin gets an answer the browser may not show (no CORS header)
    const read = await get('/api/overview', { origin: 'https://evil.example' });
    assert.equal(read.headers['access-control-allow-origin'], undefined);
    assert.equal(read.headers['x-frame-options'], 'DENY');
  });

  test('body caps: an oversized body is refused with 413 before it is read', async () => {
    const big = JSON.stringify({ sql: 'SELECT 1', pad: 'a'.repeat(17 * 1024 * 1024) });
    for (const p of ['/api/explain', '/api/kv/delete', '/api/ai/search']) {
      let status = 0;
      try {
        status = (await request(base, p, { raw: big, headers: { 'content-type': 'application/json' } })).status;
      } catch {
        status = 413; // the connection may be cut instead
      }
      assert.equal(status, 413, p);
    }
    assert.equal((await request(base, '/api/explain', { raw: '{"sql": "SELECT 1"', headers: { 'content-type': 'application/json' } })).status, 400, 'bad JSON');
    assert.equal((await request(base, '/api/explain', { raw: '[1,2]', headers: { 'content-type': 'application/json' } })).status, 400, 'not an object');
    assert.equal((await post('/api/unlock', { key: 'x' })).status, 409, 'not locked');
  });

  test('the page has the new views, no external assets, square corners', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    for (const id of ['panel-overview', 'panel-graph', 'panel-properties', 'panel-semantic', 'panel-kv', 'sidebarViewsList', 'explainSql', 'signatureFooter']) assert.ok(page.text.includes(id), id);
    assert.ok(!/(src|href)=["']https?:/.test(page.text), 'nothing is loaded from elsewhere');
    assert.ok(!/<link\b/.test(page.text));
    assert.ok(page.text.includes('--radius: 0;'));
    assert.ok(page.text.includes('Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved'));
  });
});

describe('Studio for an encrypted file without its key (locked)', () => {
  let dir: string;
  let home: string | undefined;
  const KEY = 'studio test passphrase 42';

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-studio-lock-'));
    home = process.env.ANTOPUS_HOME;
    process.env.ANTOPUS_HOME = dir;
    const db = new Antopus({ path: path.join(dir, 'vault.arifdb'), encryptionKey: KEY, sweepInterval: 0 });
    await db.exec('CREATE TABLE payouts (id INTEGER PRIMARY KEY, account TEXT)');
    await db.run('INSERT INTO payouts (account) VALUES (?)', ['secret-account-7731']);
    await db.close();
  });

  after(() => {
    if (home === undefined) delete process.env.ANTOPUS_HOME;
    else process.env.ANTOPUS_HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('asks for the key: every API call is refused until then; wrong key costs a pause; right key opens', async () => {
    const running = await startStudio({ path: path.join(dir, 'vault.arifdb'), port: 0, host: '127.0.0.1' });
    try {
      assert.equal(running.locked, true);
      assert.equal(running.db, null);
      const page = await request(running.url, '/');
      assert.equal(page.status, 200);
      assert.match(page.text, /Encrypted database/);
      assert.match(page.text, /type="password"/);
      assert.ok(!page.text.includes('localStorage') && !page.text.includes('sessionStorage'), 'the key is never put in browser storage');
      assert.ok(!page.text.includes('secret-account'));
      for (const p of ['/api/tables', '/api/overview', '/api/rows?table=payouts', '/api/kv/keys', '/es/_cat/indices']) {
        assert.equal((await request(running.url, p)).status, 423, p);
      }
      assert.equal((await request(running.url, '/api/session')).body.locked, true);
      // Refusals before the key is even tried
      const port = new URL(running.url).port;
      assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY }, headers: { origin: 'https://evil.example' } })).status, 403);
      assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY }, headers: { host: `attacker.example:${port}` } })).status, 403);
      assert.equal((await request(running.url, '/api/unlock', { raw: JSON.stringify({ key: 'k'.repeat(5000) }) })).status, 413);
      assert.equal((await request(running.url, '/api/unlock', { body: {} })).status, 400);
      assert.equal((await request(running.url, '/api/unlock', { body: { key: 42 } })).status, 400);
      // Wrong key: refused, after a pause
      const t0 = Date.now();
      const wrong = await request(running.url, '/api/unlock', { body: { key: 'not the key' } });
      assert.equal(wrong.status, 401);
      assert.match(wrong.body.error, /WRONG_KEY/);
      assert.ok(!wrong.text.includes('not the key'), 'the key is not echoed');
      assert.ok(Date.now() - t0 >= 900, 'a wrong key costs about a second');
      assert.equal(running.locked, true);
      // Right key
      const ok = await request(running.url, '/api/unlock', { body: { key: KEY }, headers: { origin: running.url } });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(running.locked, false);
      const rows = await request(running.url, '/api/rows?table=payouts');
      assert.equal(rows.body.rows[0].account, 'secret-account-7731');
      assert.equal((await request(running.url, '/api/unlock', { body: { key: KEY } })).status, 409);
    } finally {
      await running.close();
    }
  });

  test('a wrong key given up front is an error, not a locked page', async () => {
    await assert.rejects(startStudio({ path: path.join(dir, 'vault.arifdb'), port: 0, host: '127.0.0.1', encryptionKey: 'wrong' }), /WRONG_KEY|Wrong encryption key/);
  });

  test('a key typed on another machine is refused (Studio listening on a network address)', async t => {
    const ip = Object.values(os.networkInterfaces())
      .flat()
      .find(a => a && a.family === 'IPv4' && !a.internal)?.address;
    if (!ip) return t.skip('this machine has no network address');
    const warn = console.warn;
    console.warn = () => {};
    let running;
    try {
      running = await startStudio({ path: path.join(dir, 'vault.arifdb'), port: 0, host: ip });
    } finally {
      console.warn = warn;
    }
    try {
      const r = await request(running.url, '/api/unlock', { body: { key: KEY } });
      assert.equal(r.status, 403);
      assert.match(r.body.error, /only accepted from this machine/);
      assert.equal(running.locked, true);
    } finally {
      await running.close();
    }
  });
});

describe('Studio is loaded only when used', () => {
  test('src/index.ts and the CLI import the Studio, MCP and the AI engine only with import()', () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    for (const file of ['../index.ts', '../cli.ts']) {
      const src = fs.readFileSync(path.join(here, file), 'utf8');
      for (const line of src.split('\n')) {
        if (!/^\s*import\s/.test(line) || /^\s*import\s+type\s/.test(line)) continue;
        assert.ok(!/['"]\.\/(studio\/|ai\/(engine|tools|ask|mcp|mcp-cli|mcp-config)\.js)/.test(line), `${file}: static import of a lazy module: ${line}`);
      }
    }
  });

  test('studio: { port } on new Antopus starts the server after the database opens, and close() stops it', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    let db: Antopus;
    try {
      db = new Antopus({ path: ':memory:', studio: { port: 0, host: '127.0.0.1' } });
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      for (let i = 0; i < 50 && !lines.some(l => l.includes('running at')); i++) await new Promise(r => setTimeout(r, 20));
    } finally {
      console.log = log;
    }
    const url = /running at: (\S+)/.exec(lines.join('\n'))?.[1];
    assert.ok(url, lines.join('\n'));
    const tables = await request(url!, '/api/tables');
    assert.deepEqual(tables.body.map((t: any) => t.name), ['t']);
    await db!.close();
    await assert.rejects(request(url!, '/api/tables'));
  });

  test('closing right away, before the Studio module loaded, starts no server', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      const db = new Antopus({ path: ':memory:', studio: { port: 0, host: '127.0.0.1' } });
      await db.close();
      await new Promise(r => setTimeout(r, 100));
    } finally {
      console.log = log;
    }
    assert.ok(!lines.some(l => l.includes('running at')), lines.join('\n'));
  });
});
