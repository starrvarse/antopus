// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { FLAG_ENCRYPTED, HEADER_SIZE, PAGE_SIZE } from '../storage/constants.js';
import { FormatError, HeaderState, headerFlags, peekHeader, stampHeader } from '../storage/header.js';
import { sameBytes } from '../identity.js';
import { EncryptionError } from './errors.js';
import { KEY_BYTES, ScryptParams, SCRYPT_DEFAULT, checkScryptParams, deriveKey, wipe } from './keys.js';

/**
 * An encrypted database file starts with one block that is NOT encrypted, the preamble. It says
 * what the file is and holds what is needed to turn the user's key into the key of the data.
 * Nothing in it is secret. The encrypted pages follow it.
 *
 *   [0..127]     a normal format-v2 header: magic "ANTOPUS1", version 2, flags with bit 0
 *                (encrypted) set, the identity stamp. Catalog root and free-list head are 0
 *                here; the real ones are in page 0, which is encrypted like every other page.
 *                So anything that looks at the start of a file sees "Antopus v2, encrypted".
 *   [128..135]   "ANTOENC1"
 *   [136..139]   uint32  preamble version (1)
 *   [140..143]   uint32  cipher (1 = AES-256-GCM, one 12-byte nonce + 16-byte tag per page)
 *   [144..159]   file id, 16 random bytes: every key and every page is tied to it
 *   [160..163]   uint32  where the master key comes from: 0 = a key the app passes,
 *                1 = a passphrase stretched with scrypt, 2 = an automatic key file
 *   [164..167]   uint32  scrypt log2(N)   (0 unless a passphrase)
 *   [168..171]   uint32  scrypt r
 *   [172..175]   uint32  scrypt p
 *   [176..207]   scrypt salt, 32 random bytes (zero unless a passphrase)
 *   [208..219]   nonce of the wrapped data key
 *   [220..251]   the data key (32 random bytes), encrypted with a key derived from the master key
 *   [252..267]   authentication tag of the wrapped data key (it also covers bytes 0..207)
 *   [268..299]   key check: HMAC-SHA256 over bytes 0..267 with a key derived from the data key
 *   [300..4095]  zero
 *
 * The master key only wraps the data key, so changing the key (rekey) rewrites these 300 bytes
 * and nothing else. They sit inside the first disk sector, so the change is all-or-nothing.
 *
 * Page N of the database is at byte 4096 + N * 4124:
 *   [0..11] nonce   [12..4107] the 4096-byte page, encrypted   [4108..4123] authentication tag
 */
export const PREAMBLE_SIZE = 4096;
export const NONCE_SIZE = 12;
export const TAG_SIZE = 16;
/** Bytes one encrypted page takes on disk */
export const SEALED_PAGE_SIZE = NONCE_SIZE + PAGE_SIZE + TAG_SIZE;

const ENC_MAGIC = 'ANTOENC1';
const ENC_MAGIC_OFFSET = HEADER_SIZE;
const VERSION_OFFSET = 136;
const CIPHER_OFFSET = 140;
const FILE_ID_OFFSET = 144;
export const FILE_ID_SIZE = 16;
const SOURCE_OFFSET = 160;
const SCRYPT_OFFSET = 164;
const SALT_OFFSET = 176;
const SALT_SIZE = 32;
const WRAP_NONCE_OFFSET = 208;
const WRAP_KEY_OFFSET = 220;
const WRAP_TAG_OFFSET = 252;
const CHECK_OFFSET = 268;
const CHECK_SIZE = 32;
/** Bytes of the preamble that are used (the rest of the block is zero) */
export const PREAMBLE_USED = CHECK_OFFSET + CHECK_SIZE;

const PREAMBLE_VERSION = 1;
const CIPHER_AES_256_GCM = 1;

/** Where the master key of an encrypted file comes from */
export enum KeySource {
  /** A 32-byte key the app passes */
  Key = 0,
  /** A passphrase, stretched with scrypt */
  Passphrase = 1,
  /** A random key kept in an automatic key file on this machine */
  KeyFile = 2,
}

/** The preamble of an encrypted file, as read (nothing verified with a key yet) */
export interface Preamble {
  /** The used bytes, exactly as in the file */
  bytes: Buffer;
  fileId: Buffer;
  /** The file id as text (names the automatic key file) */
  id: string;
  source: KeySource;
  scrypt: ScryptParams;
  salt: Buffer;
}

function hasEncMagic(block: Uint8Array): boolean {
  if (block.byteLength < ENC_MAGIC_OFFSET + ENC_MAGIC.length) return false;
  for (let i = 0; i < ENC_MAGIC.length; i++) if (block[ENC_MAGIC_OFFSET + i] !== ENC_MAGIC.charCodeAt(i)) return false;
  return true;
}

