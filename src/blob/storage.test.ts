// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { Antopus, CHUNK_SIZE, StorageError } from '../index.js';

function bytes(len: number, seed: number): Uint8Array {
  const out = new Uint8Array(len);
  let x = seed || 1;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

const sha256 = (data: Uint8Array | string) => crypto.createHash('sha256').update(data).digest('hex');

async function collect(stream: Readable): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const p of stream) parts.push(Buffer.from(p));
  return new Uint8Array(Buffer.concat(parts));
}

async function withBucket(name = 'b') {
  const db = new Antopus(':memory:');
  await db.storage.createBucket(name);
  return { db, bucket: db.storage.bucket(name) };
}

const keysOf = (r: { files: { key: string }[] }) => r.files.map(f => f.key);

describe('Blob storage', () => {
  test('uploads and downloads files with content type, size and checksum', async () => {
    const { db, bucket: avatars } = await withBucket('avatars');
    const png = bytes(1234, 1);
    const info = await avatars.upload('users/1.png', png, { contentType: 'image/png' });
    assert.strictEqual(info.size, 1234);
    assert.strictEqual(info.contentType, 'image/png');
    assert.strictEqual(info.etag, sha256(png));
    assert.ok(info.uploadedAt instanceof Date);

    const file = await avatars.download('users/1.png');
    assert.ok(file);
    assert.deepStrictEqual(file.data, png);
    assert.strictEqual(file.contentType, 'image/png');

    assert.deepStrictEqual(await avatars.stat('users/1.png'), info);
    assert.strictEqual(await avatars.download('missing.png'), null);
    assert.strictEqual(await avatars.stat('missing.png'), null);
    await db.close();
  });

  test('defaults content type and measures string size in bytes', async () => {
    const { db, bucket: b } = await withBucket();
    const text = await b.upload('hello.txt', 'héllo');
    assert.strictEqual(text.contentType, 'text/plain; charset=utf-8');
    assert.strictEqual(text.size, 6);
    assert.strictEqual(new TextDecoder().decode((await b.download('hello.txt'))!.data), 'héllo');

    assert.strictEqual((await b.upload('blob.bin', new Uint8Array([1, 2, 3]))).contentType, 'application/octet-stream');
    assert.strictEqual((await b.upload('page.html', new Blob(['<p>hi</p>'], { type: 'text/html' }))).contentType, 'text/html');
    assert.strictEqual((await b.upload('empty', new Uint8Array(0))).size, 0);
    assert.deepStrictEqual((await b.download('empty'))!.data, new Uint8Array(0));
    await db.close();
  });

  test('stores multi-megabyte files intact', async () => {
    const { db, bucket } = await withBucket();
    const data = bytes(5 * 1024 * 1024 + 7, 42);
    await bucket.upload('video.mp4', data, { contentType: 'video/mp4' });
    const file = await bucket.download('video.mp4');
    assert.strictEqual(file!.size, data.byteLength);
    assert.ok(Buffer.from(file!.data).equals(Buffer.from(data)));
    await db.close();
  });

  test('re-uploading replaces the file and frees the old copy', async () => {
    const { db, bucket: b } = await withBucket();
    await b.upload('f', bytes(20_000, 1), { contentType: 'application/pdf', metadata: { v: '1' } });
    const replaced = await b.upload('f', 'tiny', { contentType: 'text/plain' });
    assert.strictEqual(replaced.size, 4);
    assert.deepStrictEqual(replaced.metadata, {}, 'metadata is replaced, not merged');

    const file = await b.download('f');
    assert.strictEqual(file!.contentType, 'text/plain');
    assert.strictEqual(new TextDecoder().decode(file!.data), 'tiny');
    assert.strictEqual(keysOf(await b.list()).length, 1);

    const chunks = await db.query('SELECT id FROM _storage_chunks;');
    assert.strictEqual(chunks.rowCount, 1, 'only the new file\'s chunk remains');
    await db.close();
  });

  test('deletes files', async () => {
    const { db, bucket: b } = await withBucket();
    await b.upload('f', bytes(600_000, 1));
    assert.strictEqual(await b.delete('f'), true);
    assert.strictEqual(await b.delete('f'), false);
    assert.strictEqual(await b.download('f'), null);
    assert.deepStrictEqual(keysOf(await b.list()), []);
    assert.strictEqual((await db.query('SELECT id FROM _storage_chunks;')).rowCount, 0);
    await db.close();
  });

  test('handles concurrent uploads', async () => {
    const { db, bucket: c } = await withBucket();
    await Promise.all(Array.from({ length: 40 }, (_, i) => c.upload(`f${i}`, bytes(3000 + i * 9000, i + 1))));
    for (let i = 0; i < 40; i++) {
      assert.deepStrictEqual((await c.download(`f${i}`))!.data, bytes(3000 + i * 9000, i + 1));
    }
    assert.strictEqual((await c.list()).files.length, 40);
    await db.close();
  });

  test('manages buckets', async () => {
    const db = new Antopus(':memory:');
    await db.storage.createBucket('one');
    await db.storage.createBucket('two');
    await assert.rejects(() => db.storage.createBucket('one'), /already exists/);
    assert.throws(() => db.storage.bucket('bad/name'), /Invalid bucket name/);
    await assert.rejects(() => db.storage.bucket('nope').upload('x', 'y'), (e: StorageError) => e.code === 'NOT_FOUND');
    await assert.rejects(() => db.storage.bucket('one').upload('', 'y'), /non-empty/);

    assert.deepStrictEqual((await db.storage.listBuckets()).map(b => b.name), ['one', 'two']);

    await db.storage.bucket('one').upload('keep.txt', 'data');
    await assert.rejects(() => db.storage.deleteBucket('one'), /not empty/);
    assert.strictEqual(await db.storage.deleteBucket('one', { force: true }), true);
    assert.strictEqual(await db.storage.deleteBucket('one'), false);
    assert.deepStrictEqual((await db.storage.listBuckets()).map(b => b.name), ['two']);

    // Recreating the bucket must not resurrect old files
    await db.storage.createBucket('one');
    assert.deepStrictEqual(keysOf(await db.storage.bucket('one').list()), []);
    await db.close();
  });
});

