// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import {
  CATALOG_ROOT_OFFSET,
  DB_MAGIC,
  DB_VERSION,
  DB_VERSION_V1,
  FLAGS_OFFSET,
  HEADER_SIZE,
  KNOWN_FLAGS,
  STAMP_OFFSET,
  STAMP_SIZE,
  VERSION_OFFSET,
} from './constants.js';
import { HEADER_STAMP, sameBytes } from '../identity.js';

/** Thrown when a file is not a database this code can open (wrong content, altered build, newer format) */
export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormatError';
  }
}

/**
 * What the first bytes of page 0 say:
 * - 'blank': nothing written yet (a new database)
 * - 'v1': a 0.2.x file, to be upgraded before use
 * - 'v2': the current format, stamp verified
 */
export type HeaderState = 'blank' | 'v1' | 'v2';

function view(page: Uint8Array): DataView {
  return new DataView(page.buffer, page.byteOffset, page.byteLength);
}

function hasMagic(page: Uint8Array): boolean {
  for (let i = 0; i < DB_MAGIC.length; i++) if (page[i] !== DB_MAGIC.charCodeAt(i)) return false;
  return true;
}

/**
 * Check the database header and say which format it is. Files are recognised by what is in
 * them, never by their name. Throws a FormatError naming the file for anything that is not an
 * Antopus database, was written by an altered build, or needs a newer version.
 * @param page at least the first 128 bytes of page 0
 * @param name how to call the database in error messages (its path)
 */
export function inspectHeader(page: Uint8Array, name: string): HeaderState {
  if (page.byteLength < HEADER_SIZE) throw new FormatError(`"${name}" is not an Antopus database or made by an altered build (the file is too short to hold a header)`);
  const v = view(page);
  let blank = true;
  for (let i = 0; i < DB_MAGIC.length && blank; i++) blank = page[i] === 0;
  if (blank && v.getUint32(CATALOG_ROOT_OFFSET, true) === 0) return 'blank';

  if (!hasMagic(page)) throw new FormatError(`"${name}" is not an Antopus database or made by an altered build (unknown file header)`);
  const version = v.getUint32(VERSION_OFFSET, true);
  if (version === DB_VERSION_V1) return 'v1';
  if (version > DB_VERSION) {
    throw new FormatError(`"${name}" was written by a newer Antopus (file format ${version}); this version reads formats up to ${DB_VERSION}. Update the package to open it`);
  }
  if (version !== DB_VERSION) throw new FormatError(`"${name}" is not an Antopus database or made by an altered build (file format ${version} does not exist)`);

  if (!sameBytes(page.subarray(STAMP_OFFSET, STAMP_OFFSET + STAMP_SIZE), HEADER_STAMP)) {
    throw new FormatError(`"${name}" is not an Antopus database or made by an altered build (the identity stamp in its header is wrong)`);
  }
  const flags = v.getUint32(FLAGS_OFFSET, true);
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new FormatError(`"${name}" uses features this version of Antopus does not know (header flags 0x${flags.toString(16)}). Update the package to open it`);
  }
  return 'v2';
}

/** Like inspectHeader, but never throws: anything unreadable is 'other' */
export function peekHeader(page: Uint8Array): HeaderState | 'other' {
  try {
    return inspectHeader(page, '');
  } catch {
    return 'other';
  }
}

/**
 * Write the format-v2 identity into a page-0 buffer: magic, version, flags and stamp. The catalog
 * root and free-list head (bytes 12..19) are left as they are, so this both starts a new file and
 * upgrades a v1 header in place.
 */
export function stampHeader(page: Uint8Array, flags = 0): void {
  const v = view(page);
  for (let i = 0; i < DB_MAGIC.length; i++) page[i] = DB_MAGIC.charCodeAt(i);
  v.setUint32(VERSION_OFFSET, DB_VERSION, true);
  v.setUint32(FLAGS_OFFSET, flags >>> 0, true);
  page.set(HEADER_STAMP, STAMP_OFFSET);
  page.fill(0, STAMP_OFFSET + STAMP_SIZE, HEADER_SIZE);
}

/** The flags word of a v2 header */
export function headerFlags(page: Uint8Array): number {
  return view(page).getUint32(FLAGS_OFFSET, true);
}