/**
 * Read the preamble from the first bytes of an encrypted file. Everything in it is outside
 * input until a key has verified it, so every field is checked.
 */
export function parsePreamble(block: Uint8Array, name: string): Preamble {
  if (block.byteLength < PREAMBLE_USED || !hasEncMagic(block)) {
    throw new FormatError(`"${name}" is marked as encrypted, but the block that holds its key settings is missing or damaged`);
  }
  const bytes = Buffer.from(block.subarray(0, PREAMBLE_USED));
  const version = bytes.readUInt32LE(VERSION_OFFSET);
  const cipher = bytes.readUInt32LE(CIPHER_OFFSET);
  if (version !== PREAMBLE_VERSION || cipher !== CIPHER_AES_256_GCM) {
    throw new EncryptionError('UNSUPPORTED', `"${name}" is encrypted in a way this version of Antopus does not know (encryption format ${version}, cipher ${cipher}). Update the package to open it`);
  }
  const source = bytes.readUInt32LE(SOURCE_OFFSET);
  if (source !== KeySource.Key && source !== KeySource.Passphrase && source !== KeySource.KeyFile) {
    throw new EncryptionError('UNSUPPORTED', `"${name}" names a kind of key this version of Antopus does not know (${source}). Update the package to open it`);
  }
  const scrypt = { logN: bytes.readUInt32LE(SCRYPT_OFFSET), r: bytes.readUInt32LE(SCRYPT_OFFSET + 4), p: bytes.readUInt32LE(SCRYPT_OFFSET + 8) };
  if (source === KeySource.Passphrase) checkScryptParams(scrypt, `"${name}"`);
  const fileId = bytes.subarray(FILE_ID_OFFSET, FILE_ID_OFFSET + FILE_ID_SIZE);
  return { bytes, fileId, id: fileId.toString('hex'), source, scrypt, salt: bytes.subarray(SALT_OFFSET, SALT_OFFSET + SALT_SIZE) };
}

/** The key that wraps the data key: derived from the master key, never the master key itself */
function wrappingKey(master: Uint8Array, fileId: Uint8Array): Buffer {
  return deriveKey(master, fileId, 'wrap-data-key/v1');
}

function checkValue(dataKey: Uint8Array, fileId: Uint8Array, covered: Uint8Array): Buffer {
  const key = deriveKey(dataKey, fileId, 'preamble-check/v1');
  const mac = crypto.createHmac('sha256', key).update(covered).digest();
  wipe(key);
  return mac;
}

/** A new random salt for a passphrase */
export function newSalt(): Buffer {
  return crypto.randomBytes(SALT_SIZE);
}

/**
 * Build the preamble block (4096 bytes) of an encrypted file.
 * @param salt for a passphrase: the salt it was stretched with
 */
export function buildPreamble(input: { fileId: Uint8Array; source: KeySource; salt?: Uint8Array; scrypt?: ScryptParams; master: Uint8Array; dataKey: Uint8Array }): Buffer {
  if (input.fileId.byteLength !== FILE_ID_SIZE || input.master.byteLength !== KEY_BYTES || input.dataKey.byteLength !== KEY_BYTES) {
    throw new Error('buildPreamble: wrong key or id size');
  }
  const block = Buffer.alloc(PREAMBLE_SIZE);
  stampHeader(block, FLAG_ENCRYPTED);
  block.write(ENC_MAGIC, ENC_MAGIC_OFFSET, 'latin1');
  block.writeUInt32LE(PREAMBLE_VERSION, VERSION_OFFSET);
  block.writeUInt32LE(CIPHER_AES_256_GCM, CIPHER_OFFSET);
  block.set(input.fileId, FILE_ID_OFFSET);
  block.writeUInt32LE(input.source, SOURCE_OFFSET);
  if (input.source === KeySource.Passphrase) {
    const scrypt = input.scrypt ?? SCRYPT_DEFAULT;
    if (!input.salt || input.salt.byteLength !== SALT_SIZE) throw new Error('buildPreamble: a passphrase needs its salt');
    block.writeUInt32LE(scrypt.logN, SCRYPT_OFFSET);
    block.writeUInt32LE(scrypt.r, SCRYPT_OFFSET + 4);
    block.writeUInt32LE(scrypt.p, SCRYPT_OFFSET + 8);
    block.set(input.salt, SALT_OFFSET);
  }
  const kek = wrappingKey(input.master, input.fileId);
  const nonce = crypto.randomBytes(NONCE_SIZE);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, nonce);
  // Everything before the wrapped key is authenticated with it: the header, the file id and the
  // key settings cannot be changed without the unwrap failing
  cipher.setAAD(block.subarray(0, WRAP_NONCE_OFFSET));
  const wrapped = Buffer.concat([cipher.update(input.dataKey), cipher.final()]);
  wipe(kek);
  block.set(nonce, WRAP_NONCE_OFFSET);
  block.set(wrapped, WRAP_KEY_OFFSET);
  block.set(cipher.getAuthTag(), WRAP_TAG_OFFSET);
  block.set(checkValue(input.dataKey, input.fileId, block.subarray(0, CHECK_OFFSET)), CHECK_OFFSET);
  return block;
}

