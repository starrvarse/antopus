// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  Antopus,
  DB_MAGIC,
  DB_VERSION,
  FORMAT_VERSION,
  FormatError,
  HEADER_STAMP,
  SIGNATURE,
  SIGNATURE_HASH,
  VERSION,
  WAL_CHECKSUM_SEED,
  deriveBytes,
  deriveSeed,
  keyInfo,
  sameBytes,
} from './index.js';

describe('Identity', () => {
  test('the signature text and its hash are fixed', () => {
    assert.strictEqual(SIGNATURE, 'Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved');
    assert.strictEqual(SIGNATURE_HASH.byteLength, 32);
    assert.ok(Buffer.from(SIGNATURE_HASH).equals(crypto.createHash('sha256').update(SIGNATURE, 'utf8').digest()));
    // Pinned: a change here would make every existing v2 file unreadable
    assert.strictEqual(Buffer.from(SIGNATURE_HASH).toString('hex'), 'f6fc00e6d3432e76e6d12b0188d38233357bdb195cd77599a6364bdc07fa6923');
    assert.strictEqual(Buffer.from(HEADER_STAMP).toString('hex'), '4a782326315317aa0a95878daa219aeb1d3c2bade505a89ebb16665e550059c2');
    assert.strictEqual(FORMAT_VERSION, 2);
    assert.strictEqual(DB_VERSION, FORMAT_VERSION);
    assert.strictEqual(DB_MAGIC, 'ANTOPUS1');
  });

  test('derived values are stable per label and differ between labels', () => {
    assert.deepStrictEqual(deriveBytes('job-a'), deriveBytes('job-a'));
    assert.notDeepStrictEqual(deriveBytes('job-a'), deriveBytes('job-b'));
    assert.strictEqual(deriveBytes('job-a').byteLength, 32);
    assert.strictEqual(deriveBytes('job-a', 80).byteLength, 80);
    // A longer output starts with the shorter one's first block only when asked for the same label
    assert.deepStrictEqual(deriveBytes('job-a', 80).subarray(0, 32), deriveBytes('job-a', 32));
    assert.notDeepStrictEqual(deriveBytes('job-a', 80).subarray(32, 64), deriveBytes('job-a', 32));
    assert.strictEqual(deriveSeed('x'), deriveSeed('x'));
    assert.notStrictEqual(deriveSeed('x'), deriveSeed('y'));
    assert.ok(Number.isInteger(WAL_CHECKSUM_SEED) && WAL_CHECKSUM_SEED > 0 && WAL_CHECKSUM_SEED <= 0xffffffff);
    assert.ok(keyInfo('page-key').includes(SIGNATURE) && keyInfo('page-key').endsWith('page-key'));
    for (const bad of [0, -1, 1.5, 5000, NaN]) assert.throws(() => deriveBytes('x', bad), /length must be/);
  });

  test('sameBytes compares content and length', () => {
    assert.ok(sameBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])));
    assert.ok(!sameBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])));
    assert.ok(!sameBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])));
  });

  test('VERSION matches package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    assert.strictEqual(VERSION, pkg.version, 'src/version.ts must be bumped together with package.json');
  });
});

