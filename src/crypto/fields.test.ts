// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, after } from 'node:test';
import assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EncryptionError, FieldKeys, blindIndex, decryptValue, encryptValue, hashPassword, isEncryptedValue, isPasswordHash, verifyPassword } from '../index.js';
import { DUMMY_PASSWORD_HASH } from './fields.js';
import { checkScryptParams, createKeyFile, deriveKey, keyFilePath, readKeyFile, removeKeyFile, stretch } from './keys.js';
import { SIGNATURE, keyInfo } from '../identity.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-fields-home-'));
process.env.ANTOPUS_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const keys = new FieldKeys(crypto.randomBytes(32));
const ctx = { table: 'User', column: 'phone' };
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof EncryptionError, String(err));
    return err.code;
  }
  return 'no error';
};

describe('Field encryption', () => {
  test('round trip, for empty, long and non-ASCII text', () => {
    for (const value of ['', '+91 98765 43210', 'ünïcödé 🐙 text', 'x'.repeat(100000)]) {
      const stored = encryptValue(keys, value, ctx);
      assert.ok(isEncryptedValue(stored));
      assert.match(stored, /^antf1:[A-Za-z0-9+/]+=*$/);
      assert.strictEqual(decryptValue(keys, stored, ctx), value);
      if (value.length > 3) assert.ok(!stored.includes(value) && !Buffer.from(stored.slice(6), 'base64').includes(value));
    }
    assert.strictEqual(isEncryptedValue('plain'), false);
    assert.strictEqual(isEncryptedValue(null), false);
  });

  test('the same value encrypts differently every time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(encryptValue(keys, 'same value', ctx));
    assert.strictEqual(seen.size, 500);
    // and not just in the nonce: the ciphertext bytes differ too
    const [a, b] = [...seen].slice(0, 2).map(s => Buffer.from(s.slice(6), 'base64'));
    assert.ok(!a.subarray(12).equals(b.subarray(12)));
  });

  test('a value only opens in its own column, with its own key', () => {
    const stored = encryptValue(keys, 'secret', ctx);
    assert.strictEqual(code(() => decryptValue(keys, stored, { table: 'User', column: 'email' })), 'TAMPERED');
    assert.strictEqual(code(() => decryptValue(keys, stored, { table: 'Admin', column: 'phone' })), 'TAMPERED');
    assert.strictEqual(code(() => decryptValue(new FieldKeys(crypto.randomBytes(32)), stored, ctx)), 'TAMPERED');
    // Table and column are not simply glued together
    const glued = encryptValue(keys, 'secret', { table: 'ab', column: 'c' });
    assert.strictEqual(code(() => decryptValue(keys, glued, { table: 'a', column: 'bc' })), 'TAMPERED');
  });

  test('changed, cut, plain or foreign values are TAMPERED; a newer envelope is UNSUPPORTED', () => {
    const stored = encryptValue(keys, 'a secret that is long enough', ctx);
    const raw = Buffer.from(stored.slice(6), 'base64');
    for (let at = 0; at < raw.length; at++) {
      const damaged = Buffer.from(raw);
      damaged[at] ^= 0x04;
      assert.strictEqual(code(() => decryptValue(keys, 'antf1:' + damaged.toString('base64'), ctx)), 'TAMPERED', `byte ${at}`);
    }
    for (const bad of ['antf1:', 'antf1:AAAA', 'antf1:' + raw.subarray(0, 20).toString('base64'), 'antf1:not base64 !!', stored.slice(0, -8), stored + 'AAAA', 'a secret that is long enough', '', 'antf:x']) {
      assert.strictEqual(code(() => decryptValue(keys, bad, ctx)), 'TAMPERED', bad.slice(0, 20));
    }
    assert.strictEqual(code(() => decryptValue(keys, null as any, ctx)), 'TAMPERED');
    assert.strictEqual(code(() => decryptValue(keys, 'antf2:' + stored.slice(6), ctx)), 'UNSUPPORTED');
    // The message says where, never what
    try {
      decryptValue(keys, 'plain text that should not be echoed', ctx);
    } catch (err: any) {
      assert.match(err.message, /User\.phone/);
      assert.ok(!err.message.includes('echoed'));
    }
  });

  test('only text is encrypted; the key must be 32 bytes; the column must be named', () => {
    assert.strictEqual(code(() => encryptValue(keys, 42 as any, ctx)), 'BAD_KEY');
    assert.strictEqual(code(() => new FieldKeys(crypto.randomBytes(16))), 'BAD_KEY');
    assert.strictEqual(code(() => new FieldKeys('k'.repeat(32) as any)), 'BAD_KEY');
    assert.strictEqual(code(() => encryptValue(keys, 'x', {} as any)), 'BAD_KEY');
    assert.strictEqual(code(() => encryptValue(keys, 'x', { table: 'a\0b', column: 'c' })), 'BAD_KEY');
  });

  test('blind index: same value gives the same fingerprint; another value, column or key gives another', () => {
    const a = blindIndex(keys, 'ada@example.com', ctx);
    assert.strictEqual(a, blindIndex(keys, 'ada@example.com', ctx));
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notStrictEqual(a, blindIndex(keys, 'Ada@example.com', ctx));
    assert.notStrictEqual(a, blindIndex(keys, 'ada@example.com', { table: 'User', column: 'email2' }));
    assert.notStrictEqual(a, blindIndex(new FieldKeys(crypto.randomBytes(32)), 'ada@example.com', ctx));
    assert.notStrictEqual(blindIndex(keys, 'bc', { table: 'T', column: 'a' }), blindIndex(keys, 'c', { table: 'T', column: 'ab' }));
    assert.strictEqual(code(() => blindIndex(keys, 5 as any, ctx)), 'BAD_KEY');
    // The fingerprint is not the encryption of the value, and tells nothing of its length
    assert.strictEqual(blindIndex(keys, 'x'.repeat(5000), ctx).length, 43);
  });

  test('the key check recognises the key and nothing else', () => {
    const root = crypto.randomBytes(32);
    const one = new FieldKeys(root);
    assert.ok(new FieldKeys(root).matches(one.check()));
    assert.ok(!new FieldKeys(crypto.randomBytes(32)).matches(one.check()));
    assert.ok(!one.matches(''));
    assert.ok(!one.matches(undefined as any));
  });

  test('every job has its own key, and every key is tied to the signature', () => {
    const root = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16);
    const jobs = ['db-pages/v1', 'log-pages/v1', 'log-commit/v1', 'preamble-check/v1', 'wrap-data-key/v1', 'field-root/v1', 'field-encrypt/v1', 'field-blind-index/v1', 'field-key-check/v1'];
    const derived = jobs.map(job => deriveKey(root, salt, job).toString('hex'));
    assert.strictEqual(new Set(derived).size, jobs.length);
    assert.ok(keyInfo('db-pages/v1').includes(SIGNATURE));
    // What deriveKey gives is HKDF-SHA256 with that info string, nothing home-made
    assert.strictEqual(derived[0], Buffer.from(crypto.hkdfSync('sha256', root, salt, keyInfo('db-pages/v1'), 32)).toString('hex'));
    assert.notStrictEqual(deriveKey(root, crypto.randomBytes(16), 'db-pages/v1').toString('hex'), derived[0]);
  });
});

