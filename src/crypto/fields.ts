// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import { SIGNATURE_HASH, sameBytes } from '../identity.js';
import { EncryptionError } from './errors.js';
import { ScryptParams, deriveKey, wipe } from './keys.js';

/**
 * Encryption of single values (the second layer, independent of whole-database encryption):
 * a column whose values are encrypted one by one, an optional "blind index" so equal values can
 * still be found, and password hashing.
 *
 * What each gives, honestly:
 * - encryptValue: the value cannot be read or changed without the field key, and a ciphertext
 *   moved to another column or table does not decrypt. Equal values give different ciphertexts.
 *   The length of a value is visible (ciphertext length = value length + a constant).
 * - blindIndex: a keyed fingerprint. Whoever sees the stored fingerprints (without the key)
 *   learns which rows hold EQUAL values and how often each value occurs, nothing more. Use it
 *   only where exact-match lookup is needed.
 * - hashPassword: one-way; the password cannot be recovered, only checked.
 */

const NONCE_SIZE = 12;
const TAG_SIZE = 16;
/** Envelope of an encrypted value: this prefix (it carries the format version), then base64 of nonce + ciphertext + tag */
const ENVELOPE_V1 = 'antf1:';
const ENVELOPE_ANY = /^antf(\d+):/;
/** Values longer than this are refused instead of encrypted (16 MB of text) */
const MAX_VALUE_BYTES = 16 * 1024 * 1024;

/** Which column a value belongs to. Part of what is authenticated: a ciphertext only opens in its own column. */
export interface FieldContext {
  table: string;
  column: string;
}

function contextBytes(label: string, ctx: FieldContext): Buffer {
  if (typeof ctx?.table !== 'string' || typeof ctx?.column !== 'string' || ctx.table.includes('\0') || ctx.column.includes('\0')) {
    throw new EncryptionError('BAD_KEY', 'Field encryption needs the table and column the value belongs to');
  }
  return Buffer.from(`${label}\0${ctx.table}\0${ctx.column}`, 'utf8');
}

/**
 * The keys of the field layer, all derived from one root key (32 bytes): one for encrypting
 * values, one for blind indexes, one to recognise the root key again. Never the same key for two
 * of these.
 */
export class FieldKeys {
  private encryptRoot: Buffer;
  private indexRoot: Buffer;
  private checkKey: Buffer;
  private columnKeys = new Map<string, Buffer>();

  constructor(root: Uint8Array) {
    if (!(root instanceof Uint8Array) || root.byteLength !== 32) throw new EncryptionError('BAD_KEY', 'The field key must be 32 bytes');
    this.encryptRoot = deriveKey(root, SIGNATURE_HASH, 'field-encrypt/v1');
    this.indexRoot = deriveKey(root, SIGNATURE_HASH, 'field-blind-index/v1');
    this.checkKey = deriveKey(root, SIGNATURE_HASH, 'field-key-check/v1');
  }

  /** @internal Every column has its own encryption key, so random nonces are only shared within one column */
  encryptionKey(ctx: FieldContext): Buffer {
    const id = `${ctx.table}\0${ctx.column}`;
    let key = this.columnKeys.get(id);
    if (!key) {
      key = crypto.createHmac('sha256', this.encryptRoot).update(contextBytes('antopus-field-key/1', ctx)).digest();
      this.columnKeys.set(id, key);
    }
    return key;
  }

  /** @internal */
  indexKey(): Buffer {
    return this.indexRoot;
  }

  /**
   * A short public value that is the same for the same root key and tells nothing about it.
   * Stored next to the data so a wrong field key is reported as such, not as damaged values.
   */
  check(): string {
    return crypto.createHmac('sha256', this.checkKey).update('antopus-field-key-check/1').digest('base64');
  }

  /** Whether a stored check value was made with this root key */
  matches(check: string): boolean {
    return typeof check === 'string' && sameBytes(Buffer.from(this.check()), Buffer.from(check));
  }

  destroy(): void {
    wipe(this.encryptRoot, this.indexRoot, this.checkKey, ...this.columnKeys.values());
    this.columnKeys.clear();
  }
}

/**
 * Encrypt one value (AES-256-GCM, a fresh random nonce every time, so the same value never gives
 * the same ciphertext twice). The result is text and can be stored in any TEXT column.
 */
export function encryptValue(keys: FieldKeys, value: string, ctx: FieldContext): string {
  if (typeof value !== 'string') throw new EncryptionError('BAD_KEY', `Only text can be encrypted (${ctx.table}.${ctx.column}); turn other values into text first`);
  const plain = Buffer.from(value, 'utf8');
  if (plain.byteLength > MAX_VALUE_BYTES) throw new EncryptionError('BAD_KEY', `The value for ${ctx.table}.${ctx.column} is too large to encrypt (over ${MAX_VALUE_BYTES} bytes)`);
  const nonce = crypto.randomBytes(NONCE_SIZE);
  const cipher = crypto.createCipheriv('aes-256-gcm', keys.encryptionKey(ctx), nonce);
  cipher.setAAD(contextBytes('antopus-field/1', ctx));
  const body = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return ENVELOPE_V1 + body.toString('base64');
}

/** Whether a stored value looks like the output of encryptValue (any format version) */
export function isEncryptedValue(stored: unknown): stored is string {
  return typeof stored === 'string' && ENVELOPE_ANY.test(stored);
}

