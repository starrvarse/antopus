// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Antopus, EncryptionError, FormatError, WAL_CHECKSUM_SEED } from './index.js';
import { peekFile } from './storage/upgrade.js';
import { inspectHeader } from './storage/header.js';
import { PAGE_SIZE } from './storage/constants.js';
import { inspectFile, parsePreamble, PREAMBLE_SIZE, PREAMBLE_USED, SEALED_PAGE_SIZE } from './crypto/preamble.js';
import { PageCipher, databaseCipher } from './crypto/cipher.js';
import { keyFilePath, parseKey } from './crypto/keys.js';

const child = fileURLToPath(new URL('./encryption.child.ts', import.meta.url));
const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

// Automatic key files go to a folder of this test run, never to the real per-user folder
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-enc-home-'));
process.env.ANTOPUS_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const KEY = '8f1c3a5e7b9d0f2468ace13579bdf02468ace13579bdf0123456789abcdef012';
const OTHER_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const PASSPHRASE = 'correct horse battery staple';
/** A string that exists nowhere but in the rows the tests write */
const MARKER = 'ZXQ_PLAINTEXT_MARKER_7741';

/** Sizes of the log of an encrypted database (see wal.ts) */
const LOG_HEADER = 16;
const REC_HEADER = 16;
const SEALED_RECORD = REC_HEADER + SEALED_PAGE_SIZE;
const COMMIT_RECORD = REC_HEADER + 32;

function runChild(file: string, mode: string, arg = '', env: Record<string, string> = {}): Promise<{ code: number | null; signal: string | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let stderr = '';
    let stdout = '';
    proc.stderr.on('data', d => (stderr += d));
    proc.stdout.on('data', d => (stdout += d));
    proc.on('error', reject);
    proc.on('exit', (code, signal) => resolve({ code, signal, stderr, stdout }));
  });
}

/** Die without any cleanup, leaving the log as it is (like kill -9), inside this process */
function crash(db: Antopus): void {
  const internals = db as any;
  internals.closed = true;
  internals.log.close();
  internals.vfs.close();
}

async function failure(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected the operation to fail');
}

/** Opening and reading fails with this encryption error code */
async function assertCode(options: ConstructorParameters<typeof Antopus>[0], code: string): Promise<EncryptionError> {
  const db = new Antopus(options);
  try {
    const err = await failure(db.getTables());
    assert.ok(err instanceof EncryptionError, `expected an EncryptionError, got ${err?.stack ?? err}`);
    assert.strictEqual(err.code, code, err.message);
    return err;
  } finally {
    await db.close();
  }
}

const count = async (db: Antopus, table: string) => (await db.query(`SELECT COUNT(*) AS n FROM ${table};`)).rows[0].n as number;

/** Everything a test database holds, read through every access path (table scan, index, primary key) */
async function readAll(db: Antopus): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const table of (await db.getTables()).sort()) {
    if (table.startsWith('_')) continue;
    out[table] = (await db.query(`SELECT * FROM ${table} ORDER BY id;`)).rows;
  }
  out.byIndex = (await db.query('SELECT id FROM people WHERE email = ?;', ['p17@example.com'])).rows;
  out.byKey = (await db.query('SELECT name FROM people WHERE id = ?;', [3])).rows;
  return out;
}

/** A small database with a table, a unique index and enough rows to span many pages */
async function fill(db: Antopus, rows = 300): Promise<void> {
  await db.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, bio TEXT);');
  await db.transaction(async () => {
    for (let i = 0; i < rows; i++) await db.run('INSERT INTO people (id, name, email, bio) VALUES (?, ?, ?, ?);', [i, `person ${i}`, `p${i}@example.com`, `${MARKER} ${'b'.repeat(200)} ${i}`]);
  });
}

