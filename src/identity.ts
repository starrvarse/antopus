// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';

/**
 * Who made this database engine. The text never changes: files and logs written by Antopus carry
 * values derived from it, so a file made by a renamed copy of the code does not open here (and
 * the other way round).
 */
export const SIGNATURE = 'Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';

/** SHA-256 of the signature text (UTF-8), 32 bytes. Everything below is derived from this. */
export const SIGNATURE_HASH: Uint8Array = new Uint8Array(crypto.createHash('sha256').update(SIGNATURE, 'utf8').digest());

/** On-disk format written by this code: database header v2, log v2 */
export const FORMAT_VERSION = 2;

/**
 * Bytes for one named job, derived from the signature: HMAC-SHA256(SIGNATURE_HASH, label),
 * repeated with a counter when more than 32 bytes are asked for. The same label always gives the
 * same bytes; different labels give unrelated ones. These values are public (anyone with the
 * source can compute them): they mark a file as Antopus's, they do not keep anything secret.
 */
export function deriveBytes(label: string, length = 32): Uint8Array {
  if (!Number.isInteger(length) || length < 1 || length > 1024) throw new Error(`deriveBytes: length must be 1..1024, got ${length}`);
  const out = Buffer.alloc(length);
  for (let block = 0, at = 0; at < length; block++, at += 32) {
    const part = crypto.createHmac('sha256', SIGNATURE_HASH).update(`${label}\0${block}`, 'utf8').digest();
    part.copy(out, at, 0, Math.min(32, length - at));
  }
  return new Uint8Array(out);
}

/** A 32-bit seed for one named job (first four bytes of deriveBytes, little-endian) */
export function deriveSeed(label: string): number {
  return Buffer.from(deriveBytes(label, 4)).readUInt32LE(0);
}

/**
 * Info string for key derivation (HKDF) that ties the key to this product and to one job, so no
 * key is ever used for two jobs.
 */
export function keyInfo(job: string): string {
  return `${SIGNATURE} | ${job}`;
}

/** The 32-byte identity stamp every format-v2 database file carries in its header */
export const HEADER_STAMP: Uint8Array = deriveBytes('antopus/header-stamp/v2');

/** Starting value of the log's record checksum (CRC32) in log format v2 */
export const WAL_CHECKSUM_SEED: number = deriveSeed('antopus/wal-checksum/v2');

/** Whether two byte strings are equal, without leaking where they differ */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}