describe('Blob storage: metadata', () => {
  test('stores custom metadata and updates it without re-uploading', async () => {
    const { db, bucket } = await withBucket();
    const info = await bucket.upload('report.pdf', 'pdf', { contentType: 'application/pdf', metadata: { owner: 'u42', title: 'Q3 ✓' } });
    assert.deepStrictEqual(info.metadata, { owner: 'u42', title: 'Q3 ✓' });
    assert.deepStrictEqual((await bucket.stat('report.pdf'))!.metadata, { owner: 'u42', title: 'Q3 ✓' });

    const updated = await bucket.update('report.pdf', { metadata: { owner: 'u7' } });
    assert.deepStrictEqual(updated!.metadata, { owner: 'u7' });
    assert.strictEqual(updated!.contentType, 'application/pdf');
    assert.strictEqual(updated!.etag, info.etag);

    const retyped = await bucket.update('report.pdf', { contentType: 'text/plain' });
    assert.strictEqual(retyped!.contentType, 'text/plain');
    assert.deepStrictEqual(retyped!.metadata, { owner: 'u7' });
    assert.strictEqual(new TextDecoder().decode((await bucket.download('report.pdf'))!.data), 'pdf');

    assert.strictEqual(await bucket.update('missing', { metadata: {} }), null);
    await db.close();
  });

  test('rejects invalid metadata and content types', async () => {
    const { db, bucket } = await withBucket();
    await assert.rejects(() => bucket.upload('a', 'x', { metadata: { n: 1 as any } }), /string value/);
    await assert.rejects(() => bucket.upload('a', 'x', { metadata: { big: 'x'.repeat(9000) } }), /larger than/);
    await assert.rejects(() => bucket.upload('a', 'x', { contentType: 'text/html\r\nX-Evil: 1' }), /printable ASCII/);
    assert.strictEqual(await bucket.stat('a'), null);
    await db.close();
  });
});