describe('File format v2', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-format-'));
    file = path.join(dir, 'app.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function makeDb(target = file): Promise<void> {
    const db = new Antopus(target);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [1, 'kept']);
    await db.close();
  }

  /** Change the file with fn, then expect opening it to fail with this message and leave it alone */
  async function refused(change: (bytes: Buffer) => void, message: RegExp): Promise<void> {
    await makeDb();
    const bytes = fs.readFileSync(file);
    change(bytes);
    fs.writeFileSync(file, bytes);
    const db = new Antopus(file);
    await assert.rejects(() => db.query('SELECT * FROM t;'), err => {
      assert.ok(err instanceof FormatError, String(err));
      assert.match(err.message, message);
      assert.ok(err.message.includes(file), 'the error names the file');
      return true;
    });
    await assert.rejects(() => db.run('INSERT INTO t (id, v) VALUES (?, ?);', [2, 'x']), FormatError);
    await db.close();
    assert.ok(fs.readFileSync(file).equals(bytes), 'a refused file is not modified');
    assert.ok(!fs.existsSync(file + '.v1.bak'));
  }

  test('a new file has the v2 header: magic, version 2, flags 0, identity stamp, reserved zeros', async () => {
    await makeDb();
    const buf = fs.readFileSync(file);
    assert.strictEqual(buf.subarray(0, 8).toString(), 'ANTOPUS1');
    assert.strictEqual(buf.readUInt32LE(8), 2);
    assert.notStrictEqual(buf.readUInt32LE(12), 0);
    assert.strictEqual(buf.readUInt32LE(20), 0);
    assert.ok(buf.subarray(24, 56).equals(Buffer.from(HEADER_STAMP)));
    assert.ok(buf.subarray(56, 128).every(b => b === 0));
    assert.ok(!fs.existsSync(file + '.v1.bak'), 'nothing to back up for a new file');
  });

  test(':memory: databases are v2 too', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    const page0 = await db.getBufferPool().getPage(0);
    assert.strictEqual(page0.view.getUint32(8, true), 2);
    assert.ok(Buffer.from(page0.buffer.subarray(24, 56)).equals(Buffer.from(HEADER_STAMP)));
    db.getBufferPool().unpinPage(0);
    assert.strictEqual(db.about().formatVersion, 2);
    await db.close();
  });

  test('about() describes the engine and the file', async () => {
    const db = new Antopus(file);
    await db.initPromise;
    assert.deepStrictEqual(db.about(), { name: 'Antopus', version: VERSION, signature: SIGNATURE, formatVersion: 2, path: file, encrypted: false });
    await db.close();
    const mem = new Antopus(':memory:');
    assert.strictEqual(mem.about().path, ':memory:');
    assert.strictEqual(mem.about().encrypted, false);
    await mem.close();
  });

  test('any file name works: the extension does not matter', async () => {
    for (const name of ['data.db', 'data.sqlite', 'noextension', 'x.arifdb']) {
      const target = path.join(dir, name);
      await makeDb(target);
      const db = new Antopus(target);
      assert.strictEqual((await db.query('SELECT v FROM t;')).rows[0].v, 'kept');
      await db.close();
    }
  });

  test('a tampered identity stamp is refused', async () => {
    await refused(b => (b[24] ^= 0x01), /not an Antopus database or made by an altered build/);
  });

  test('a stamp from another build (different signature) is refused', async () => {
    const other = crypto.createHmac('sha256', crypto.createHash('sha256').update('Octopus · someone else').digest()).update('antopus/header-stamp/v2\0' + '0').digest();
    await refused(b => other.copy(b, 24), /not an Antopus database or made by an altered build/);
  });

  test('a v2 header with the stamp wiped is refused', async () => {
    await refused(b => b.fill(0, 24, 56), /not an Antopus database or made by an altered build/);
  });

  test('a wrong magic is refused', async () => {
    await refused(b => b.write('SQLite f', 0, 'latin1'), /not an Antopus database or made by an altered build/);
  });

  test('a file from a newer format is refused with advice to update', async () => {
    await refused(b => b.writeUInt32LE(3, 8), /newer Antopus \(file format 3\)/);
  });

  test('a version that never existed is refused', async () => {
    await refused(b => b.writeUInt32LE(0, 8), /not an Antopus database/);
  });

  test('unknown header flags are refused', async () => {
    await refused(b => b.writeUInt32LE(0x80, 20), /header flags 0x80/);
  });

  test('a file that is not a database at all is refused and left untouched', async () => {
    const text = Buffer.from('just some notes, definitely not a database\n'.repeat(400));
    fs.writeFileSync(file, text);
    const db = new Antopus(file);
    await assert.rejects(() => db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);'), /not an Antopus database or made by an altered build/);
    await db.close();
    assert.ok(fs.readFileSync(file).equals(text));
  });

  test('a file too short to hold a header is refused', async () => {
    fs.writeFileSync(file, 'ANTOPUS1');
    const db = new Antopus(file);
    await assert.rejects(() => db.getTables(), /not an Antopus database/);
    await db.close();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'ANTOPUS1');
  });

  test('Antopus.compact writes a v2 file', async () => {
    await makeDb();
    await Antopus.compact(file);
    const buf = fs.readFileSync(file);
    assert.strictEqual(buf.readUInt32LE(8), 2);
    assert.ok(buf.subarray(24, 56).equals(Buffer.from(HEADER_STAMP)));
    const db = new Antopus(file);
    assert.strictEqual((await db.query('SELECT v FROM t;')).rows[0].v, 'kept');
    await db.close();
  });
});

