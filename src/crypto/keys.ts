// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { keyInfo } from '../identity.js';
import { defaultDataDir } from '../paths.js';
import { EncryptionError } from './errors.js';

/**
 * A key as the app gives it:
 * - a Uint8Array of exactly 32 bytes: used as the key
 * - a string of 64 hex characters, or the base64 (or base64url) form of 32 bytes: decoded and
 *   used as the key
 * - any other string: a passphrase, stretched with scrypt and a random salt kept in the file
 */
export type KeyInput = string | Uint8Array;

/** A key after it has been recognised: ready-to-use bytes, or a passphrase still to be stretched */
export type ParsedKey = { kind: 'raw'; key: Buffer } | { kind: 'passphrase'; text: string };

export const KEY_BYTES = 32;

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=?$/;
const BASE64URL_KEY = /^[A-Za-z0-9_-]{43}=?$/;

/**
 * Recognise a key. Errors name the option, never the value.
 * @param option the option the key came from, for error messages
 */
export function parseKey(input: unknown, option = 'encryptionKey'): ParsedKey {
  if (input instanceof Uint8Array) {
    if (input.byteLength !== KEY_BYTES) {
      throw new EncryptionError('BAD_KEY', `${option}: a key given as bytes must be exactly ${KEY_BYTES} bytes long (got ${input.byteLength})`);
    }
    return { kind: 'raw', key: Buffer.from(input) };
  }
  if (typeof input !== 'string') {
    throw new EncryptionError('BAD_KEY', `${option} must be a string (a key in hex or base64, or a passphrase) or a Uint8Array of ${KEY_BYTES} bytes`);
  }
  if (HEX_KEY.test(input)) return { kind: 'raw', key: Buffer.from(input, 'hex') };
  if (BASE64_KEY.test(input) || BASE64URL_KEY.test(input)) {
    const bytes = Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (bytes.byteLength === KEY_BYTES) return { kind: 'raw', key: bytes };
  }
  if (input.length === 0) throw new EncryptionError('BAD_KEY', `${option} is empty`);
  if (input.length > 4096) throw new EncryptionError('BAD_KEY', `${option}: a passphrase can be at most 4096 characters`);
  // The same passphrase typed on another keyboard or system must give the same key
  return { kind: 'passphrase', text: input.normalize('NFKC') };
}

/** scrypt cost settings, as stored in files: N = 2^logN */
export interface ScryptParams {
  logN: number;
  r: number;
  p: number;
}

/** Cost used for new passphrase keys: N = 2^15, r = 8, p = 1 (about 32 MB and 0.1 s) */
export const SCRYPT_DEFAULT: ScryptParams = { logN: 15, r: 8, p: 1 };
/** Most scrypt work (N * r * p) a file may ask for: 16 times the default, about 2 s */
const MAX_SCRYPT_WORK = 2 ** 22;

/**
 * Settings read from a file are outside input: refuse anything that would make opening the file
 * take unbounded memory or time (and anything too weak to have been written by this code).
 */
export function checkScryptParams(params: ScryptParams, where: string): void {
  const { logN, r, p } = params;
  const ok = Number.isInteger(logN) && logN >= 10 && logN <= 20 && Number.isInteger(r) && r >= 1 && r <= 32 && Number.isInteger(p) && p >= 1 && p <= 16 &&
    128 * 2 ** logN * r <= 256 * 1024 * 1024 &&
    // Total work N * r * p at most 16 times the default (2^18): a file with hostile settings
    // could otherwise make each open attempt take about 17 s of CPU (2^25)
    2 ** logN * r * p <= MAX_SCRYPT_WORK;
  if (!ok) throw new EncryptionError('UNSUPPORTED', `${where}: the stored passphrase settings (scrypt 2^${logN}, r=${r}, p=${p}) are outside what this version accepts`);
}

/** Stretch a passphrase into 32 key bytes (off the main thread) */
export function stretch(passphrase: string, salt: Uint8Array, params: ScryptParams = SCRYPT_DEFAULT): Promise<Buffer> {
  const N = 2 ** params.logN;
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(passphrase, 'utf8'), salt, KEY_BYTES, { N, r: params.r, p: params.p, maxmem: 128 * N * params.r + 1024 * 1024 }, (err, key) => {
      if (err) reject(new EncryptionError('BAD_KEY', `The passphrase could not be stretched (${err.message})`));
      else resolve(key);
    });
  });
}

/**
 * A key for one job, derived from another key with HKDF-SHA256. The info string always carries
 * the Antopus signature and the job name, so no key is ever used for two jobs.
 * @param salt ties the derived key to one database (its file id)
 */
export function deriveKey(from: Uint8Array, salt: Uint8Array, job: string, length = KEY_BYTES): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', from, salt, keyInfo(job), length));
}

/** Overwrite key bytes that are no longer needed (best effort: JavaScript may have made copies) */
export function wipe(...buffers: (Uint8Array | null | undefined)[]): void {
  for (const b of buffers) b?.fill(0);
}

// ---------- Automatic key files ----------
//
// With `encryption: true` and no key, Antopus makes a random key and keeps it in
// "<data folder>/keys/<id>.key", readable by the current user only. This protects a database
// file that is copied, backed up or leaked on its own. It does NOT protect against someone who
// can read the user's files on this machine: they can read the key file too.

const KEY_FILE_PREFIX = 'antopus-key-v1:';
const KEY_ID = /^[0-9a-f]{32}$/;

/** Folder of the automatic key files */
export function keyFolder(): string {
  return path.join(defaultDataDir(), 'keys');
}

/** Where the automatic key with this id is (or would be) kept */
export function keyFilePath(id: string): string {
  // The id comes from a database file: never let it name a path outside the key folder
  if (!KEY_ID.test(id)) throw new EncryptionError('KEY_FILE', 'Invalid key file id');
  return path.join(keyFolder(), `${id}.key`);
}

/** The key kept in an automatic key file, or null if there is no such file */
export function readKeyFile(id: string): Buffer | null {
  const file = keyFilePath(id);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw new EncryptionError('KEY_FILE', `The key file "${file}" could not be read (${err?.code ?? 'error'})`);
  }
  return parseKeyFileText(text, file);
}

/** The key in the text of a key file (as made by createKeyFile); KEY_FILE error if it holds none */
export function parseKeyFileText(text: string, file: string): Buffer {
  const body = text.trim();
  const hex = body.startsWith(KEY_FILE_PREFIX) ? body.slice(KEY_FILE_PREFIX.length) : '';
  if (!HEX_KEY.test(hex)) throw new EncryptionError('KEY_FILE', `The key file "${file}" is damaged (it does not hold a key)`);
  return Buffer.from(hex, 'hex');
}

/**
 * Keep a key in a new automatic key file (owner read/write only; never replaces a file that is
 * there). The file is on disk before this returns.
 */
export function createKeyFile(id: string, key: Uint8Array): string {
  const file = keyFilePath(id);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${KEY_FILE_PREFIX}${Buffer.from(key).toString('hex')}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Make the new directory entry survive power loss too (not possible on every platform)
    try {
      const dir = fs.openSync(path.dirname(file), 'r');
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    } catch {}
  } catch (err: any) {
    throw new EncryptionError('KEY_FILE', `The key file "${file}" could not be created (${err?.code ?? 'error'})`);
  }
  return file;
}

/** Delete an automatic key file that is no longer the key of anything */
export function removeKeyFile(id: string): void {
  try {
    fs.rmSync(keyFilePath(id), { force: true });
  } catch {}
}