describe('Blob storage: listing', () => {
  test('lists files by prefix in key order, scoped to the bucket', async () => {
    const db = new Antopus(':memory:');
    await db.storage.createBucket('docs');
    await db.storage.createBucket('docs2');
    const docs = db.storage.bucket('docs');

    const keys = ['photos/b.jpg', 'photo.jpg', 'photos/a.jpg', 'photos2/x.jpg', 'notes.txt', 'photos/sub/c.jpg', 'Photos/z.jpg'];
    for (const k of keys) await docs.upload(k, k);
    // Same keys in another bucket whose name extends this one's must not leak in
    for (const k of keys) await db.storage.bucket('docs2').upload(k, 'other');

    const photos = await docs.list({ prefix: 'photos/' });
    assert.deepStrictEqual(keysOf(photos), ['photos/a.jpg', 'photos/b.jpg', 'photos/sub/c.jpg']);
    assert.deepStrictEqual(photos.folders, []);
    assert.strictEqual(photos.nextCursor, null);

    assert.deepStrictEqual(keysOf(await docs.list()), [...keys].sort());
    assert.deepStrictEqual(keysOf(await docs.list({ prefix: 'zzz' })), []);
    await assert.rejects(() => db.storage.bucket('missing').list(), /does not exist/);
    await db.close();
  });

  test('groups keys into folders with a delimiter', async () => {
    const { db, bucket } = await withBucket();
    const keys = ['a.txt', 'docs/x.txt', 'docs/y.txt', 'docs/deep/z.txt', 'img/1.png', 'img/2.png', 'z.txt', 'docs-old.txt'];
    for (const k of keys) await bucket.upload(k, k);

    const root = await bucket.list({ delimiter: '/' });
    assert.deepStrictEqual(keysOf(root), ['a.txt', 'docs-old.txt', 'z.txt']);
    assert.deepStrictEqual(root.folders, ['docs/', 'img/']);

    const docs = await bucket.list({ prefix: 'docs/', delimiter: '/' });
    assert.deepStrictEqual(keysOf(docs), ['docs/x.txt', 'docs/y.txt']);
    assert.deepStrictEqual(docs.folders, ['docs/deep/']);
    await db.close();
  });

  test('pages through results with a cursor', async () => {
    const { db, bucket } = await withBucket();
    const keys: string[] = [];
    for (let i = 0; i < 25; i++) keys.push(`f${String(i).padStart(2, '0')}`);
    for (const k of [...keys].reverse()) await bucket.upload(k, k);
    for (const f of ['dir1/a', 'dir1/b', 'dir2/a']) await bucket.upload(f, f);

    const seenFiles: string[] = [];
    const seenFolders: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await bucket.list({ delimiter: '/', limit: 4, cursor });
      assert.ok(page.files.length + page.folders.length <= 4);
      seenFiles.push(...keysOf(page));
      seenFolders.push(...page.folders);
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);

    assert.deepStrictEqual(seenFolders, ['dir1/', 'dir2/']);
    assert.deepStrictEqual(seenFiles, keys);
    assert.strictEqual(pages, 7); // 27 items, 4 per page

    const exact = await bucket.list({ prefix: 'dir1/', limit: 2 });
    assert.strictEqual(exact.nextCursor, null, 'no cursor when the page holds exactly the rest');
    await assert.rejects(() => bucket.list({ cursor: 'garbage' }), /Invalid list cursor/);
    await assert.rejects(() => bucket.list({ limit: 0 }), /positive integer/);
    await db.close();
  });

  test('lists correctly across many files uploaded in random order', async () => {
    const { db, bucket: many } = await withBucket();
    const keys: string[] = [];
    for (let i = 0; i < 600; i++) keys.push(`${['a', 'b', 'c'][i % 3]}/${String(i).padStart(4, '0')}.dat`);
    const shuffled = [...keys].sort(() => Math.random() - 0.5);
    for (const k of shuffled) await many.upload(k, bytes(k.length * 50, k.length));

    assert.deepStrictEqual(keysOf(await many.list({ prefix: 'b/' })), keys.filter(k => k.startsWith('b/')).sort());
    assert.deepStrictEqual((await many.list({ delimiter: '/' })).folders, ['a/', 'b/', 'c/']);
    await db.close();
  });
});