function flipBit(file: string, offset: number, bit = 0): void {
  const fd = fs.openSync(file, 'r+');
  try {
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, offset);
    b[0] ^= 1 << bit;
    fs.writeSync(fd, b, 0, 1, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** Offset of a page's sealed block in an encrypted file */
const pageAt = (pageId: number) => PREAMBLE_SIZE + pageId * SEALED_PAGE_SIZE;

describe('Whole-database encryption', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-enc-'));
    file = path.join(dir, 'app.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe('opening and keys', () => {
    test('round trip with a key given as bytes, hex and base64 (all the same key)', async () => {
      const bytes = Buffer.from(KEY, 'hex');
      let db = new Antopus({ path: file, encryptionKey: new Uint8Array(bytes) });
      await fill(db, 50);
      assert.strictEqual(db.about().encrypted, true);
      const expected = await readAll(db);
      await db.close();

      for (const key of [KEY, KEY.toUpperCase(), bytes.toString('base64'), bytes.toString('base64url'), new Uint8Array(bytes)]) {
        db = new Antopus({ path: file, encryptionKey: key });
        assert.deepStrictEqual(await readAll(db), expected);
        assert.strictEqual(db.about().encrypted, true);
        await db.close();
      }
      assert.ok(!fs.existsSync(file + '.wal'), 'the last connection to close removes the log');
    });

    test('the caller\'s key bytes are not changed or kept', async () => {
      const bytes = new Uint8Array(Buffer.from(KEY, 'hex'));
      const db = new Antopus({ path: file, encryptionKey: bytes });
      await fill(db, 5);
      await db.close();
      assert.strictEqual(Buffer.from(bytes).toString('hex'), KEY);
    });

    test('round trip with a passphrase; the salt is random per file', async () => {
      const second = path.join(dir, 'second.arifdb');
      for (const f of [file, second]) {
        const db = new Antopus({ path: f, encryptionKey: PASSPHRASE });
        await fill(db, 20);
        await db.close();
      }
      const db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.strictEqual(await count(db, 'people'), 20);
      await db.close();
      const a = parsePreamble(fs.readFileSync(file), file);
      const b = parsePreamble(fs.readFileSync(second), second);
      assert.deepStrictEqual(a.scrypt, { logN: 15, r: 8, p: 1 });
      assert.notDeepStrictEqual(a.salt, b.salt);
      assert.notDeepStrictEqual(a.fileId, b.fileId);
      // Same passphrase and same rows, but nothing in the two files is the same
      assert.notDeepStrictEqual(fs.readFileSync(file).subarray(PREAMBLE_USED), fs.readFileSync(second).subarray(PREAMBLE_USED));
    });

    test('a look at the start of the file tells encrypted v2 from plain v2, v1 and other files', async () => {
      const plain = path.join(dir, 'plain.arifdb');
      for (const [f, options] of [[file, { encryptionKey: KEY }], [plain, {}]] as const) {
        const db = new Antopus({ path: f, ...options });
        await fill(db, 5);
        await db.close();
      }
      const junk = path.join(dir, 'junk.bin');
      fs.writeFileSync(junk, crypto.randomBytes(9000));

      assert.deepStrictEqual({ ...inspectFile(file), block: undefined }, { state: 'v2', encrypted: true, block: undefined });
      assert.deepStrictEqual(inspectFile(plain), { state: 'v2', encrypted: false });
      assert.deepStrictEqual(inspectFile(fixture('v1-basic.fixture')), { state: 'v1', encrypted: false });
      assert.deepStrictEqual(inspectFile(junk), { state: 'other', encrypted: false });
      assert.deepStrictEqual(inspectFile(path.join(dir, 'missing')), { state: 'blank', encrypted: false });
      // What step 1 gave still answers for an encrypted file
      assert.strictEqual(peekFile(file), 'v2');
      assert.strictEqual(inspectHeader(fs.readFileSync(file).subarray(0, 128), file), 'v2');
      assert.strictEqual(fs.readFileSync(file).readUInt32LE(20) & 1, 1, 'flag bit 0 = encrypted');
    });

    test('a plain database is laid out exactly as before: pages of 4096 bytes from byte 0, flags 0', async () => {
      const db = new Antopus(file);
      await fill(db, 50);
      assert.strictEqual(db.about().encrypted, false);
      await db.close();
      const bytes = fs.readFileSync(file);
      assert.strictEqual(bytes.length % PAGE_SIZE, 0);
      assert.strictEqual(bytes.subarray(0, 8).toString('latin1'), 'ANTOPUS1');
      assert.strictEqual(bytes.readUInt32LE(20), 0);
      assert.ok(bytes.readUInt32LE(12) > 0, 'the catalog root is in the plain header');
      assert.ok(bytes.subarray(56, PAGE_SIZE).every(b => b === 0), 'nothing new after the stamp in page 0');
      assert.ok(bytes.includes(MARKER));
    });

    test('an encrypted file is one plaintext block, then sealed pages of 4124 bytes', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 50);
      await db.close();
      const bytes = fs.readFileSync(file);
      assert.strictEqual((bytes.length - PREAMBLE_SIZE) % SEALED_PAGE_SIZE, 0);
      assert.strictEqual(bytes.subarray(128, 136).toString('latin1'), 'ANTOENC1');
      assert.strictEqual(bytes.readUInt32LE(12), 0, 'the catalog root is not in the plaintext block');
      assert.ok(bytes.subarray(PREAMBLE_USED, PREAMBLE_SIZE).every(b => b === 0));
    });

    test('wrong key: WRONG_KEY, for every kind of wrong, and nothing is damaged', async () => {
      let db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 30);
      const expected = await readAll(db);
      await db.close();
      const before = fs.readFileSync(file);

      const err = await assertCode({ path: file, encryptionKey: 'correct horse battery stapler' }, 'WRONG_KEY');
      assert.ok(!err.message.includes('stapler') && !err.message.includes(PASSPHRASE), 'no key material in the message');
      await assertCode({ path: file, encryptionKey: KEY }, 'WRONG_KEY');
      await assertCode({ path: file, encryptionKey: new Uint8Array(32) }, 'WRONG_KEY');
      assert.deepStrictEqual(fs.readFileSync(file), before);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb'], 'a failed open leaves no files behind');

      db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.deepStrictEqual(await readAll(db), expected);
      await db.close();

      // A database with a 32-byte key cannot be opened with any passphrase
      const second = path.join(dir, 'second.arifdb');
      db = new Antopus({ path: second, encryptionKey: KEY });
      await fill(db, 5);
      await db.close();
      await assertCode({ path: second, encryptionKey: PASSPHRASE }, 'WRONG_KEY');
      await assertCode({ path: second, encryptionKey: OTHER_KEY }, 'WRONG_KEY');
    });

    test('a wrong key while the log still holds commits neither reads nor removes the log', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 100);
      crash(db);
      const log = fs.readFileSync(file + '.wal');
      const data = fs.readFileSync(file);
      assert.ok(log.length > LOG_HEADER + SEALED_RECORD, 'the commits are only in the log');

      await assertCode({ path: file, encryptionKey: OTHER_KEY }, 'WRONG_KEY');
      await assertCode({ path: file }, 'KEY_REQUIRED');
      assert.deepStrictEqual(fs.readFileSync(file + '.wal'), log);
      assert.deepStrictEqual(fs.readFileSync(file), data);

      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'people'), 100);
      await db.close();
    });

    test('no key for an encrypted file: KEY_REQUIRED, also for every later call', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 10);
      await db.close();
      const before = fs.readFileSync(file);

      const err = await assertCode(file, 'KEY_REQUIRED');
      assert.match(err.message, /is encrypted/);
      await assertCode({ path: file, encryption: true }, 'KEY_REQUIRED');

      const keyless = new Antopus(file);
      for (const call of [() => keyless.query('SELECT 1 FROM people;'), () => keyless.exec('CREATE TABLE x (id INTEGER PRIMARY KEY);'), () => keyless.transaction(async () => {}), () => keyless.checkpoint()]) {
        assert.strictEqual((await failure(call())).code, 'KEY_REQUIRED');
      }
      await keyless.close();
      assert.deepStrictEqual(fs.readFileSync(file), before);
    });

    test('a key for a file that is not encrypted: NOT_ENCRYPTED, and the file stays as it was', async () => {
      let db = new Antopus(file);
      await fill(db, 10);
      await db.close();
      const before = fs.readFileSync(file);
      const err = await assertCode({ path: file, encryptionKey: KEY }, 'NOT_ENCRYPTED');
      assert.match(err.message, /Antopus\.encrypt/);
      await assertCode({ path: file, encryption: true }, 'NOT_ENCRYPTED');
      assert.deepStrictEqual(fs.readFileSync(file), before);

      // Also when the plain database has so far only written to its log
      const young = path.join(dir, 'young.arifdb');
      db = new Antopus(young);
      await fill(db, 10);
      crash(db);
      assert.strictEqual(fs.statSync(young).size % PAGE_SIZE, 0);
      await assertCode({ path: young, encryptionKey: KEY }, 'NOT_ENCRYPTED');
      db = new Antopus(young);
      assert.strictEqual(await count(db, 'people'), 10);
      await db.close();
    });

    test('keys that cannot be keys are refused at once (BAD_KEY), before any file exists', () => {
      for (const bad of [new Uint8Array(31), new Uint8Array(33), new Uint8Array(0), '', 12345, null, {}, 'x'.repeat(5000)]) {
        assert.throws(() => new Antopus({ path: file, encryptionKey: bad as any }), (err: any) => err instanceof EncryptionError && err.code === 'BAD_KEY');
      }
      assert.throws(() => new Antopus({ path: file, fieldKey: new Uint8Array(5) }), (err: any) => err.code === 'BAD_KEY');
      assert.deepStrictEqual(fs.readdirSync(dir), []);
    });

    test('how a key string is read: 64 hex or base64 of 32 bytes is a key, anything else a passphrase', () => {
      assert.strictEqual(parseKey(KEY).kind, 'raw');
      assert.strictEqual(parseKey(Buffer.from(KEY, 'hex').toString('base64')).kind, 'raw');
      assert.strictEqual(parseKey(KEY.slice(1)).kind, 'passphrase');
      assert.strictEqual(parseKey(KEY + 'ab').kind, 'passphrase');
      assert.strictEqual(parseKey('hunter2').kind, 'passphrase');
      // Composed and decomposed forms of the same text are the same passphrase
      assert.deepStrictEqual(parseKey('café au lait'), parseKey('café au lait'));
    });

    test(':memory: databases ignore the encryption options', async () => {
      const db = new Antopus({ path: ':memory:', encryptionKey: KEY, encryption: true });
      await fill(db, 5);
      assert.strictEqual(db.about().encrypted, false);
      assert.strictEqual(await count(db, 'people'), 5);
      assert.strictEqual((await failure(db.rekey(OTHER_KEY))).code, 'NOT_ENCRYPTED');
      await db.close();
    });
  });

  describe('automatic key file (encryption: true)', () => {
    test('a random key is kept in <data folder>/keys/<file id>.key, for the owner only', async () => {
      let db = new Antopus({ path: file, encryption: true });
      await fill(db, 20);
      await db.close();
      const id = parsePreamble(fs.readFileSync(file), file).id;
      const keyFile = keyFilePath(id);
      assert.strictEqual(keyFile, path.join(home, 'keys', `${id}.key`));
      assert.match(fs.readFileSync(keyFile, 'utf8'), /^antopus-key-v1:[0-9a-f]{64}\n$/);
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(keyFile).mode & 0o777, 0o600);
        assert.strictEqual(fs.statSync(path.dirname(keyFile)).mode & 0o077, 0);
      }
      assert.ok(!fs.readFileSync(file).includes(MARKER));

      // On this machine it opens with or without saying so
      for (const options of [{ path: file, encryption: true }, { path: file }]) {
        db = new Antopus(options);
        assert.strictEqual(await count(db, 'people'), 20);
        assert.strictEqual(db.about().encrypted, true);
        await db.close();
      }
      // The key from the file, passed by hand, opens it too
      const hex = fs.readFileSync(keyFile, 'utf8').trim().split(':')[1];
      db = new Antopus({ path: file, encryptionKey: hex });
      assert.strictEqual(await count(db, 'people'), 20);
      await db.close();
    });

    test('without the key file (the database was copied elsewhere) it does not open', async () => {
      let db = new Antopus({ path: file, encryption: true });
      await fill(db, 5);
      await db.close();
      const keyFile = keyFilePath(parsePreamble(fs.readFileSync(file), file).id);
      const saved = fs.readFileSync(keyFile);
      fs.rmSync(keyFile);
      const err = await assertCode({ path: file, encryption: true }, 'KEY_REQUIRED');
      assert.ok(err.message.includes(keyFile), 'the message says which key file is missing');

      // A damaged key file is reported as such, not as a wrong key
      fs.writeFileSync(keyFile, 'not a key');
      await assertCode(file, 'KEY_FILE');
      fs.writeFileSync(keyFile, saved);
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 5);
      await db.close();
    });
  });

  describe('nothing readable on disk', () => {
    test('the marker, table, column and index names never appear in the file or the log, before or after a checkpoint', async () => {
      /** Every byte of every file next to the database */
      const scan = (folder: string, needle: string): string[] => fs.readdirSync(folder).filter(name => fs.readFileSync(path.join(folder, name)).includes(needle));
      const needles = [MARKER, 'patients_zq', 'diagnosis_zq', 'idx_ward_zq', 'notes_zq', 'vault_zq', 'findme_zq', 'sqlite', 'CREATE'];

      const write = async (db: Antopus) => {
        await db.exec('CREATE TABLE patients_zq (id INTEGER PRIMARY KEY, diagnosis_zq TEXT, ward_zq TEXT);');
        await db.exec('CREATE INDEX idx_ward_zq ON patients_zq (ward_zq);');
        for (let i = 0; i < 40; i++) await db.run('INSERT INTO patients_zq (diagnosis_zq, ward_zq) VALUES (?, ?);', [`${MARKER} row ${i}`, `${MARKER}-ward-${i % 4}`]);
        await db.collection('notes_zq').insert({ title: MARKER, nested: { text: `${MARKER} in a document` } });
        await db.storage.createBucket('vault_zq');
        await db.storage.bucket('vault_zq').upload(`${MARKER}.txt`, `${MARKER} in a stored file`);
        await db.search.defineIndex('findme_zq', { source: { table: 'patients_zq' }, fields: ['diagnosis_zq'] });
        // A change to rows that are already there, and a delete
        await db.run('UPDATE patients_zq SET diagnosis_zq = ? WHERE id = ?;', [`${MARKER} changed`, 3]);
        await db.run('DELETE FROM patients_zq WHERE id = ?;', [4]);
      };

      // The scan itself is sound: the same data without encryption is found by it
      const plainDir = path.join(dir, 'plain');
      fs.mkdirSync(plainDir);
      const plain = new Antopus(path.join(plainDir, 'p.arifdb'));
      await write(plain);
      for (const needle of needles.slice(0, 7)) assert.ok(scan(plainDir, needle).some(f => f.endsWith('.wal')), `plain log should show ${needle}`);
      await plain.close();
      for (const needle of needles.slice(0, 7)) assert.deepStrictEqual(scan(plainDir, needle), ['p.arifdb'], `plain file should show ${needle}`);

      const encDir = path.join(dir, 'enc');
      fs.mkdirSync(encDir);
      const target = path.join(encDir, 'e.arifdb');
      const check = (when: string) => {
        for (const needle of needles) assert.deepStrictEqual(scan(encDir, needle), [], `"${needle}" readable ${when}`);
      };
      let db = new Antopus({ path: target, encryptionKey: PASSPHRASE, bufferPoolSize: 64 });
      await write(db);
      assert.ok(fs.statSync(target + '.wal').size > 30 * SEALED_RECORD, 'the data is in the log at this point');
      check('before the checkpoint (file + log)');

      await db.checkpoint();
      assert.strictEqual(fs.statSync(target + '.wal').size, LOG_HEADER);
      assert.ok(fs.statSync(target).size > PREAMBLE_SIZE + 20 * SEALED_PAGE_SIZE);
      check('after the checkpoint');

      // A transaction too big for the page cache parks pages in the log before it commits
      await db.transaction(async () => {
        for (let i = 0; i < 1500; i++) await db.run('INSERT INTO patients_zq (diagnosis_zq, ward_zq) VALUES (?, ?);', [`${MARKER} ${'z'.repeat(300)}`, MARKER]);
        check('while a big transaction is parked in the log');
      });
      check('after the big transaction');
      await db.close();
      check('after close');
      assert.deepStrictEqual(fs.readdirSync(encDir), ['e.arifdb']);

      // And it is all still there
      db = new Antopus({ path: target, encryptionKey: PASSPHRASE });
      assert.strictEqual(await count(db, 'patients_zq'), 1539);
      assert.strictEqual((await db.query('SELECT diagnosis_zq FROM patients_zq WHERE id = ?;', [3])).rows[0].diagnosis_zq, `${MARKER} changed`);
      assert.strictEqual((await db.collection('notes_zq').find({}))[0].nested.text, `${MARKER} in a document`);
      assert.strictEqual(Buffer.from((await db.storage.bucket('vault_zq').download(`${MARKER}.txt`))!.data).toString(), `${MARKER} in a stored file`);
      await db.close();
    });

    test('every write of a page uses a fresh nonce: rewriting the same content changes every stored byte', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY });
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
      await db.run('INSERT INTO t (id, v) VALUES (1, ?);', ['same']);
      await db.checkpoint();
      const first = fs.readFileSync(file);
      // Change and change back: the page content is identical again
      await db.run('UPDATE t SET v = ? WHERE id = 1;', ['diff']);
      await db.run('UPDATE t SET v = ? WHERE id = 1;', ['same']);
      await db.checkpoint();
      const second = fs.readFileSync(file);
      await db.close();
      assert.strictEqual(first.length, second.length);
      let changedPages = 0;
      for (let p = 0; pageAt(p) < first.length; p++) {
        const a = first.subarray(pageAt(p), pageAt(p + 1));
        const b = second.subarray(pageAt(p), pageAt(p + 1));
        if (a.equals(b)) continue;
        changedPages++;
        assert.notDeepStrictEqual(a.subarray(0, 12), b.subarray(0, 12), 'a rewritten page has a new nonce');
        // Same plaintext under a new nonce: about 1 byte in 256 matches by chance, not more
        let same = 0;
        for (let i = 12; i < a.length; i++) if (a[i] === b[i]) same++;
        assert.ok(same < 80, `ciphertext of page ${p} repeats (${same} equal bytes)`);
      }
      assert.ok(changedPages >= 1);
    });
  });

  describe('tampering', () => {
    test('one flipped bit anywhere in the file: an error, never wrong data', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 300);
      const expected = await readAll(db);
      await db.close();
      const pristine = fs.readFileSync(file);
      const pages = (pristine.length - PREAMBLE_SIZE) / SEALED_PAGE_SIZE;
      assert.ok(pages > 20);

      // Every field of the plaintext block, every part of a sealed page, and pages all over the file
      const offsets = new Set<number>([0, 7, 8, 20, 24, 55, 56, 127, 128, 135, 136, 140, 144, 159, 160, 164, 168, 172, 176, 207, 208, 219, 220, 251, 252, 267, 268, 299]);
      for (const page of [0, 1, 2, 3, Math.floor(pages / 2), pages - 1]) {
        for (const within of [0, 11, 12, 13, 2000, 4107, 4108, 4123]) offsets.add(pageAt(page) + within);
      }
      const random = crypto.randomBytes(4 * 60);
      for (let i = 0; i < 60; i++) offsets.add(PREAMBLE_SIZE + (random.readUInt32LE(i * 4) % (pristine.length - PREAMBLE_SIZE)));

      let refused = 0;
      const codes = new Set<string>();
      for (const offset of offsets) {
        fs.writeFileSync(file, pristine);
        flipBit(file, offset, offset % 8);
        const damaged = fs.readFileSync(file);
        db = new Antopus({ path: file, encryptionKey: KEY });
        let result: unknown;
        let err: any = null;
        try {
          result = await readAll(db);
        } catch (e) {
          err = e;
        }
        await db.close().catch(() => {});
        if (err) {
          assert.ok(err instanceof EncryptionError || err instanceof FormatError, `offset ${offset}: unexpected ${err?.stack ?? err}`);
          codes.add(err instanceof EncryptionError ? err.code : 'FORMAT');
          refused++;
          assert.deepStrictEqual(fs.readFileSync(file), damaged, `offset ${offset}: a refused file is left as it was`);
        } else {
          // Only a page that nothing points at (a freed page) can be damaged without notice
          assert.deepStrictEqual(result, expected, `offset ${offset}: wrong data came back`);
        }
        // Everything in the plaintext block and in the first pages is in use: no way around the error
        if (offset < PREAMBLE_USED || (offset >= PREAMBLE_SIZE && offset < pageAt(3))) assert.ok(err, `offset ${offset}: the change went unnoticed`);
      }
      assert.ok(refused > offsets.size * 0.8, `only ${refused} of ${offsets.size} changes were noticed`);
      assert.ok(codes.has('TAMPERED') && codes.has('WRONG_KEY') && codes.has('FORMAT'), [...codes].join());

      fs.writeFileSync(file, pristine);
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.deepStrictEqual(await readAll(db), expected);
      await db.close();
    });

    test('a damaged data page gives TAMPERED on the query that needs it, with the page named', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 300);
      await db.close();
      const pages = (fs.statSync(file).size - PREAMBLE_SIZE) / SEALED_PAGE_SIZE;
      // A leaf somewhere in the middle: opening works, reading everything cannot
      flipBit(file, pageAt(Math.floor(pages / 2)) + 500);
      db = new Antopus({ path: file, encryptionKey: KEY });
      const err = await failure((async () => {
        await db.query('SELECT * FROM people;');
        await db.query('SELECT id FROM people WHERE email = ?;', ['p250@example.com']);
        for (let i = 0; i < 300; i++) await db.query('SELECT * FROM people WHERE id = ?;', [i]);
      })());
      assert.ok(err instanceof EncryptionError);
      assert.strictEqual(err.code, 'TAMPERED');
      assert.match(err.message, /Page \d+ of .*failed its integrity check/);
      assert.ok(!err.message.includes(MARKER));
      await db.close().catch(() => {});
    });

    test('the "encrypted" flag cleared: refused, not opened as a new empty database', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 20);
      await db.close();
      flipBit(file, 20, 0);
      const damaged = fs.readFileSync(file);
      for (const options of [{ path: file }, { path: file, encryptionKey: KEY }]) {
        db = new Antopus(options);
        const err = await failure(db.getTables());
        assert.ok(err instanceof FormatError, String(err));
        assert.match(err.message, /damaged header/);
        await db.close();
      }
      assert.deepStrictEqual(fs.readFileSync(file), damaged);
    });

    test('two pages swapped inside one file: TAMPERED', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 300);
      await db.close();
      const bytes = fs.readFileSync(file);
      // Two table leaves next to each other (written in key order): both valid, each in the other's place
      const [a, b] = [5, 6];
      const swapped = Buffer.from(bytes);
      bytes.copy(swapped, pageAt(a), pageAt(b), pageAt(b + 1));
      bytes.copy(swapped, pageAt(b), pageAt(a), pageAt(a + 1));
      fs.writeFileSync(file, swapped);
      db = new Antopus({ path: file, encryptionKey: KEY });
      const err = await failure(readAll(db));
      assert.strictEqual(err.code, 'TAMPERED');
      await db.close().catch(() => {});

      // One page duplicated over another
      const copied = Buffer.from(bytes);
      bytes.copy(copied, pageAt(1), pageAt(2), pageAt(3));
      fs.writeFileSync(file, copied);
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual((await failure(readAll(db))).code, 'TAMPERED');
      await db.close().catch(() => {});
    });

    test('a page from another file with the same key, at the same position: TAMPERED', async () => {
      const other = path.join(dir, 'other.arifdb');
      for (const f of [file, other]) {
        const db = new Antopus({ path: f, encryptionKey: KEY });
        await fill(db, 300);
        await db.close();
      }
      const mine = fs.readFileSync(file);
      const theirs = fs.readFileSync(other);
      assert.strictEqual(mine.length, theirs.length, 'same content, same layout');
      for (const page of [0, 1, 5]) {
        const mixed = Buffer.from(mine);
        theirs.copy(mixed, pageAt(page), pageAt(page), pageAt(page + 1));
        fs.writeFileSync(file, mixed);
        const db = new Antopus({ path: file, encryptionKey: KEY });
        assert.strictEqual((await failure(readAll(db))).code, 'TAMPERED', `page ${page}`);
        await db.close().catch(() => {});
      }
      // The other file's key block on this file's pages: the key opens it, the pages do not
      const grafted = Buffer.from(mine);
      theirs.copy(grafted, 0, 0, PREAMBLE_SIZE);
      fs.writeFileSync(file, grafted);
      const db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual((await failure(readAll(db))).code, 'TAMPERED');
      await db.close().catch(() => {});
    });

    test('a file cut short: TAMPERED, not an empty or half database', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 300);
      await db.close();
      const size = fs.statSync(file).size;
      for (const cut of [size - 1, size - SEALED_PAGE_SIZE, pageAt(4) + 100, pageAt(1)]) {
        const copy = path.join(dir, `cut-${cut}.arifdb`);
        fs.copyFileSync(file, copy);
        fs.truncateSync(copy, cut);
        db = new Antopus({ path: copy, encryptionKey: KEY });
        assert.strictEqual((await failure(readAll(db))).code, 'TAMPERED', `cut at ${cut}`);
        await db.close().catch(() => {});
      }
    });

    test('a creation cut off while the first block was being written is simply done again', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 5);
      await db.close();
      const block = fs.readFileSync(file).subarray(0, PREAMBLE_SIZE);
      for (const written of [5, 100, 200, 299, 2000, 4095]) {
        const torn = path.join(dir, `torn-${written}.arifdb`);
        fs.writeFileSync(torn, block.subarray(0, written));
        assert.deepStrictEqual(inspectFile(torn), { state: 'blank', encrypted: false });
        // Without a key it is not taken for a new plain database (once enough of the header
        // is there to say it was going to be an encrypted one)
        if (written >= 128) {
          const plain = new Antopus(torn);
          assert.strictEqual((await failure(plain.getTables())).code, 'KEY_REQUIRED');
          await plain.close();
          assert.deepStrictEqual(fs.readFileSync(torn), block.subarray(0, written));
        }
        db = new Antopus({ path: torn, encryptionKey: OTHER_KEY });
        await fill(db, 5);
        await db.close();
        db = new Antopus({ path: torn, encryptionKey: OTHER_KEY });
        assert.strictEqual(await count(db, 'people'), 5);
        await db.close();
      }
    });

    test('hostile passphrase settings in the file are refused before any work is done', async () => {
      const db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 5);
      await db.close();
      const fd = fs.openSync(file, 'r+');
      const n = Buffer.alloc(4);
      n.writeUInt32LE(31, 0); // N = 2^31: gigabytes of memory if it were obeyed
      fs.writeSync(fd, n, 0, 4, 164);
      fs.closeSync(fd);
      const started = Date.now();
      await assertCode({ path: file, encryptionKey: PASSPHRASE }, 'UNSUPPORTED');
      assert.ok(Date.now() - started < 2000);
    });

    describe('in the log', () => {
      /** A database whose last commits exist only in the log; returns the pristine file and log */
      async function withLiveLog(): Promise<{ data: Buffer; log: Buffer; rows: number }> {
        const db = new Antopus({ path: file, encryptionKey: KEY });
        await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT);');
        await db.checkpoint();
        // One row per transaction, so every commit can be told apart
        for (let i = 0; i < 12; i++) await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [i, `${MARKER} entry ${i}`]);
        crash(db);
        return { data: fs.readFileSync(file), log: fs.readFileSync(file + '.wal'), rows: 12 };
      }

      /** Offsets of the records in an encrypted log */
      function records(log: Buffer): { type: number; at: number; size: number }[] {
        const out = [];
        for (let at = LOG_HEADER; at < log.length; ) {
          const type = log[at];
          const size = type === 1 ? SEALED_RECORD : COMMIT_RECORD;
          out.push({ type, at, size });
          at += size;
        }
        return out;
      }

      /** Make a changed record look intact to the torn-write check (which needs no key) */
      function fixChecksum(log: Buffer, rec: { at: number; size: number }): void {
        const sum = zlib.crc32(log.subarray(rec.at + REC_HEADER, rec.at + rec.size), zlib.crc32(log.subarray(rec.at, rec.at + 12), WAL_CHECKSUM_SEED));
        log.writeUInt32LE(sum >>> 0, rec.at + 12);
      }

      async function openAndRead(): Promise<{ rows?: { id: number; memo: string }[]; err?: any }> {
        const db = new Antopus({ path: file, encryptionKey: KEY });
        try {
          return { rows: (await db.query('SELECT * FROM ledger ORDER BY id;')).rows as any };
        } catch (err) {
          return { err };
        } finally {
          await db.close().catch(() => {});
        }
      }

      test('the log is laid out as documented and holds no plaintext', async () => {
        const { log } = await withLiveLog();
        assert.strictEqual(log.subarray(0, 8).toString('latin1'), 'ANTWAL2E');
        const recs = records(log);
        assert.strictEqual(recs.reduce((n, r) => n + r.size, LOG_HEADER), log.length, 'records fill the log exactly');
        assert.strictEqual(recs.filter(r => r.type === 2).length, 12, 'one COMMIT per transaction');
        assert.ok(recs.every(r => r.type === 1 || r.type === 2));
        assert.ok(!log.includes(MARKER) && !log.includes('ledger'));
      });

      test('a flipped bit (checksum left wrong) counts as a torn write: the commits before it survive, intact', async () => {
        const { data, log, rows } = await withLiveLog();
        const recs = records(log);
        const targets = [recs[0], recs[Math.floor(recs.length / 2)], recs[recs.length - 1]];
        for (const rec of targets) {
          for (const within of [0, 5, 9, 13, REC_HEADER + 3, REC_HEADER + 20, rec.size - 1]) {
            if (within >= rec.size) continue;
            fs.writeFileSync(file, data);
            const damaged = Buffer.from(log);
            damaged[rec.at + within] ^= 0x10;
            fs.writeFileSync(file + '.wal', damaged);
            const { rows: got, err } = await openAndRead();
            if (err) {
              assert.ok(err instanceof EncryptionError && err.code === 'TAMPERED', String(err?.stack ?? err));
              continue;
            }
            // Never garbage: exactly the first k rows, each as it was written
            assert.ok(got!.length < rows, `record at ${rec.at}+${within}: the damaged transaction was applied`);
            got!.forEach((row, i) => assert.deepStrictEqual(row, { id: i, memo: `${MARKER} entry ${i}` }));
          }
        }
      });

      test('a change made to look intact (checksum recomputed) is TAMPERED, wherever it is', async () => {
        const { data, log } = await withLiveLog();
        const recs = records(log);
        const page = recs.find(r => r.type === 1)!;
        // The newest image of a page: the one recovery will read
        const newest = [...recs].reverse().find(r => r.type === 1)!;
        const commit = recs.find(r => r.type === 2)!;
        const lastCommit = recs[recs.length - 1];
        const cases: [string, { at: number; size: number }, number][] = [
          ['reserved header byte', page, 1],
          ['transaction number', page, 4],
          ['page number', page, 8],
          ['tag of an old image', page, SEALED_RECORD - 3],
          ['nonce', newest, REC_HEADER + 2],
          ['ciphertext', newest, REC_HEADER + 12 + 700],
          ['tag', newest, SEALED_RECORD - 3],
          ['COMMIT header', commit, 8],
          ['COMMIT code', commit, REC_HEADER + 5],
          ['last COMMIT code', lastCommit, COMMIT_RECORD - 1],
        ];
        for (const [what, rec, within] of cases) {
          fs.writeFileSync(file, data);
          const damaged = Buffer.from(log);
          damaged[rec.at + within] ^= 0x01;
          fixChecksum(damaged, rec);
          fs.writeFileSync(file + '.wal', damaged);
          const { err, rows } = await openAndRead();
          assert.ok(err instanceof EncryptionError, `${what}: opened and returned ${rows?.length} rows`);
          assert.strictEqual(err.code, 'TAMPERED', what);
          assert.deepStrictEqual(fs.readFileSync(file + '.wal'), damaged, `${what}: the log is left as found`);
          assert.deepStrictEqual(fs.readFileSync(file), data, `${what}: nothing was copied into the file`);
        }

        // The nonce or ciphertext of an image that a later commit replaced is never decrypted,
        // so a change there has nothing to corrupt: what comes back is complete and correct
        for (const within of [REC_HEADER + 2, REC_HEADER + 12 + 700]) {
          fs.writeFileSync(file, data);
          const damaged = Buffer.from(log);
          damaged[page.at + within] ^= 0x01;
          fixChecksum(damaged, page);
          fs.writeFileSync(file + '.wal', damaged);
          const { err, rows } = await openAndRead();
          if (err) assert.strictEqual(err.code, 'TAMPERED');
          else assert.deepStrictEqual(rows, Array.from({ length: 12 }, (_, i) => ({ id: i, memo: `${MARKER} entry ${i}` })));
        }
      });

      test('a page record replayed as another page, or moved to another transaction: TAMPERED', async () => {
        const { data, log } = await withLiveLog();
        const recs = records(log);
        const pageRecs = recs.filter(r => r.type === 1);
        // The sealed page of one record put into another record (headers and checksums kept valid)
        const [a, b] = [pageRecs[0], pageRecs.find(r => log.readUInt32LE(r.at + 8) !== log.readUInt32LE(pageRecs[0].at + 8))!];
        const replayed = Buffer.from(log);
        log.copy(replayed, b.at + REC_HEADER, a.at + REC_HEADER, a.at + a.size);
        fixChecksum(replayed, b);
        fs.writeFileSync(file, data);
        fs.writeFileSync(file + '.wal', replayed);
        assert.strictEqual((await openAndRead()).err?.code, 'TAMPERED');

        // Page records of a transaction that never committed, followed by a COMMIT record made
        // from a real one (its transaction number changed, its checksum made right): without
        // the key nobody can make them count
        const commits = recs.filter(r => r.type === 2);
        const uncommitted = Buffer.concat([log.subarray(0, commits[1].at), log.subarray(commits[0].at, commits[0].at + COMMIT_RECORD)]);
        const forgedCommit = { at: commits[1].at, size: COMMIT_RECORD };
        uncommitted.writeUInt32LE(log.readUInt32LE(commits[1].at + 4), forgedCommit.at + 4);
        fixChecksum(uncommitted, forgedCommit);
        fs.writeFileSync(file, data);
        fs.writeFileSync(file + '.wal', uncommitted);
        assert.strictEqual((await openAndRead()).err?.code, 'TAMPERED');

        // One page record cut out of a committed transaction (the rest moved up): refused too
        const [first, second] = recs.filter(r => r.type === 1);
        assert.strictEqual(log.readUInt32LE(first.at + 4), log.readUInt32LE(second.at + 4), 'two pages of one transaction');
        const cutOut = Buffer.concat([log.subarray(0, second.at), log.subarray(second.at + second.size)]);
        fs.writeFileSync(file, data);
        fs.writeFileSync(file + '.wal', cutOut);
        assert.strictEqual((await openAndRead()).err?.code, 'TAMPERED');
      });

      test('a sealed page copied from the log into the database file (or back): TAMPERED', async () => {
        const { data, log } = await withLiveLog();
        const rec = records(log).find(r => r.type === 1)!;
        const pageId = log.readUInt32LE(rec.at + 8);
        // Finish cleanly, then put the log's version of the page into the file by hand
        let db = new Antopus({ path: file, encryptionKey: KEY });
        await db.close();
        const bytes = fs.readFileSync(file);
        log.copy(bytes, pageAt(pageId), rec.at + REC_HEADER, rec.at + rec.size);
        fs.writeFileSync(file, bytes);
        db = new Antopus({ path: file, encryptionKey: KEY });
        assert.strictEqual((await failure(db.query('SELECT * FROM ledger;'))).code, 'TAMPERED');
        await db.close().catch(() => {});
        void data;
      });

      test('the log of another database with the same key: TAMPERED', async () => {
        const { data } = await withLiveLog();
        const other = path.join(dir, 'other.arifdb');
        const db = new Antopus({ path: other, encryptionKey: KEY });
        await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT);');
        await db.checkpoint();
        await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [1, 'theirs']);
        crash(db);
        fs.writeFileSync(file, data);
        fs.copyFileSync(other + '.wal', file + '.wal');
        assert.strictEqual((await openAndRead()).err?.code, 'TAMPERED');
      });

      test('a plain log with commits next to an encrypted file is refused; the leftover log of an encrypted database next to a new file too', async () => {
        const plain = path.join(dir, 'plain.arifdb');
        let db = new Antopus(plain);
        await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT);');
        await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [1, 'planted']);
        crash(db);
        const { data, log } = await withLiveLog();
        fs.writeFileSync(file, data);
        fs.copyFileSync(plain + '.wal', file + '.wal');
        assert.strictEqual((await openAndRead()).err?.code, 'TAMPERED');

        // ...and next to a plain database
        const other = path.join(dir, 'other-plain.arifdb');
        db = new Antopus(other);
        await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
        await db.close();
        fs.writeFileSync(other + '.wal', log);
        db = new Antopus(other);
        const stray = await failure(db.getTables());
        assert.ok(stray instanceof FormatError, String(stray));
        assert.match(stray.message, /is the log of an encrypted database/);
        await db.close();
        assert.deepStrictEqual(fs.readFileSync(other + '.wal'), log);

        const fresh = path.join(dir, 'fresh.arifdb');
        fs.writeFileSync(fresh + '.wal', log);
        for (const options of [{ path: fresh }, { path: fresh, encryptionKey: KEY }]) {
          db = new Antopus(options);
          const err = await failure(db.getTables());
          assert.ok(err instanceof FormatError || err instanceof EncryptionError, String(err));
          await db.close();
        }
        assert.deepStrictEqual(fs.readFileSync(fresh + '.wal'), log, 'the leftover log is not touched');
      });
    });
  });

  describe('crash recovery, big transactions, checkpoints, sync modes', () => {
    test('commits of a process that was killed are recovered from the encrypted log', async () => {
      const ended = await runChild(file, 'commit-then-die', '40', { ANTOPUS_TEST_KEY: KEY });
      assert.strictEqual(ended.signal, 'SIGKILL', ended.stderr);
      assert.ok(fs.statSync(file + '.wal').size > LOG_HEADER + SEALED_RECORD);
      for (const f of [file, file + '.wal']) assert.ok(!fs.readFileSync(f).includes('MARKER-ledger'), `${f} holds plaintext`);

      const db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'ledger'), 40);
      assert.deepStrictEqual((await db.query('SELECT memo FROM ledger WHERE id = ?;', [39])).rows, [{ memo: 'MARKER-ledger-39' }]);
      await db.close();
      assert.ok(!fs.existsSync(file + '.wal'));
      assert.ok(!fs.readFileSync(file).includes('MARKER-ledger'));
    });

    test('a process killed in the middle of a big transaction: its parked pages are never used', async () => {
      const ended = await runChild(file, 'die-mid-transaction', '', { ANTOPUS_TEST_KEY: KEY });
      assert.strictEqual(ended.signal, 'SIGKILL', ended.stderr);
      assert.ok(fs.statSync(file + '.wal').size > 100 * SEALED_RECORD, 'the unfinished transaction left pages in the log');
      assert.ok(!fs.readFileSync(file + '.wal').includes('MARKER-uncommitted'));

      const db = new Antopus({ path: file, encryptionKey: KEY });
      assert.deepStrictEqual((await db.query('SELECT * FROM ledger;')).rows, [{ id: 1, memo: 'MARKER-committed' }]);
      await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [2, 'after the crash']);
      await db.close();
      const again = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(again, 'ledger'), 2);
      await again.close();
    });

    test('a crash inside this process: committed work survives, the open transaction does not', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
      await db.run('INSERT INTO t (id, v) VALUES (1, ?);', ['safe']);
      await db.exec('BEGIN;');
      await db.run('INSERT INTO t (id, v) VALUES (2, ?);', ['lost']);
      crash(db);
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.deepStrictEqual((await db.query('SELECT * FROM t;')).rows, [{ id: 1, v: 'safe' }]);
      await db.close();
    });

    test('transactions bigger than the page cache spill to the log, commit and roll back', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY, bufferPoolSize: 64 });
      await db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT);');
      const body = 'x'.repeat(500);
      await db.transaction(async () => {
        for (let i = 0; i < 3000; i++) await db.run('INSERT INTO big (id, body) VALUES (?, ?);', [i, body + i]);
      });
      assert.strictEqual(await count(db, 'big'), 3000);

      await assert.rejects(
        db.transaction(async () => {
          for (let i = 3000; i < 6000; i++) await db.run('INSERT INTO big (id, body) VALUES (?, ?);', [i, body]);
          await db.run('DELETE FROM big WHERE id = ?;', [5]);
          throw new Error('undo');
        })
      );
      assert.strictEqual(await count(db, 'big'), 3000);
      assert.deepStrictEqual((await db.query('SELECT body FROM big WHERE id = ?;', [5])).rows, [{ body: body + 5 }]);
      crash(db);

      db = new Antopus({ path: file, encryptionKey: KEY, bufferPoolSize: 64 });
      assert.strictEqual(await count(db, 'big'), 3000);
      assert.deepStrictEqual((await db.query('SELECT body FROM big WHERE id = ?;', [2999])).rows, [{ body: body + 2999 }]);
      await db.close();
    });

    test('the log checkpoints by itself as it grows, and the data is all there afterwards', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);');
      const body = 'y'.repeat(1500);
      let peak = 0;
      for (let batch = 0; batch < 12; batch++) {
        await db.transaction(async () => {
          for (let i = 0; i < 500; i++) await db.run('INSERT INTO big (body) VALUES (?);', [body]);
        });
        peak = Math.max(peak, fs.statSync(file + '.wal').size);
      }
      assert.ok(peak > 8 * 1024 * 1024, 'the log grew');
      assert.ok(fs.statSync(file + '.wal').size < peak, 'and was emptied by a checkpoint along the way');
      await db.close();
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'big'), 6000);
      await db.close();
    });

    for (const mode of ['off', 'normal', 'full'] as const) {
      test(`synchronous: "${mode}"`, async () => {
        let db = new Antopus({ path: file, encryptionKey: KEY, synchronous: mode });
        await fill(db, 60);
        await db.checkpoint();
        await db.run('INSERT INTO people (id, name, email) VALUES (?, ?, ?);', [1000, 'late', 'late@example.com']);
        crash(db);
        db = new Antopus({ path: file, encryptionKey: KEY, synchronous: mode });
        assert.strictEqual(await count(db, 'people'), 61);
        await db.close();
        assert.ok(!fs.readFileSync(file).includes(MARKER));
      });
    }

    test('rollback, SQL transactions and deletes behave as without encryption', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 100);
      await db.exec('BEGIN;');
      await db.run('DELETE FROM people WHERE id < ?;', [50]);
      assert.strictEqual(await count(db, 'people'), 50);
      await db.exec('ROLLBACK;');
      assert.strictEqual(await count(db, 'people'), 100);
      await db.run('DELETE FROM people WHERE id >= ?;', [10]);
      await assert.rejects(db.run('INSERT INTO people (id, email) VALUES (?, ?);', [500, 'p3@example.com']));
      assert.strictEqual(await count(db, 'people'), 10);
      await db.close();
    });
  });

  describe('several processes', () => {
    test('two processes with the same key write the same encrypted database', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY, busyTimeout: 30000 });
      await db.exec('CREATE TABLE shared (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT, n INTEGER, note TEXT);');
      const childDone = runChild(file, 'insert', '300', { ANTOPUS_TEST_KEY: KEY });
      for (let i = 0; i < 300; i++) await db.run('INSERT INTO shared (who, n, note) VALUES (?, ?, ?);', ['parent', i, `MARKER-parent-${i}`]);
      const ended = await childDone;
      assert.strictEqual(ended.code, 0, ended.stderr);

      const rows = (await db.query('SELECT who, COUNT(*) AS n FROM shared GROUP BY who ORDER BY who;')).rows;
      assert.deepStrictEqual(rows, [{ who: 'child', n: 300 }, { who: 'parent', n: 300 }]);
      assert.strictEqual(new Set((await db.query('SELECT id FROM shared;')).rows.map(r => r.id)).size, 600, 'no id was handed out twice');
      assert.deepStrictEqual((await db.query('SELECT note FROM shared WHERE who = ? AND n = ?;', ['child', 299])).rows, [{ note: 'MARKER-child-299' }]);
      for (const f of [file, file + '.wal']) assert.ok(!fs.readFileSync(f).includes('MARKER-'), `${f} holds plaintext`);
      await db.close();

      const reopened = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(reopened, 'shared'), 600);
      await reopened.close();
      assert.ok(!fs.existsSync(file + '.wal'));
      assert.ok(!fs.existsSync(file + '.lock'));
    });

    test('a second process with the wrong key, or none, fails cleanly and damages nothing', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY, busyTimeout: 30000 });
      await db.exec('CREATE TABLE shared (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT, n INTEGER, note TEXT);');
      for (let i = 0; i < 50; i++) await db.run('INSERT INTO shared (who, n, note) VALUES (?, ?, ?);', ['parent', i, 'x']);
      const log = fs.readFileSync(file + '.wal');
      assert.ok(log.length > LOG_HEADER, 'the rows are still only in the log');

      const wrong = await runChild(file, 'insert', '5', { ANTOPUS_TEST_KEY: OTHER_KEY });
      assert.strictEqual(wrong.code, 7, wrong.stderr);
      assert.match(wrong.stderr, /^EncryptionError:WRONG_KEY:/);
      const none = await runChild(file, 'count');
      assert.strictEqual(none.code, 7, none.stderr);
      assert.match(none.stderr, /^EncryptionError:KEY_REQUIRED:/);
      assert.deepStrictEqual(fs.readFileSync(file + '.wal'), log, 'the log is exactly as it was');

      // The connection that was open all along is not disturbed, and neither is the data
      await db.run('INSERT INTO shared (who, n, note) VALUES (?, ?, ?);', ['parent', 50, 'x']);
      const right = await runChild(file, 'count', '', { ANTOPUS_TEST_KEY: KEY });
      assert.strictEqual(right.stdout, 'rows=51\n', right.stderr);
      assert.strictEqual(await count(db, 'shared'), 51);
      await db.close();
    });

    test('three processes create the same new encrypted database at once: one key block, no lost rows', async () => {
      const results = await Promise.all([1, 2, 3].map(() => runChild(file, 'create', '40', { ANTOPUS_TEST_KEY: PASSPHRASE })));
      for (const r of results) assert.strictEqual(r.code, 0, r.stderr);
      const db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.strictEqual(await count(db, 'shared'), 120);
      await db.close();
    });

    test('three processes create the same database with an automatic key at once: one key file', async () => {
      const results = await Promise.all([1, 2, 3].map(() => runChild(file, 'create', '20', { ANTOPUS_TEST_AUTO: '1' })));
      for (const r of results) assert.strictEqual(r.code, 0, r.stderr);
      const id = parsePreamble(fs.readFileSync(file), file).id;
      assert.ok(fs.existsSync(keyFilePath(id)));
      const db = new Antopus(file);
      assert.strictEqual(await count(db, 'shared'), 60);
      await db.close();
    });

    test('a process without a key meets a database another process just created encrypted: KEY_REQUIRED, no damage', async () => {
      // The plain connection is opened first, on a file that does not exist yet
      const plain = new Antopus({ path: file, busyTimeout: 30000 });
      await plain.initPromise.catch(() => {});
      const created = await runChild(file, 'create', '10', { ANTOPUS_TEST_KEY: KEY });
      // Whichever came first wins; the other must fail cleanly rather than mix the two
      if (created.code === 0) {
        const err = await failure(plain.exec('CREATE TABLE mine (id INTEGER PRIMARY KEY);'));
        assert.ok(err instanceof EncryptionError && err.code === 'KEY_REQUIRED', String(err?.stack ?? err));
        await plain.close().catch(() => {});
        const db = new Antopus({ path: file, encryptionKey: KEY });
        assert.strictEqual(await count(db, 'shared'), 10);
        await db.close();
      } else {
        assert.match(created.stderr, /^EncryptionError:NOT_ENCRYPTED:/);
        await plain.exec('CREATE TABLE mine (id INTEGER PRIMARY KEY);');
        await plain.close();
      }
    });
  });

  describe('rekey', () => {
    test('only the new key opens the file afterwards; nothing but the key block is rewritten', async () => {
      let db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 200);
      const expected = await readAll(db);
      await db.checkpoint();
      const before = fs.readFileSync(file);

      const started = Date.now();
      await db.rekey(KEY);
      const took = Date.now() - started;
      const afterRekey = fs.readFileSync(file);
      assert.deepStrictEqual(afterRekey.subarray(PREAMBLE_USED), before.subarray(PREAMBLE_USED), 'no page was rewritten');
      assert.notDeepStrictEqual(afterRekey.subarray(160, PREAMBLE_USED), before.subarray(160, PREAMBLE_USED));
      assert.deepStrictEqual(afterRekey.subarray(144, 160), before.subarray(144, 160), 'the file id stays');
      assert.ok(took < 1000, `rekey took ${took}ms`);
      // The open connection goes on working
      await db.run('INSERT INTO people (id, name, email) VALUES (?, ?, ?);', [900, 'after', 'after@example.com']);
      await db.close();

      await assertCode({ path: file, encryptionKey: PASSPHRASE }, 'WRONG_KEY');
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'people'), 201);
      await db.run('DELETE FROM people WHERE id = ?;', [900]);
      assert.deepStrictEqual(await readAll(db), expected);

      // Key to passphrase, and to another passphrase (a new salt every time)
      await db.rekey('first new passphrase');
      const salt1 = parsePreamble(fs.readFileSync(file), file).salt;
      await db.rekey('second new passphrase');
      assert.notDeepStrictEqual(parsePreamble(fs.readFileSync(file), file).salt, salt1);
      await db.close();
      await assertCode({ path: file, encryptionKey: KEY }, 'WRONG_KEY');
      await assertCode({ path: file, encryptionKey: 'first new passphrase' }, 'WRONG_KEY');
      db = new Antopus({ path: file, encryptionKey: 'second new passphrase' });
      assert.deepStrictEqual(await readAll(db), expected);
      await db.close();
    });

    test('another connection that is open keeps working through a rekey', async () => {
      const a = new Antopus({ path: file, encryptionKey: KEY });
      await fill(a, 20);
      const b = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(b, 'people'), 20);
      await a.rekey(OTHER_KEY);
      await b.run('INSERT INTO people (id, name, email) VALUES (?, ?, ?);', [500, 'b', 'b@example.com']);
      assert.strictEqual(await count(a, 'people'), 21);
      // And b can rekey in turn, although it was opened with the first key
      await b.rekey(PASSPHRASE);
      await a.close();
      await b.close();
      await assertCode({ path: file, encryptionKey: OTHER_KEY }, 'WRONG_KEY');
      const db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.strictEqual(await count(db, 'people'), 21);
      await db.close();
    });

    test('rekey of a database with an automatic key removes the key file; bad calls are refused', async () => {
      let db = new Antopus({ path: file, encryption: true });
      await fill(db, 10);
      const keyFile = keyFilePath(parsePreamble(fs.readFileSync(file), file).id);
      assert.ok(fs.existsSync(keyFile));
      assert.strictEqual((await failure(db.rekey(new Uint8Array(3)))).code, 'BAD_KEY');
      assert.strictEqual((await failure(db.rekey(''))).code, 'BAD_KEY');
      await assert.rejects(db.transaction(() => db.rekey(KEY)), /not possible inside a transaction/);
      await db.rekey(KEY);
      assert.ok(!fs.existsSync(keyFile));
      await db.close();
      await assertCode(file, 'KEY_REQUIRED');
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'people'), 10);
      await db.close();

      const plain = new Antopus(path.join(dir, 'plain.arifdb'));
      assert.strictEqual((await failure(plain.rekey(KEY))).code, 'NOT_ENCRYPTED');
      await plain.close();
    });
  });

  describe('encrypt, decrypt, compact', () => {
    test('Antopus.encrypt converts a plain file; Antopus.decrypt converts it back', async () => {
      let db = new Antopus(file);
      await fill(db, 200);
      await db.collection('notes').insert({ title: MARKER });
      const expected = await readAll(db);
      await db.close();
      assert.ok(fs.readFileSync(file).includes(MARKER));

      const sizes = await Antopus.encrypt(file, PASSPHRASE);
      assert.ok(sizes.before > 0 && sizes.after > 0);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb'], 'no temporary files are left');
      assert.deepStrictEqual({ ...inspectFile(file), block: undefined }, { state: 'v2', encrypted: true, block: undefined });
      assert.ok(!fs.readFileSync(file).includes(MARKER));
      await assertCode(file, 'KEY_REQUIRED');
      db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.deepStrictEqual(await readAll(db), expected);
      assert.strictEqual((await db.collection('notes').find({}))[0].title, MARKER);
      // Indexes and auto-increment carry on
      await assert.rejects(db.run('INSERT INTO people (id, email) VALUES (?, ?);', [999, 'p3@example.com']));
      await db.close();

      assert.strictEqual((await failure(Antopus.encrypt(file, KEY))).code, 'ALREADY_ENCRYPTED');
      const encrypted = fs.readFileSync(file);
      assert.strictEqual((await failure(Antopus.decrypt(file, 'not the passphrase'))).code, 'WRONG_KEY');
      assert.strictEqual((await failure(Antopus.decrypt(file))).code, 'KEY_REQUIRED');
      assert.deepStrictEqual(fs.readFileSync(file), encrypted, 'a failed decrypt changes nothing');
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);

      await Antopus.decrypt(file, PASSPHRASE);
      assert.deepStrictEqual(inspectFile(file), { state: 'v2', encrypted: false });
      assert.ok(fs.readFileSync(file).includes(MARKER));
      db = new Antopus(file);
      assert.deepStrictEqual(await readAll(db), expected);
      await db.close();
      assert.strictEqual((await failure(Antopus.decrypt(file, PASSPHRASE))).code, 'NOT_ENCRYPTED');
      await assert.rejects(Antopus.encrypt(path.join(dir, 'missing.arifdb'), KEY), /does not exist/);
      assert.strictEqual((await failure(Antopus.encrypt(file, new Uint8Array(2)))).code, 'BAD_KEY');
    });

    test('Antopus.encrypt without a key uses an automatic key file; decrypt removes it', async () => {
      let db = new Antopus(file);
      await fill(db, 30);
      await db.close();
      await Antopus.encrypt(file);
      const keyFile = keyFilePath(parsePreamble(fs.readFileSync(file), file).id);
      assert.ok(fs.existsSync(keyFile));
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 30);
      await db.close();
      await Antopus.decrypt(file);
      assert.ok(!fs.existsSync(keyFile));
      assert.deepStrictEqual(inspectFile(file), { state: 'v2', encrypted: false });
    });

    test('a format-v1 file is upgraded, then encrypted', async () => {
      const old = path.join(dir, 'old.db');
      fs.copyFileSync(fixture('v1-wal.fixture'), old);
      fs.copyFileSync(fixture('v1-wal.log.fixture'), old + '.wal');
      await Antopus.encrypt(old, KEY);
      assert.strictEqual(inspectFile(old).encrypted, true);
      assert.ok(fs.existsSync(old + '.v1.bak'), 'the upgrade kept its backup (plain: delete it yourself)');
      const db = new Antopus({ path: old, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'items'), 35);
      assert.deepStrictEqual((await db.query('SELECT * FROM late;')).rows, [{ id: 1, note: 'only in the log' }]);
      assert.strictEqual((await db.query('SELECT qty FROM items WHERE label = ?;', ['logged14'])).rows[0].qty, 114);
      await db.close();
      assert.ok(!fs.readFileSync(old).includes('only in the log'));

      // Opening a v1 file with a key does not silently leave it plain
      const second = path.join(dir, 'second.db');
      fs.copyFileSync(fixture('v1-basic.fixture'), second);
      await assertCode({ path: second, encryptionKey: KEY }, 'NOT_ENCRYPTED');
    });

    test('compact keeps an encrypted database encrypted, with the same key and identity', async () => {
      let db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 600);
      await db.run('DELETE FROM people WHERE id >= ?;', [50]);
      const expected = await readAll(db);
      await db.close();
      const idBefore = parsePreamble(fs.readFileSync(file), file).id;

      assert.strictEqual((await failure(Antopus.compact(file))).code, 'KEY_REQUIRED');
      assert.strictEqual((await failure(Antopus.compact(file, { encryptionKey: 'wrong one' }))).code, 'WRONG_KEY');
      const { before, after: size } = await Antopus.compact(file, { encryptionKey: PASSPHRASE });
      assert.ok(size < before / 2, `${before} -> ${size}`);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);
      assert.strictEqual(parsePreamble(fs.readFileSync(file), file).id, idBefore);
      assert.ok(!fs.readFileSync(file).includes(MARKER));
      await assertCode({ path: file, encryptionKey: 'wrong one' }, 'WRONG_KEY');
      db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      assert.deepStrictEqual(await readAll(db), expected);
      await db.close();
    });

    test('compact of a database with an automatic key needs no key and keeps its key file', async () => {
      let db = new Antopus({ path: file, encryption: true });
      await fill(db, 300);
      await db.run('DELETE FROM people WHERE id >= ?;', [20]);
      await db.close();
      const keyFile = keyFilePath(parsePreamble(fs.readFileSync(file), file).id);
      await Antopus.compact(file);
      assert.strictEqual(keyFilePath(parsePreamble(fs.readFileSync(file), file).id), keyFile);
      assert.ok(fs.existsSync(keyFile));
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 20);
      assert.strictEqual(db.about().encrypted, true);
      await db.close();
    });

    test('compact of a plain file still gives a plain file', async () => {
      let db = new Antopus(file);
      await fill(db, 100);
      await db.close();
      await Antopus.compact(file);
      assert.deepStrictEqual(inspectFile(file), { state: 'v2', encrypted: false });
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 100);
      await db.close();
    });

    test('a failed open that is never closed leaves no log behind; decrypt then gives a file that opens', async () => {
      let db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 20);
      await db.close();
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);

      // Wrong key, and the app never calls close()
      const wrong = new Antopus({ path: file, encryptionKey: 'not the passphrase' });
      assert.strictEqual((await failure(wrong.initPromise)).code, 'WRONG_KEY');
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb'], 'the failed open released its log, lock and registration');
      // Queries on it still report why it did not open, and close() is harmless
      assert.strictEqual((await failure(wrong.getTables())).code, 'WRONG_KEY');

      await Antopus.decrypt(file, PASSPHRASE);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 20);
      await db.close();
      await wrong.close();
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);

      // Missing key: the same
      await Antopus.encrypt(file, KEY);
      const none = new Antopus(file);
      assert.strictEqual((await failure(none.initPromise)).code, 'KEY_REQUIRED');
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);
    });

    test('a failed open never deletes a log that holds records or that an open connection uses', async () => {
      const db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 10);
      await db.run('INSERT INTO people (id, email) VALUES (?, ?);', [5000, 'live@example.com']);
      const before = fs.readFileSync(file + '.wal');
      assert.ok(before.length > LOG_HEADER, 'the open connection has commits in the log');
      const wrong = new Antopus({ path: file, encryptionKey: OTHER_KEY });
      assert.strictEqual((await failure(wrong.initPromise)).code, 'WRONG_KEY');
      assert.ok(fs.existsSync(file + '.wal'));
      assert.deepStrictEqual(fs.readFileSync(file + '.wal'), before);
      // The open connection goes on as before
      assert.strictEqual(await count(db, 'people'), 11);
      await db.close();

      // A log with commits of a crashed process: kept by a failed open, recovered by the right key
      const writer = new Antopus({ path: file, encryptionKey: KEY });
      await writer.run('INSERT INTO people (id, email) VALUES (?, ?);', [5001, 'crashed@example.com']);
      crash(writer);
      const kept = fs.readFileSync(file + '.wal');
      assert.ok(kept.length > LOG_HEADER);
      const wrong2 = new Antopus({ path: file, encryptionKey: OTHER_KEY });
      await failure(wrong2.initPromise);
      assert.deepStrictEqual(fs.readFileSync(file + '.wal'), kept);
      const right = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(right, 'people'), 12);
      await right.close();
    });

    test('encrypt and decrypt handle an empty leftover log of the other kind', async () => {
      // The sealed (empty) log of an encrypted database next to a plain file
      const sealedLog = Buffer.alloc(LOG_HEADER);
      sealedLog.write('ANTWAL2E', 0, 'latin1');
      let db = new Antopus(file);
      await fill(db, 15);
      await db.close();
      fs.writeFileSync(file + '.wal', sealedLog);
      // Opening refuses it (it cannot tell where it came from); as it holds no record and
      // nobody uses it, the failed open removes it like its own
      db = new Antopus(file);
      assert.ok((await failure(db.getTables())) instanceof FormatError);
      assert.ok(!fs.existsSync(file + '.wal'));
      await db.close();
      // encrypt knows nothing can be in it
      fs.writeFileSync(file + '.wal', sealedLog);
      await Antopus.encrypt(file, KEY);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);

      // The plain (empty) log next to an encrypted file, then decrypt
      const plainLog = Buffer.alloc(LOG_HEADER);
      plainLog.write('ANTWAL02', 0, 'latin1');
      fs.writeFileSync(file + '.wal', plainLog);
      await Antopus.decrypt(file, KEY);
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);
      // And a sealed empty log left next to the now plain file before decrypt is run again
      fs.writeFileSync(file + '.wal', sealedLog);
      await Antopus.encrypt(file, KEY);
      fs.writeFileSync(file + '.wal', sealedLog);
      await Antopus.decrypt(file, KEY);
      db = new Antopus(file);
      assert.strictEqual(await count(db, 'people'), 15);
      await db.close();
      assert.deepStrictEqual(fs.readdirSync(dir), ['app.arifdb']);
    });
  });

  describe('command line', () => {
    function runCli(args: string[], env: Record<string, string> = {}, untilOutput?: RegExp): Promise<{ code: number | null; out: string; err: string }> {
      return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, ['--import', 'tsx', cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ANTOPUS_KEY: '', ...env } });
        let out = '';
        let err = '';
        proc.stdout.on('data', d => {
          out += d;
          if (untilOutput?.test(out)) proc.kill('SIGINT');
        });
        proc.stderr.on('data', d => (err += d));
        proc.on('error', reject);
        proc.on('exit', code => resolve({ code, out, err }));
        setTimeout(() => proc.kill('SIGKILL'), 20000).unref();
      });
    }
    const port = () => String(20000 + Math.floor(Math.random() * 30000));

    test('studio on an encrypted file: KEY_REQUIRED text without a key, starts with --key or ANTOPUS_KEY', async () => {
      const db = new Antopus({ path: file, encryptionKey: PASSPHRASE });
      await fill(db, 5);
      await db.close();

      // Since 0.3.0 the Studio starts locked without a key and its page asks for it (step 8);
      // the KEY_REQUIRED text still says what is missing
      const running = /Antopus Studio is running at/;
      const none = await runCli(['studio', file, '--port', port()], {}, running);
      assert.match(none.out, running, none.err);
      assert.match(none.err, /is encrypted and no key was given \[KEY_REQUIRED\]/);
      assert.ok(!none.err.includes('    at '), 'no stack trace for a missing key');

      const wrong = await runCli(['studio', file, '--port', port(), '--key', 'nope']);
      assert.strictEqual(wrong.code, 1);
      assert.match(wrong.err, /\[WRONG_KEY\]/);
      assert.ok(!wrong.err.includes('nope'));

      const withFlag = await runCli(['studio', file, '--port', port(), '--key', PASSPHRASE], {}, running);
      assert.match(withFlag.out, running, withFlag.err);
      const withEnv = await runCli([file, '--port', port()], { ANTOPUS_KEY: PASSPHRASE }, running);
      assert.match(withEnv.out, running, withEnv.err);
      assert.ok(!withFlag.out.includes(PASSPHRASE) && !withEnv.out.includes(PASSPHRASE), 'the key is never printed');
    });

    test('compact with --key', async () => {
      let db = new Antopus({ path: file, encryptionKey: KEY });
      await fill(db, 300);
      await db.run('DELETE FROM people WHERE id >= ?;', [10]);
      await db.close();
      const none = await runCli(['compact', file]);
      assert.strictEqual(none.code, 1);
      assert.match(none.err, /\[KEY_REQUIRED\]/);
      const done = await runCli(['compact', file, `--key=${KEY}`]);
      assert.strictEqual(done.code, 0, done.err);
      db = new Antopus({ path: file, encryptionKey: KEY });
      assert.strictEqual(await count(db, 'people'), 10);
      await db.close();
    });
  });
});