describe('Log format v2', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-log-'));
    file = path.join(dir, 'app.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** A database with one checkpointed row and two more commits only in the log; returns copies as a crash would leave them */
  async function crashedCopy(): Promise<string> {
    let db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [1, 'checkpointed']);
    await db.close();
    db = new Antopus(file);
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [2, 'logged']);
    await db.run('INSERT INTO t (id, v) VALUES (?, ?);', [3, 'logged too']);
    const copy = path.join(dir, 'crashed.arifdb');
    fs.copyFileSync(file, copy);
    fs.copyFileSync(file + '.wal', copy + '.wal');
    await db.close();
    return copy;
  }

  const count = async (target: string) => {
    const db = new Antopus(target);
    const n = (await db.query('SELECT COUNT(*) AS n FROM t;')).rows[0].n;
    await db.close();
    return n;
  };

  test('the log has the v2 magic and record checksums seeded from the signature', async () => {
    const copy = await crashedCopy();
    const wal = fs.readFileSync(copy + '.wal');
    assert.strictEqual(wal.subarray(0, 8).toString('latin1'), 'ANTWAL02');
    // First record: a page image. [type][3 reserved][tx][page][crc] + 4096 bytes
    assert.strictEqual(wal[16], 1);
    const stored = wal.readUInt32LE(16 + 12);
    const header = wal.subarray(16, 16 + 12);
    const image = wal.subarray(32, 32 + 4096);
    assert.strictEqual(zlib.crc32(image, zlib.crc32(header, WAL_CHECKSUM_SEED)), stored);
    assert.notStrictEqual(zlib.crc32(image, zlib.crc32(header)), stored, 'a plain CRC32 does not match');
    assert.strictEqual(await count(copy), 3, 'and the log is replayed on open');
  });

  test('records with a plain (unseeded) CRC32 are not accepted in a v2 log', async () => {
    const copy = await crashedCopy();
    const wal = fs.readFileSync(copy + '.wal');
    // Rewrite every record's checksum the way format v1 (or any other software) would compute it
    for (let at = 16; at + 16 <= wal.length; ) {
      const header = wal.subarray(at, at + 12);
      if (wal[at] === 1) {
        wal.writeUInt32LE(zlib.crc32(wal.subarray(at + 16, at + 16 + 4096), zlib.crc32(header)), at + 12);
        at += 16 + 4096;
      } else {
        wal.writeUInt32LE(zlib.crc32(header), at + 12);
        at += 16;
      }
    }
    fs.writeFileSync(copy + '.wal', wal);
    assert.strictEqual(await count(copy), 1, 'only the checkpointed row is there');
  });

  test('a v1 magic on a log of v2 records does not make them valid', async () => {
    const copy = await crashedCopy();
    const wal = fs.readFileSync(copy + '.wal');
    wal.write('LWAL0002', 0, 'latin1');
    fs.writeFileSync(copy + '.wal', wal);
    assert.strictEqual(await count(copy), 1);
  });

  test('a flipped byte in a log record ends recovery at that record', async () => {
    const copy = await crashedCopy();
    const wal = fs.readFileSync(copy + '.wal');
    wal[wal.length - 3] ^= 0x10; // inside the last COMMIT record
    fs.writeFileSync(copy + '.wal', wal);
    assert.strictEqual(await count(copy), 2);
  });
});