describe('Blob storage: streaming', () => {
  test('uploads from a stream and downloads as a stream', async () => {
    const { db, bucket } = await withBucket();
    const data = bytes(3 * CHUNK_SIZE + 1234, 5);
    // Uneven piece sizes so pieces straddle chunk boundaries
    const pieces: Buffer[] = [];
    for (let off = 0; off < data.byteLength; off += 70_001) pieces.push(Buffer.from(data.subarray(off, off + 70_001)));

    const info = await bucket.upload('big.bin', Readable.from(pieces));
    assert.strictEqual(info.size, data.byteLength);
    assert.strictEqual(info.etag, sha256(data));

    const dl = await bucket.downloadStream('big.bin');
    assert.strictEqual(dl!.size, data.byteLength);
    assert.ok(Buffer.from(await collect(dl!.stream)).equals(Buffer.from(data)));

    async function* gen() {
      yield 'hello ';
      yield new TextEncoder().encode('world');
    }
    assert.strictEqual((await bucket.upload('gen.txt', gen())).size, 11);
    assert.strictEqual(new TextDecoder().decode((await bucket.download('gen.txt'))!.data), 'hello world');
    await db.close();
  });

  test('streams byte ranges across chunk boundaries', async () => {
    const { db, bucket } = await withBucket();
    const data = bytes(2 * CHUNK_SIZE + 500, 8);
    await bucket.upload('f', data);

    for (const [start, end] of [[0, 0], [10, 99], [CHUNK_SIZE - 3, CHUNK_SIZE + 3], [CHUNK_SIZE, 2 * CHUNK_SIZE + 499], [5, 10_000_000]]) {
      const dl = await bucket.downloadStream('f', { start, end });
      const expected = data.subarray(start, Math.min(end, data.byteLength - 1) + 1);
      assert.deepStrictEqual(await collect(dl!.stream), new Uint8Array(expected), `range ${start}-${end}`);
      assert.strictEqual(dl!.end, Math.min(end, data.byteLength - 1));
    }
    await assert.rejects(() => bucket.downloadStream('f', { start: data.byteLength }), /beyond the file size/);
    await db.close();
  });

  test('an open download keeps reading the old version after a replace or delete', async () => {
    const { db, bucket } = await withBucket();
    const v1 = bytes(CHUNK_SIZE * 2, 1);
    await bucket.upload('f', v1);

    const reader = await bucket.open('f');
    const dl = await bucket.downloadStream('f');
    await bucket.upload('f', 'version 2');
    await bucket.delete('f');

    assert.deepStrictEqual(await collect(dl!.stream), v1);
    assert.deepStrictEqual(await collect(reader!.stream({ start: 5, end: 9 })), v1.subarray(5, 10));
    reader!.close();
    await db.storage.idle();
    assert.strictEqual((await db.query('SELECT id FROM _storage_chunks;')).rowCount, 0, 'old chunks freed after readers finish');
    await db.close();
  });

  test('a failed stream upload leaves nothing behind', async () => {
    const { db, bucket } = await withBucket();
    await bucket.upload('f', 'original');
    async function* failing() {
      yield bytes(CHUNK_SIZE + 10, 1);
      throw new Error('connection lost');
    }
    await assert.rejects(() => bucket.upload('f', failing()), /connection lost/);
    assert.strictEqual(new TextDecoder().decode((await bucket.download('f'))!.data), 'original');
    assert.strictEqual((await db.query('SELECT id FROM _storage_chunks;')).rowCount, 1);
    await db.close();
  });
});

describe('Blob storage: checksums', () => {
  test('rejects uploads whose content does not match the expected MD5', async () => {
    const { db, bucket } = await withBucket();
    await assert.rejects(
      () => bucket.upload('f', 'hello', { sha256: sha256('something else') }),
      (e: StorageError) => e.code === 'CHECKSUM_MISMATCH'
    );
    assert.strictEqual(await bucket.stat('f'), null);
    assert.strictEqual((await db.query('SELECT id FROM _storage_chunks;')).rowCount, 0);

    const ok = await bucket.upload('f', 'hello', { sha256: sha256('hello').toUpperCase() });
    assert.strictEqual(ok.etag, sha256('hello'));
    await db.close();
  });

  test('detects corrupted file data on download', async () => {
    const { db, bucket } = await withBucket();
    await bucket.upload('f', bytes(1000, 3));
    const chunk = await db.query('SELECT id FROM _storage_chunks;');
    await db.run('UPDATE _storage_chunks SET data = ? WHERE id = ?;', [bytes(1000, 4), chunk.rows[0].id]);

    await assert.rejects(() => bucket.download('f'), (e: StorageError) => e.code === 'CORRUPT');
    // Partial reads cannot be verified against the whole-file checksum, so they still work
    assert.strictEqual((await collect((await bucket.downloadStream('f', { start: 0, end: 9 }))!.stream)).byteLength, 10);
    await db.close();
  });
});