describe('Page cipher', () => {
  const fileId = crypto.randomBytes(16);
  const dataKey = crypto.randomBytes(32);
  const page = crypto.randomBytes(PAGE_SIZE);

  test('seals and opens a page; the sealed form is nonce + ciphertext + tag', () => {
    const cipher = databaseCipher(dataKey, fileId);
    const block = Buffer.alloc(SEALED_PAGE_SIZE);
    cipher.seal(7, page, block);
    assert.deepStrictEqual(Buffer.from(cipher.open(7, block)!), page);
    assert.ok(!block.subarray(12, 12 + PAGE_SIZE).equals(page));
    // A second cipher from the same key and file id reads it (another process)
    assert.deepStrictEqual(Buffer.from(databaseCipher(dataKey, fileId).open(7, block)!), page);
  });

  test('every seal draws a new nonce (10 000 seals of one page, no repeat)', () => {
    const cipher = databaseCipher(dataKey, fileId);
    const block = Buffer.alloc(SEALED_PAGE_SIZE);
    const seen = new Set<string>();
    for (let i = 0; i < 10000; i++) {
      cipher.seal(1, page, block);
      seen.add(block.toString('hex', 0, 12));
    }
    assert.strictEqual(seen.size, 10000);
  });

  test('a sealed page opens only as the same page, of the same file, job, transaction and key', () => {
    const cipher = databaseCipher(dataKey, fileId);
    const block = Buffer.alloc(SEALED_PAGE_SIZE);
    cipher.seal(7, page, block, 0, 3);
    assert.ok(cipher.open(7, block, 0, 3));
    assert.strictEqual(cipher.open(8, block, 0, 3), null, 'another page number');
    assert.strictEqual(cipher.open(7, block, 0, 4), null, 'another transaction');
    assert.strictEqual(databaseCipher(dataKey, crypto.randomBytes(16)).open(7, block, 0, 3), null, 'another file');
    assert.strictEqual(databaseCipher(crypto.randomBytes(32), fileId).open(7, block, 0, 3), null, 'another key');
    const root = crypto.randomBytes(32);
    const asFile = new PageCipher(root, fileId, 1);
    const asLog = new PageCipher(root, fileId, 2);
    asFile.seal(7, page, block);
    assert.strictEqual(asLog.open(7, block), null, 'the same key used for the other job');
  });

  test('any single changed bit makes the page unreadable (never partly readable)', () => {
    const cipher = databaseCipher(dataKey, fileId);
    const block = Buffer.alloc(SEALED_PAGE_SIZE);
    cipher.seal(2, page, block);
    for (let at = 0; at < SEALED_PAGE_SIZE; at += 37) {
      const damaged = Buffer.from(block);
      damaged[at] ^= 1 << at % 8;
      assert.strictEqual(cipher.open(2, damaged), null, `byte ${at}`);
    }
    assert.strictEqual(cipher.open(2, Buffer.alloc(SEALED_PAGE_SIZE)), null, 'an all-zero block is not a page');
  });

  test('pages have different keys: equal pages at two positions share no ciphertext', () => {
    const cipher = databaseCipher(dataKey, fileId);
    const a = Buffer.alloc(SEALED_PAGE_SIZE);
    const b = Buffer.alloc(SEALED_PAGE_SIZE);
    cipher.seal(1, page, a);
    cipher.seal(2, page, b);
    // Force the same nonce: with one key for all pages the ciphertexts would now be equal
    a.copy(b, 0, 0, 12);
    const again = Buffer.alloc(SEALED_PAGE_SIZE);
    const forced = crypto.createCipheriv('aes-256-gcm', (cipher as any).keyFor(2), a.subarray(0, 12));
    forced.update(page).copy(again, 12);
    assert.ok(!again.subarray(12, 12 + PAGE_SIZE).equals(a.subarray(12, 12 + PAGE_SIZE)));
  });
});
