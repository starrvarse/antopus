// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Antopus, createStorageHandler, StorageHandlerOptions } from '../index.js';

async function serve(db: Antopus, options: StorageHandlerOptions) {
  const handler = createStorageHandler(db.storage, options);
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const fileUrl = (base: string, bucket: string, key: string) =>
  `${base}/storage/buckets/${bucket}/files/${key.split('/').map(encodeURIComponent).join('/')}`;

describe('Blob storage over HTTP', () => {
  let db: Antopus;
  let base: string;
  let close: () => Promise<void>;
  const data = crypto.randomBytes(700_000);

  before(async () => {
    db = new Antopus(':memory:');
    ({ base, close } = await serve(db, { basePath: '/storage', allowBucketManagement: true, maxUploadBytes: 2_000_000 }));
    const res = await fetch(`${base}/storage/buckets`, { method: 'POST', body: JSON.stringify({ name: 'media' }) });
    assert.strictEqual(res.status, 201);
  });

  after(async () => {
    await close();
    await db.close();
  });

  test('uploads with content type, metadata and X-Content-SHA256, then downloads', async () => {
    const put = await fetch(fileUrl(base, 'media', 'clips/intro video.bin'), {
      method: 'PUT',
      body: data,
      headers: {
        'Content-Type': 'video/mp4',
        'X-Content-SHA256': crypto.createHash('sha256').update(data).digest('hex'),
        // Header values must be ASCII, so non-ASCII text is \u-escaped inside the JSON
        'X-Metadata': '{"owner":"u1","title":"Caf\\u00e9"}',
      },
    });
    assert.strictEqual(put.status, 200);
    const info = await put.json();
    assert.strictEqual(info.size, data.byteLength);
    assert.strictEqual(info.key, 'clips/intro video.bin');
    assert.deepStrictEqual(info.metadata, { owner: 'u1', title: 'Café' });

    const get = await fetch(fileUrl(base, 'media', 'clips/intro video.bin'));
    assert.strictEqual(get.status, 200);
    assert.strictEqual(get.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(get.headers.get('content-length'), String(data.byteLength));
    assert.strictEqual(get.headers.get('etag'), `"${info.etag}"`);
    assert.strictEqual(get.headers.get('accept-ranges'), 'bytes');
    assert.strictEqual(get.headers.get('content-security-policy'), 'sandbox');
    assert.deepStrictEqual(JSON.parse(get.headers.get('x-metadata')!), { owner: 'u1', title: 'Café' });
    assert.ok(Buffer.from(await get.arrayBuffer()).equals(data));

    const attachment = await fetch(fileUrl(base, 'media', 'clips/intro video.bin') + '?download=1');
    assert.match(attachment.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''intro%20video\.bin$/);
    await attachment.arrayBuffer();
  });

  test('rejects a body that does not match X-Content-SHA256', async () => {
    const res = await fetch(fileUrl(base, 'media', 'bad.bin'), {
      method: 'PUT',
      body: 'actual body',
      headers: { 'X-Content-SHA256': crypto.createHash('sha256').update('other').digest('hex') },
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual((await res.json()).code, 'CHECKSUM_MISMATCH');
    assert.strictEqual((await fetch(fileUrl(base, 'media', 'bad.bin'))).status, 404);
  });

  test('serves byte ranges, HEAD and conditional requests', async () => {
    const url = fileUrl(base, 'media', 'clips/intro video.bin');
    const partial = await fetch(url, { headers: { Range: 'bytes=300000-300009' } });
    assert.strictEqual(partial.status, 206);
    assert.strictEqual(partial.headers.get('content-range'), `bytes 300000-300009/${data.byteLength}`);
    assert.ok(Buffer.from(await partial.arrayBuffer()).equals(data.subarray(300000, 300010)));

    const suffix = await fetch(url, { headers: { Range: 'bytes=-5' } });
    assert.ok(Buffer.from(await suffix.arrayBuffer()).equals(data.subarray(data.byteLength - 5)));

    const bad = await fetch(url, { headers: { Range: `bytes=${data.byteLength}-` } });
    assert.strictEqual(bad.status, 416);
    assert.strictEqual(bad.headers.get('content-range'), `bytes */${data.byteLength}`);

    const head = await fetch(url, { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers.get('content-length'), String(data.byteLength));
    const etag = head.headers.get('etag')!;

    const cached = await fetch(url, { headers: { 'If-None-Match': etag } });
    assert.strictEqual(cached.status, 304);

    const staleRange = await fetch(url, { headers: { Range: 'bytes=0-1', 'If-Range': '"stale"' } });
    assert.strictEqual(staleRange.status, 200, 'If-Range mismatch sends the whole file');
    await staleRange.arrayBuffer();
  });

  test('lists with prefix, delimiter and paging', async () => {
    for (const key of ['docs/a.txt', 'docs/b.txt', 'docs/sub/c.txt', 'top.txt']) {
      await fetch(fileUrl(base, 'media', key), { method: 'PUT', body: key });
    }
    const root = await (await fetch(`${base}/storage/buckets/media/files?delimiter=/`)).json();
    assert.deepStrictEqual(root.folders, ['clips/', 'docs/']);
    assert.deepStrictEqual(root.files.map((f: any) => f.key), ['top.txt']);

    const page1 = await (await fetch(`${base}/storage/buckets/media/files?prefix=docs/&limit=2`)).json();
    assert.deepStrictEqual(page1.files.map((f: any) => f.key), ['docs/a.txt', 'docs/b.txt']);
    const page2 = await (await fetch(`${base}/storage/buckets/media/files?prefix=docs/&limit=2&cursor=${page1.nextCursor}`)).json();
    assert.deepStrictEqual(page2.files.map((f: any) => f.key), ['docs/sub/c.txt']);
    assert.strictEqual(page2.nextCursor, null);
  });

  test('updates metadata and deletes files', async () => {
    const url = fileUrl(base, 'media', 'top.txt');
    const patched = await fetch(url, { method: 'PATCH', body: JSON.stringify({ contentType: 'text/markdown', metadata: { tag: 'x' } }) });
    assert.strictEqual(patched.status, 200);
    assert.strictEqual((await patched.json()).contentType, 'text/markdown');

    assert.strictEqual((await fetch(url, { method: 'DELETE' })).status, 204);
    assert.strictEqual((await fetch(url, { method: 'DELETE' })).status, 404);
    assert.strictEqual((await fetch(url)).status, 404);
  });

  test('addresses keys with double slashes and unicode', async () => {
    for (const key of ['x//y.txt', 'ünï/çødé.txt', 'name with spaces & symbols?#.txt']) {
      const put = await fetch(fileUrl(base, 'media', key), { method: 'PUT', body: key });
      assert.strictEqual(put.status, 200, key);
      assert.strictEqual((await put.json()).key, key);
      assert.strictEqual(await (await fetch(fileUrl(base, 'media', key))).text(), key);
    }
  });

  test('does not normalize dot segments in keys (raw HTTP clients)', async () => {
    // fetch() and browsers collapse "/../" before sending, so use a raw request
    const raw = (method: string, key: string, body?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(fileUrl(base, 'media', 'placeholder'), { method, path: `/storage/buckets/media/files/${key}` }, res => {
          let text = '';
          res.on('data', c => (text += c));
          res.on('end', () => resolve({ status: res.statusCode!, body: text }));
        });
        req.on('error', reject);
        req.end(body);
      });

    assert.strictEqual((await raw('PUT', 'a/../b.txt', 'dots')).status, 200);
    assert.strictEqual((await raw('GET', 'a/../b.txt')).body, 'dots');
    assert.strictEqual((await raw('GET', 'b.txt')).status, 404);
  });

  test('enforces the upload size limit', async () => {
    const res = await fetch(fileUrl(base, 'media', 'huge.bin'), { method: 'PUT', body: new Uint8Array(2_000_001) });
    assert.strictEqual(res.status, 413);
    assert.strictEqual((await fetch(fileUrl(base, 'media', 'huge.bin'))).status, 404);
  });

  test('returns useful errors', async () => {
    assert.strictEqual((await fetch(`${base}/storage/buckets/nope/files`)).status, 404);
    assert.strictEqual((await fetch(`${base}/storage/buckets/media/files/x`, { method: 'POST' })).status, 405);
    assert.strictEqual((await fetch(`${base}/storage/elsewhere`)).status, 404);
    assert.strictEqual((await fetch(`${base}/storage/buckets`, { method: 'POST', body: JSON.stringify({ name: 'media' }) })).status, 409);
    const badMeta = await fetch(fileUrl(base, 'media', 'm'), { method: 'PUT', body: 'x', headers: { 'X-Metadata': 'not json' } });
    assert.strictEqual(badMeta.status, 400);

    const buckets = await (await fetch(`${base}/storage/buckets`)).json();
    assert.deepStrictEqual(buckets.buckets.map((b: any) => b.name), ['media']);
  });
});

describe('Blob storage over HTTP with access rules', () => {
  test('applies storage policies using the request context', async () => {
    const db = new Antopus(':memory:');
    await db.storage.createBucket('private');
    db.storage.policy({
      for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      using: (ctx: { user?: string }, file) => !!ctx.user && file.key.startsWith(`${ctx.user}/`),
    });
    const { base, close } = await serve(db, {
      context: req => ({ user: req.headers['x-user'] as string | undefined }),
    });
    const url = (key: string) => `${base}/buckets/private/files/${key}`;

    assert.strictEqual((await fetch(url('alice/a.txt'), { method: 'PUT', body: 'a', headers: { 'X-User': 'alice' } })).status, 200);
    assert.strictEqual((await fetch(url('alice/b.txt'), { method: 'PUT', body: 'b', headers: { 'X-User': 'bob' } })).status, 403);
    assert.strictEqual((await fetch(url('alice/a.txt'), { headers: { 'X-User': 'bob' } })).status, 404);
    assert.strictEqual((await fetch(url('alice/a.txt'), { headers: { 'X-User': 'alice' } })).status, 200);

    const listed = await (await fetch(`${base}/buckets/private/files`, { headers: { 'X-User': 'bob' } })).json();
    assert.deepStrictEqual(listed.files, []);

    // Bucket management is off unless explicitly enabled
    assert.strictEqual((await fetch(`${base}/buckets`, { method: 'POST', body: JSON.stringify({ name: 'x' }) })).status, 403);
    assert.strictEqual((await fetch(`${base}/buckets/private?force=true`, { method: 'DELETE' })).status, 403);

    await close();
    await db.close();
  });
});