describe('Blob storage: access rules', () => {
  async function setup() {
    const db = new Antopus(':memory:');
    await db.storage.createBucket('files');
    db.storage.policy({
      for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      using: (ctx: { user?: string; admin?: boolean } | undefined, file) =>
        !!ctx?.admin || (!!ctx?.user && file.metadata.owner === ctx.user),
    });
    db.storage.policy({ for: ['INSERT', 'UPDATE'], using: (_ctx, file) => file.size <= 1000 });
    const admin = db.storage.as({ admin: true }).bucket('files');
    await admin.upload('alice/a.txt', 'a', { metadata: { owner: 'alice' } });
    await admin.upload('alice/b.txt', 'b', { metadata: { owner: 'alice' } });
    await admin.upload('bob/c.txt', 'c', { metadata: { owner: 'bob' } });
    await admin.upload('shared/d.txt', 'd', { metadata: { owner: 'bob' } });
    return db;
  }

  test('scoped storage only sees and changes files allowed by policies', async () => {
    const db = await setup();
    const alice = db.as({ user: 'alice' }).storage.bucket('files');

    assert.deepStrictEqual(keysOf(await alice.list()), ['alice/a.txt', 'alice/b.txt']);
    assert.deepStrictEqual((await alice.list({ delimiter: '/' })).folders, ['alice/'], 'folders with no visible files are hidden');
    assert.ok(await alice.download('alice/a.txt'));
    assert.strictEqual(await alice.download('bob/c.txt'), null);
    assert.strictEqual(await alice.stat('bob/c.txt'), null);
    assert.strictEqual(await alice.delete('bob/c.txt'), false);

    await alice.upload('alice/new.txt', 'n', { metadata: { owner: 'alice' } });
    await assert.rejects(() => alice.upload('alice/x.txt', 'x', { metadata: { owner: 'bob' } }), (e: StorageError) => e.code === 'FORBIDDEN');
    await assert.rejects(() => alice.upload('bob/c.txt', 'mine now', { metadata: { owner: 'alice' } }), /Not allowed to replace/);
    await assert.rejects(() => alice.upload('alice/big.bin', bytes(2000, 1), { metadata: { owner: 'alice' } }), /Not allowed/);
    await assert.rejects(() => alice.update('alice/a.txt', { metadata: { owner: 'bob' } }), /Not allowed to update/);
    assert.strictEqual(await alice.delete('alice/a.txt'), true);

    const anonymous = db.storage.bucket('files');
    assert.deepStrictEqual(keysOf(await anonymous.list()), [], 'policies also apply without a context');
    await assert.rejects(() => db.as({ user: 'alice' }).storage.deleteBucket('files', { force: true }), /not allowed to delete/);
    assert.strictEqual(new TextDecoder().decode((await db.storage.as({ admin: true }).bucket('files').download('bob/c.txt'))!.data), 'c');
    await db.close();
  });

  test('paging only counts visible files', async () => {
    const db = await setup();
    const bob = db.as({ user: 'bob' }).storage.bucket('files');
    const first = await bob.list({ limit: 1 });
    assert.deepStrictEqual(keysOf(first), ['bob/c.txt']);
    const second = await bob.list({ limit: 1, cursor: first.nextCursor! });
    assert.deepStrictEqual(keysOf(second), ['shared/d.txt']);
    assert.strictEqual(second.nextCursor, null);
    await db.close();
  });
});