/**
 * Decrypt a value made by encryptValue for the same column. Anything else (plain text, another
 * column's ciphertext, a changed or cut value, another key) is an EncryptionError with code
 * TAMPERED; the message never contains the stored bytes.
 */
export function decryptValue(keys: FieldKeys, stored: string, ctx: FieldContext): string {
  const where = `${ctx.table}.${ctx.column}`;
  const version = typeof stored === 'string' ? ENVELOPE_ANY.exec(stored) : null;
  if (!version) throw new EncryptionError('TAMPERED', `The stored value of ${where} is not an encrypted value (it was written without encryption, or changed)`);
  if (!stored.startsWith(ENVELOPE_V1)) throw new EncryptionError('UNSUPPORTED', `The value of ${where} was encrypted by a newer Antopus (field format ${version[1]}). Update the package to read it`);
  const text = stored.slice(ENVELOPE_V1.length);
  const body = /^[A-Za-z0-9+/]*={0,2}$/.test(text) ? Buffer.from(text, 'base64') : Buffer.alloc(0);
  if (body.byteLength >= NONCE_SIZE + TAG_SIZE) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', keys.encryptionKey(ctx), body.subarray(0, NONCE_SIZE), { authTagLength: TAG_SIZE });
      decipher.setAAD(contextBytes('antopus-field/1', ctx));
      decipher.setAuthTag(body.subarray(body.byteLength - TAG_SIZE));
      const plain = Buffer.concat([decipher.update(body.subarray(NONCE_SIZE, body.byteLength - TAG_SIZE)), decipher.final()]);
      return plain.toString('utf8');
    } catch {}
  }
  throw new EncryptionError('TAMPERED', `The encrypted value of ${where} failed its integrity check: it was changed, belongs to another column, or was written with another field key`);
}

/**
 * A keyed fingerprint of a value (HMAC-SHA256), the same every time for the same value, column
 * and key: store it in an indexed column to find rows by exact match without storing the value.
 */
export function blindIndex(keys: FieldKeys, value: string, ctx: FieldContext): string {
  if (typeof value !== 'string') throw new EncryptionError('BAD_KEY', `Only text can be looked up through a blind index (${ctx.table}.${ctx.column})`);
  return crypto.createHmac('sha256', keys.indexKey()).update(contextBytes('antopus-blind-index/1', ctx)).update('\0').update(value, 'utf8').digest('base64url');
}

// ---------- Passwords ----------

/** Cost of new password hashes: scrypt N = 2^15, r = 8, p = 1 (about 32 MB and 0.1 s per check) */
const PASSWORD_COST: ScryptParams = { logN: 15, r: 8, p: 1 };
const PASSWORD_SALT_BYTES = 16;
const PASSWORD_HASH_BYTES = 32;
const PASSWORD_MAX_CHARS = 1024;
const PASSWORD_FORMAT = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

function scrypt(password: string, salt: Buffer, cost: ScryptParams): Promise<Buffer> {
  const N = 2 ** cost.logN;
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(password.normalize('NFKC'), 'utf8'), salt, PASSWORD_HASH_BYTES, { N, r: cost.r, p: cost.p, maxmem: 128 * N * cost.r + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

/**
 * Hash a password for storage: scrypt with a random salt. The result is one line of text that
 * holds the settings, the salt and the hash: `$scrypt$ln=15,r=8,p=1$<salt>$<hash>`.
 */
export async function hashPassword(password: string, cost: ScryptParams = PASSWORD_COST): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) throw new EncryptionError('BAD_KEY', 'A password must be a non-empty string');
  if (password.length > PASSWORD_MAX_CHARS) throw new EncryptionError('BAD_KEY', `A password can be at most ${PASSWORD_MAX_CHARS} characters`);
  const salt = crypto.randomBytes(PASSWORD_SALT_BYTES);
  const hash = await scrypt(password, salt, cost);
  const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
  return `$scrypt$ln=${cost.logN},r=${cost.r},p=${cost.p}$${b64(salt)}$${b64(hash)}`;
}

/** Whether a stored value is a password hash made by hashPassword */
export function isPasswordHash(stored: unknown): stored is string {
  return typeof stored === 'string' && PASSWORD_FORMAT.test(stored);
}

/**
 * Check a password against a stored hash. Never throws for a wrong password or a stored value
 * that is not a hash: the answer is then false. The comparison takes the same time wherever the
 * hashes differ.
 */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_MAX_CHARS) return false;
  const m = typeof stored === 'string' ? PASSWORD_FORMAT.exec(stored) : null;
  if (!m) return false;
  const cost = { logN: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  // The stored line is data: never let it ask for unbounded memory or time
  if (cost.logN < 10 || cost.logN > 20 || cost.r < 1 || cost.r > 16 || cost.p < 1 || cost.p > 4 || 128 * 2 ** cost.logN * cost.r > 256 * 1024 * 1024) return false;
  const expected = Buffer.from(m[5], 'base64');
  let actual: Buffer;
  try {
    actual = await scrypt(password, Buffer.from(m[4], 'base64'), cost);
  } catch {
    return false;
  }
  return sameBytes(actual, expected);
}

/**
 * A hash no password matches, for spending the same time when there is no record to check
 * against (so a caller cannot tell "unknown user" from "wrong password" by timing).
 */
export const DUMMY_PASSWORD_HASH = `$scrypt$ln=${PASSWORD_COST.logN},r=${PASSWORD_COST.r},p=${PASSWORD_COST.p}$${'A'.repeat(22)}$${'A'.repeat(43)}`;
