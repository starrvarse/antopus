// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Antopus Storage Constants
 * 
 * Tuned for 4KB page alignment matching modern OS and SSD block sizes.
 */

export const PAGE_SIZE = 4096; // 4 KB
export const DB_MAGIC = 'ANTOPUS1'; // 8 bytes magic identifier
/** Format version this code writes (2 since 0.3.0: identity stamp + flags in the header) */
export const DB_VERSION = 2;
/** The format of 0.2.x files; opened by upgrading them in place (see storage/upgrade.ts) */
export const DB_VERSION_V1 = 1;

export enum PageType {
  DB_HEADER = 0x01,
  BTREE_INTERNAL = 0x02,
  BTREE_LEAF = 0x03,
  OVERFLOW = 0x04,
  FREELIST = 0x05,
}

export const HEADER_SIZE = 128; // First 128 bytes of Page 0 reserved for DB header
export const PAGE_HEADER_SIZE = 16; // Standard 16 bytes header on every page

/**
 * DB Header (Page 0) Layout:
 * [0..7]   magic
 * [8..11]  uint32: version
 * [12..15] uint32: catalog B+ Tree root page
 * [16..19] uint32: head of the free page list (0 = empty)
 * Format v2 adds:
 * [20..23] uint32: flags (bit 0 = encrypted; the other bits are reserved and must be 0)
 * [24..55] identity stamp, 32 bytes (HEADER_STAMP in identity.ts, derived from the signature)
 * [56..127] reserved, zero
 * The rest of page 0 (128..4095) is unused.
 */
export const VERSION_OFFSET = 8;
export const CATALOG_ROOT_OFFSET = 12;
export const FREELIST_HEAD_OFFSET = 16;
export const FLAGS_OFFSET = 20;
export const STAMP_OFFSET = 24;
export const STAMP_SIZE = 32;
/** Header flag: the file's pages are encrypted */
export const FLAG_ENCRYPTED = 0x01;
/** Flag bits this code understands; a file with any other bit set was written by a newer version */
export const KNOWN_FLAGS = FLAG_ENCRYPTED;

/**
 * Page Header Layout (16 bytes):
 * [0..0]   uint8:  PageType
 * [1..1]   uint8:  Flags (0x01 = dirty, etc.)
 * [2..3]   uint16: Item count (number of slots/cells in page)
 * [4..5]   uint16: Free space pointer (offset to bottom of free space)
 * [6..9]   uint32: Next page pointer (for linked leaf nodes / freelist)
 * [10..13] uint32: Prev page pointer (for bi-directional traversal)
 * [14..15] uint16: Reserved / Checksum
 */