describe('Blob storage on disk', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-blob-'));
    file = path.join(dir, 'test.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('files, metadata and checksums survive close/reopen', async () => {
    let db = new Antopus({ path: file, bufferPoolSize: 32 });
    await db.storage.createBucket('media');
    const big = bytes(1_000_000, 9);
    await db.storage.bucket('media').upload('clips/a.bin', big, { contentType: 'video/webm', metadata: { camera: 'front' } });
    await db.storage.bucket('media').upload('clips/b.txt', 'small');
    await db.close();

    db = new Antopus({ path: file, bufferPoolSize: 32 });
    const media = db.storage.bucket('media');
    const f = await media.download('clips/a.bin');
    assert.strictEqual(f!.contentType, 'video/webm');
    assert.deepStrictEqual(f!.metadata, { camera: 'front' });
    assert.strictEqual(f!.etag, sha256(big));
    assert.ok(Buffer.from(f!.data).equals(Buffer.from(big)));
    assert.deepStrictEqual(keysOf(await media.list({ prefix: 'clips/' })), ['clips/a.bin', 'clips/b.txt']);
    await db.close();
  });

  test('completed storage operations survive a killed process (no close)', async () => {
    const crashed = new Antopus({ path: file, bufferPoolSize: 32 });
    await crashed.storage.createBucket('b');
    const big = bytes(900_000, 5);
    await crashed.storage.bucket('b').upload('video.bin', big, { contentType: 'video/mp4' });
    await crashed.storage.bucket('b').upload('note.txt', 'hello');
    await crashed.storage.bucket('b').delete('note.txt');
    // Simulate the process being killed: release the file without flushing anything
    await (crashed as any).vfs.close();

    const db = new Antopus({ path: file, bufferPoolSize: 32 });
    const f = await db.storage.bucket('b').download('video.bin');
    assert.ok(f, 'upload must be on disk once upload() has resolved');
    assert.ok(Buffer.from(f.data).equals(Buffer.from(big)));
    assert.strictEqual(await db.storage.bucket('b').stat('note.txt'), null, 'delete must be on disk too');
    await db.close();
  });

  test('chunks orphaned by a crash are removed on the next open', async () => {
    let db = new Antopus(file);
    await db.storage.createBucket('b');
    await db.storage.bucket('b').upload('keep', 'kept');
    // Simulate an upload that crashed after writing chunks but before committing
    await db.run('INSERT INTO _storage_chunks (id, data) VALUES (?, ?);', ['orphan-blob:00000000', bytes(100, 1)]);
    await db.close();

    db = new Antopus(file);
    assert.strictEqual(new TextDecoder().decode((await db.storage.bucket('b').download('keep'))!.data), 'kept');
    const ids = (await db.query('SELECT id FROM _storage_chunks;')).rows.map(r => r.id);
    assert.strictEqual(ids.length, 1);
    assert.ok(!ids.includes('orphan-blob:00000000'));
    await db.close();
  });

  test('migrates files stored by the first storage version', async () => {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE _storage_buckets (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL);');
    await db.exec(
      'CREATE TABLE _storage_objects (id TEXT PRIMARY KEY, bucket TEXT NOT NULL, key TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, uploaded_at INTEGER NOT NULL);'
    );
    await db.exec('CREATE TABLE _storage_data (id TEXT PRIMARY KEY, data BLOB NOT NULL);');
    const old = bytes(700_000, 2);
    await db.run('INSERT INTO _storage_buckets (name, created_at) VALUES (?, ?);', ['legacy', 1]);
    await db.run('INSERT INTO _storage_objects (id, bucket, key, content_type, size, uploaded_at) VALUES (?, ?, ?, ?, ?, ?);', [
      'legacy\u0000docs/old.bin', 'legacy', 'docs/old.bin', 'application/x-old', old.byteLength, 1000,
    ]);
    await db.run('INSERT INTO _storage_data (id, data) VALUES (?, ?);', ['legacy\u0000docs/old.bin', old]);
    await db.close();

    db = new Antopus(file);
    const f = await db.storage.bucket('legacy').download('docs/old.bin');
    assert.ok(f);
    assert.strictEqual(f.contentType, 'application/x-old');
    assert.strictEqual(f.etag, sha256(old));
    assert.deepStrictEqual(f.metadata, {});
    assert.ok(Buffer.from(f.data).equals(Buffer.from(old)));
    assert.ok(!(await db.getTables()).includes('_storage_data'));
    await db.close();
  });
});

describe('Large values on disk', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-large-'));
    file = path.join(dir, 'test.db');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('SQL rows and documents larger than a page are not lost', async () => {
    const longText = 'lorem ipsum '.repeat(2000); // ~24KB
    let db = new Antopus(file);
    await db.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, body TEXT);');
    await db.run('INSERT INTO posts (id, body) VALUES (?, ?);', [1, longText]);
    await db.run('INSERT INTO posts (id, body) VALUES (?, ?);', [2, 'short']);
    await db.collection('docs').insert({ _id: 'big', items: Array.from({ length: 2000 }, (_, i) => ({ i })) });
    await db.close();

    db = new Antopus(file);
    const row = await db.query('SELECT body FROM posts WHERE id = ?;', [1]);
    assert.strictEqual(row.rows[0].body, longText);
    assert.strictEqual((await db.query('SELECT * FROM posts;')).rowCount, 2);
    const doc = await db.collection('docs').findById('big');
    assert.strictEqual(doc!.items.length, 2000);
    await db.close();
  });

  test('table schemas larger than a page survive reopen', async () => {
    const cols = Array.from({ length: 150 }, (_, i) => `column_with_a_long_name_${i} TEXT`).join(', ');
    let db = new Antopus(file);
    await db.exec(`CREATE TABLE wide (id INTEGER PRIMARY KEY, ${cols});`);
    await db.run('INSERT INTO wide (id, column_with_a_long_name_149) VALUES (?, ?);', [1, 'last']);
    await db.close();

    db = new Antopus(file);
    const schema = await db.getTableSchema('wide');
    assert.strictEqual(schema!.columns.length, 151);
    const res = await db.query('SELECT column_with_a_long_name_149 FROM wide WHERE id = ?;', [1]);
    assert.strictEqual(res.rows[0].column_with_a_long_name_149, 'last');
    await db.close();
  });
});