describe('Password hashing', () => {
  test('hash and verify; the hash holds its settings and a random salt', async () => {
    const stored = await hashPassword('correct horse');
    assert.match(stored, /^\$scrypt\$ln=15,r=8,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    assert.ok(isPasswordHash(stored));
    assert.ok(!stored.includes('correct'));
    assert.strictEqual(await verifyPassword(stored, 'correct horse'), true);
    assert.strictEqual(await verifyPassword(stored, 'correct horsf'), false);
    assert.strictEqual(await verifyPassword(stored, ''), false);
    assert.notStrictEqual(await hashPassword('correct horse'), stored, 'a new salt every time');
  });

  test('the same password typed in another Unicode form verifies', async () => {
    const stored = await hashPassword('café');
    assert.strictEqual(await verifyPassword(stored, 'café'), true);
  });

  test('stored values that are not hashes, or ask for absurd work, verify as false without throwing', async () => {
    const good = await hashPassword('pw', { logN: 10, r: 8, p: 1 });
    assert.strictEqual(await verifyPassword(good, 'pw'), true);
    const started = Date.now();
    for (const bad of ['', 'pw', '$scrypt$', good.replace('ln=10', 'ln=31'), good.replace('ln=10', 'ln=2'), good.replace('r=8', 'r=99'), good.replace('p=1', 'p=64'), good.slice(0, -1), good + 'A', null, undefined, 7, {}]) {
      assert.strictEqual(await verifyPassword(bad as any, 'pw'), false, String(bad));
    }
    assert.ok(Date.now() - started < 3000);
    assert.strictEqual(await verifyPassword(DUMMY_PASSWORD_HASH, 'anything'), false);
    assert.strictEqual(await verifyPassword(good, 'x'.repeat(5000)), false);
  });

  test('empty, too long and non-string passwords are refused', async () => {
    for (const bad of ['', 'x'.repeat(1025), 5, null]) {
      await assert.rejects(hashPassword(bad as any), (err: any) => err instanceof EncryptionError && err.code === 'BAD_KEY');
    }
  });
});

describe('Keys and key files', () => {
  test('a passphrase is stretched with scrypt, the salt matters, absurd settings are refused', async () => {
    const salt = crypto.randomBytes(32);
    const key = await stretch('pass phrase', salt, { logN: 12, r: 8, p: 1 });
    assert.strictEqual(key.length, 32);
    assert.deepStrictEqual(key, crypto.scryptSync('pass phrase', salt, 32, { N: 4096, r: 8, p: 1 }));
    assert.notDeepStrictEqual(await stretch('pass phrase', crypto.randomBytes(32), { logN: 12, r: 8, p: 1 }), key);
    for (const bad of [{ logN: 31, r: 8, p: 1 }, { logN: 15, r: 0, p: 1 }, { logN: 20, r: 32, p: 1 }, { logN: 5, r: 8, p: 1 }, { logN: 15.5, r: 8, p: 1 }, { logN: 15, r: 8, p: 100 }]) {
      assert.throws(() => checkScryptParams(bad, 'test'), (err: any) => err.code === 'UNSUPPORTED');
    }
    checkScryptParams({ logN: 15, r: 8, p: 1 }, 'test');
  });

  test('a key file is created once, for the owner only, and read back', () => {
    const id = crypto.randomBytes(16).toString('hex');
    const key = crypto.randomBytes(32);
    assert.strictEqual(readKeyFile(id), null);
    const file = createKeyFile(id, key);
    assert.strictEqual(file, keyFilePath(id));
    assert.ok(file.startsWith(home), 'under ANTOPUS_HOME');
    assert.deepStrictEqual(readKeyFile(id), key);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    // Never replaced
    assert.throws(() => createKeyFile(id, crypto.randomBytes(32)), (err: any) => err.code === 'KEY_FILE');
    assert.deepStrictEqual(readKeyFile(id), key);
    removeKeyFile(id);
    assert.strictEqual(readKeyFile(id), null);
  });

  test('an id from a file can never name a path outside the key folder', () => {
    for (const bad of ['../../etc/passwd', '..', 'a/b', 'A'.repeat(32), 'abc', '', `${'a'.repeat(31)}/`]) {
      assert.throws(() => keyFilePath(bad), (err: any) => err.code === 'KEY_FILE');
      assert.throws(() => readKeyFile(bad), (err: any) => err.code === 'KEY_FILE');
    }
  });
});