/**
 * Unwrap the data key with the master key. Throws WRONG_KEY when the master key is not the one
 * that wrapped it, TAMPERED when the key is right but the preamble does not match its key check.
 */
export function unwrapDataKey(preamble: Preamble, master: Uint8Array, name: string): Buffer {
  const b = preamble.bytes;
  const kek = wrappingKey(master, preamble.fileId);
  let dataKey: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', kek, b.subarray(WRAP_NONCE_OFFSET, WRAP_KEY_OFFSET), { authTagLength: TAG_SIZE });
    decipher.setAAD(b.subarray(0, WRAP_NONCE_OFFSET));
    decipher.setAuthTag(b.subarray(WRAP_TAG_OFFSET, CHECK_OFFSET));
    dataKey = Buffer.concat([decipher.update(b.subarray(WRAP_KEY_OFFSET, WRAP_TAG_OFFSET)), decipher.final()]);
  } catch {
    throw new EncryptionError('WRONG_KEY', `Wrong encryption key for "${name}" (the key does not open this database, or the block holding its key settings was changed)`);
  } finally {
    wipe(kek);
  }
  if (!sameBytes(checkValue(dataKey, preamble.fileId, b.subarray(0, CHECK_OFFSET)), b.subarray(CHECK_OFFSET, CHECK_OFFSET + CHECK_SIZE))) {
    wipe(dataKey);
    throw new EncryptionError('TAMPERED', `"${name}" failed its integrity check: the block holding its key settings was changed`);
  }
  return dataKey;
}

/** Whether this preamble is the one of the database whose data key we hold (its key check matches) */
export function preambleMatches(preamble: Preamble, dataKey: Uint8Array): boolean {
  const b = preamble.bytes;
  return sameBytes(checkValue(dataKey, preamble.fileId, b.subarray(0, CHECK_OFFSET)), b.subarray(CHECK_OFFSET, CHECK_OFFSET + CHECK_SIZE));
}

/** What the start of a database file says, without any key */
export interface FileInfo {
  /** 'blank' for a missing or empty file, 'other' for anything that is not an Antopus database */
  state: HeaderState | 'other';
  encrypted: boolean;
  /** The first block of an encrypted file (to read its key settings from) */
  block?: Buffer;
}

/**
 * Look at the start of a database file: which format, and whether it is encrypted. Reads only;
 * needs no key and no lock.
 */
export function inspectFile(dbPath: string): FileInfo {
  let fd: number;
  try {
    fd = fs.openSync(dbPath, 'r');
  } catch {
    return { state: 'blank', encrypted: false };
  }
  try {
    const block = Buffer.alloc(PREAMBLE_SIZE);
    const read = fs.readSync(fd, block, 0, PREAMBLE_SIZE, 0);
    if (read === 0) return { state: 'blank', encrypted: false };
    if (read < HEADER_SIZE) {
      // Not even a whole header. If what is there is the beginning of an encrypted file's
      // header, it is a creation cut off by a crash (see below); anything else is not ours
      const expected = Buffer.alloc(HEADER_SIZE);
      stampHeader(expected, FLAG_ENCRYPTED);
      return { state: block.subarray(0, read).equals(expected.subarray(0, read)) ? 'blank' : 'other', encrypted: false };
    }
    const state = peekHeader(block);
    if (state !== 'v2') return { state, encrypted: false };
    const flagged = (headerFlags(block) & FLAG_ENCRYPTED) !== 0;
    // An encrypted file is never shorter than its first block. A shorter one is a creation
    // that was cut off by a crash while that block was being written: nothing was ever stored
    // in it (data is only written after the block is safely on disk), so it is a new file
    if (flagged && read < PREAMBLE_SIZE) return { state: 'blank', encrypted: false };
    // The flag and the second magic must agree. A plain file has only zeros after its header, so
    // a file with one of the two is a damaged (or doctored) header: opening it as the other kind
    // would read nonsense or start a new database over the old one
    if (flagged !== hasEncMagic(block)) return { state: 'other', encrypted: flagged };
    return flagged ? { state, encrypted: true, block } : { state, encrypted: false };
  } finally {
    fs.closeSync(fd);
  }
}
