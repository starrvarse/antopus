/**
 * Antopus Storage Constants
 * 
 * Tuned for 4KB page alignment matching modern OS and SSD block sizes.
 */

export const PAGE_SIZE = 4096; // 4 KB
export const DB_MAGIC = 'ANTOPUS1'; // 8 bytes magic identifier
export const DB_VERSION = 1;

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
 */
export const FREELIST_HEAD_OFFSET = 16;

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
