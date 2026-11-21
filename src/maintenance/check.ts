// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * db.check(): read the whole database and report what is wrong with it. Reads only; nothing is
 * written, repaired or cached.
 *
 * What is verified:
 * - the header page: magic, format version, identity stamp, flags (and, for an encrypted file,
 *   that its key block is the one of the database that is open);
 * - every page of the file can be read: for an encrypted file each page's authentication tag is
 *   checked (a changed byte anywhere is found), including pages no tree uses;
 * - every B-tree (the catalog, each table, each index): page types, slot directories inside the
 *   page, cells that parse, keys in strictly increasing order and inside the range their parent
 *   gives them, internal nodes' children, the chain of leaves (next and previous links), overflow
 *   chains (page types, length), and the number of entries against the count the catalog keeps;
 * - no page is used twice (by two trees, a tree and the free list, or a cycle);
 * - the free list: every page on it is a free-list page inside the file, without cycles;
 * - rows: each decodes, and is stored under its own primary key;
 * - indexes against rows: every row has its index entries, every index entry belongs to a row
 *   with that value (unique indexes: and points at that row's primary key).
 *
 * Pages that nothing uses are counted (stats.unusedPages) but are not a problem: dropping a
 * table leaves its pages unused until Antopus.compact().
 */
import { PAGE_SIZE, PAGE_HEADER_SIZE, PageType, CATALOG_ROOT_OFFSET, FREELIST_HEAD_OFFSET } from '../storage/constants.js';
import { inspectHeader } from '../storage/header.js';
import { RecordCodec } from '../storage/record.js';
import { nonUniqueEntryKey } from '../engine/values.js';

export type CheckProblemKind = 'header' | 'page' | 'tree' | 'overflow' | 'overlap' | 'freelist' | 'catalog' | 'row' | 'index' | 'count';

export interface CheckProblem {
  kind: CheckProblemKind;
  /** What is wrong, in words, naming the page, table or index */
  message: string;
  page?: number;
  table?: string;
  index?: string;
}

export interface CheckResult {
  /** True when no problem was found */
  ok: boolean;
  problems: CheckProblem[];
  stats: {
    /** Pages in the file */
    pages: number;
    /** Pages used by the header, trees and overflow chains */
    usedPages: number;
    /** Pages on the free list */
    freePages: number;
    /** Pages nothing uses (left by dropped tables; Antopus.compact() reclaims them) */
    unusedPages: number;
    tables: number;
    indexes: number;
    rows: number;
    encrypted: boolean;
  };
}

/** Where the checker reads pages from */
export interface CheckSource {
  pageCount: number;
  encrypted: boolean;
  /** A page as committed (throws when it cannot be read, e.g. a failed integrity check) */
  read(pageId: number): Promise<Uint8Array>;
  /** Extra checks of the file itself (the encrypted key block); return problems */
  extra?(): CheckProblem[];
}

/** At most this many problems are listed (a badly damaged file would list millions) */
const MAX_PROBLEMS = 1000;
/** Deeper trees than this cannot be real (a cycle through internal pages) */
const MAX_DEPTH = 64;
const OVERFLOW_FLAG = 0x80;
const KEY_NUMBER = 1;
const KEY_STRING = 2;
const CHUNK_LEN_OFFSET = 14;

type Key = number | string;

function compareKeys(a: Key, b: Key): number {
  const an = typeof a === 'number';
  const bn = typeof b === 'number';
  if (an && bn) return (a as number) - (b as number);
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const lenient = new TextDecoder();
const pause = () => new Promise<void>(resolve => setImmediate(resolve));

interface ParsedCell {
  key: Key;
  /** Inline value, or the overflow chain that holds it */
  inline: Uint8Array | null;
  overflow: number;
  length: number;
}

interface TableMeta {
  name: string;
  columns: { name: string }[];
  primaryKeyCol: string;
  rootPageId: number;
  rowCount?: number;
  indexes: { name: string; column: string; isUnique: boolean; rootPageId: number; entryCount?: number; sortable?: boolean }[];
}

export async function checkDatabase(source: CheckSource): Promise<CheckResult> {
  const problems: CheckProblem[] = [];
  let truncated = false;
  const report = (p: CheckProblem) => {
    if (problems.length < MAX_PROBLEMS) problems.push(p);
    else truncated = true;
  };
  const count = source.pageCount;
  // 1: used by a tree, the header or an overflow chain; 2: on the free list
  const owner = new Uint8Array(count);
  const what = new Map<number, string>();
  let usedPages = 0;
  let freePages = 0;
  let rows = 0;
  let indexes = 0;
  let reads = 0;

  const read = async (id: number, label: string): Promise<Uint8Array | null> => {
    try {
      const page = await source.read(id);
      if (++reads % 256 === 0) await pause();
      return page;
    } catch (err) {
      report({ kind: 'page', page: id, message: `Page ${id} (${label}) cannot be read: ${err instanceof Error ? err.message : String(err)}` });
      return null;
    }
  };

  /** Mark a page as used by something; false (with a problem) if it is outside the file or used already */
  const claim = (id: number, label: string, kind: 1 | 2, ctx: { table?: string; index?: string } = {}): boolean => {
    if (!Number.isInteger(id) || id <= 0 || id >= count) {
      report({ kind: kind === 2 ? 'freelist' : 'tree', page: id, ...ctx, message: `${label} points to page ${id}, which is ${id === 0 ? 'the header page' : 'outside the file'} (${count} pages)` });
      return false;
    }
    if (owner[id] !== 0) {
      report({ kind: 'overlap', page: id, ...ctx, message: `Page ${id} is used twice: by ${what.get(id)} and by ${label}` });
      return false;
    }
    owner[id] = kind;
    what.set(id, label);
    if (kind === 1) usedPages++;
    else freePages++;
    return true;
  };

  // ---------- Header ----------
  let catalogRoot = 0;
  let freeHead = 0;
  if (count === 0) {
    return { ok: true, problems, stats: { pages: 0, usedPages: 0, freePages: 0, unusedPages: 0, tables: 0, indexes: 0, rows: 0, encrypted: source.encrypted } };
  }
  owner[0] = 1;
  what.set(0, 'the header');
  usedPages++;
  const header = await read(0, 'the header');
  if (header) {
    try {
      const state = inspectHeader(header, 'the database');
      if (state !== 'v2') report({ kind: 'header', page: 0, message: `The header page is ${state === 'blank' ? 'empty' : `in format ${state}`}, not format v2` });
    } catch (err) {
      report({ kind: 'header', page: 0, message: `The header page is damaged: ${err instanceof Error ? err.message : String(err)}` });
    }
    const view = new DataView(header.buffer, header.byteOffset, PAGE_SIZE);
    catalogRoot = view.getUint32(CATALOG_ROOT_OFFSET, true);
    freeHead = view.getUint32(FREELIST_HEAD_OFFSET, true);
  }
  for (const p of source.extra?.() ?? []) report(p);

  // ---------- Trees ----------

  const parseCell = (cell: Uint8Array, page: number, label: string): ParsedCell | null => {
    const bad = (why: string) => {
      report({ kind: 'tree', page, message: `A cell on page ${page} (${label}) is damaged: ${why}` });
      return null;
    };
    if (cell.byteLength < 9) return bad('too short');
    const view = new DataView(cell.buffer, cell.byteOffset, cell.byteLength);
    const type = cell[0] & ~OVERFLOW_FLAG;
    const keyLen = view.getUint32(1, true);
    if (type !== KEY_NUMBER && type !== KEY_STRING) return bad(`unknown key type ${type}`);
    if (5 + keyLen + 4 > cell.byteLength) return bad('the key runs past the cell');
    if (type === KEY_NUMBER && keyLen !== 8) return bad(`a number key of ${keyLen} bytes`);
    let key: Key;
    if (type === KEY_NUMBER) {
      key = view.getFloat64(5, true);
      if (Number.isNaN(key)) return bad('a key that is not a number (NaN)');
    } else {
      try {
        key = decoder.decode(cell.subarray(5, 5 + keyLen));
      } catch {
        return bad('a key that is not valid text');
      }
    }
    const length = view.getUint32(5 + keyLen, true);
    if (cell[0] & OVERFLOW_FLAG) {
      if (5 + keyLen + 8 > cell.byteLength) return bad('the overflow pointer runs past the cell');
      return { key, inline: null, overflow: view.getUint32(9 + keyLen, true), length };
    }
    if (9 + keyLen + length > cell.byteLength) return bad(`its value (${length} bytes) runs past the cell`);
    return { key, inline: cell.subarray(9 + keyLen, 9 + keyLen + length), overflow: 0, length };
  };

  /** The records of a slotted page, checking the slot directory */
  const records = (page: Uint8Array, id: number, label: string, ctx: { table?: string; index?: string }): Uint8Array[] | null => {
    const view = new DataView(page.buffer, page.byteOffset, PAGE_SIZE);
    const items = view.getUint16(2, true);
    const slotsEnd = PAGE_HEADER_SIZE + items * 4;
    if (slotsEnd > PAGE_SIZE) {
      report({ kind: 'tree', page: id, ...ctx, message: `Page ${id} (${label}) says it holds ${items} cells, more than a page can` });
      return null;
    }
    const out: Uint8Array[] = [];
    for (let i = 0; i < items; i++) {
      const off = view.getUint16(PAGE_HEADER_SIZE + i * 4, true);
      const len = view.getUint16(PAGE_HEADER_SIZE + i * 4 + 2, true);
      if (off === 0 && len === 0) continue;
      if (off < slotsEnd || off + len > PAGE_SIZE) {
        report({ kind: 'tree', page: id, ...ctx, message: `Cell ${i} of page ${id} (${label}) lies outside the page's data area (offset ${off}, ${len} bytes)` });
        return null;
      }
      out.push(page.subarray(off, off + len));
    }
    return out;
  };

  /** The value of a cell, reading its overflow chain if it has one */
  const valueOf = async (cell: ParsedCell, page: number, label: string, ctx: { table?: string; index?: string }): Promise<Uint8Array | null> => {
    if (cell.inline) return cell.inline;
    const out = new Uint8Array(cell.length);
    let at = 0;
    let id = cell.overflow;
    while (at < cell.length) {
      if (id === 0) {
        report({ kind: 'overflow', page, ...ctx, message: `The overflow chain of a value on page ${page} (${label}) ends after ${at} of ${cell.length} bytes` });
        return null;
      }
      if (!claim(id, `an overflow chain of ${label}`, 1, ctx)) return null;
      const p = await read(id, `overflow of ${label}`);
      if (!p) return null;
      if (p[0] !== PageType.OVERFLOW) {
        report({ kind: 'overflow', page: id, ...ctx, message: `Page ${id} is in an overflow chain of ${label} but is not an overflow page (type ${p[0]})` });
        return null;
      }
      const view = new DataView(p.buffer, p.byteOffset, PAGE_SIZE);
      const len = Math.min(view.getUint16(CHUNK_LEN_OFFSET, true), cell.length - at, PAGE_SIZE - PAGE_HEADER_SIZE);
      out.set(p.subarray(PAGE_HEADER_SIZE, PAGE_HEADER_SIZE + len), at);
      at += len;
      id = view.getUint32(6, true);
      if (len === 0) {
        report({ kind: 'overflow', page: id, ...ctx, message: `An overflow page of ${label} holds no bytes` });
        return null;
      }
    }
    return out;
  };

  /**
   * Walk a tree; onEntry gets every entry in key order (null value: it could not be read).
   * Returns the number of entries, or null when the tree is too damaged to count.
   */
  const walkTree = async (
    root: number,
    label: string,
    ctx: { table?: string; index?: string },
    onEntry: (key: Key, value: Uint8Array | null) => void | Promise<void>,
    wantValues = true
  ): Promise<number | null> => {
    let entries = 0;
    let damaged = false;
    const leaves: { id: number; next: number; prev: number }[] = [];
    let lastKey: Key | undefined;

    const walk = async (id: number, lo: Key | undefined, hi: Key | undefined, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH) {
        report({ kind: 'tree', page: id, ...ctx, message: `${label} is deeper than ${MAX_DEPTH} levels at page ${id}: its pages form a loop` });
        damaged = true;
        return;
      }
      if (!claim(id, label, 1, ctx)) {
        damaged = true;
        return;
      }
      const page = await read(id, label);
      if (!page) {
        damaged = true;
        return;
      }
      const type = page[0];
      const view = new DataView(page.buffer, page.byteOffset, PAGE_SIZE);
      if (type !== PageType.BTREE_LEAF && type !== PageType.BTREE_INTERNAL) {
        report({ kind: 'tree', page: id, ...ctx, message: `Page ${id} belongs to ${label} but is not a B-tree page (type ${type})` });
        damaged = true;
        return;
      }
      const recs = records(page, id, label, ctx);
      if (!recs) {
        damaged = true;
        return;
      }
      const inRange = (key: Key) => (lo === undefined || compareKeys(key, lo) >= 0) && (hi === undefined || compareKeys(key, hi) < 0);
      if (type === PageType.BTREE_LEAF) {
        leaves.push({ id, next: view.getUint32(6, true), prev: view.getUint32(10, true) });
        for (const rec of recs) {
          const cell = parseCell(rec, id, label);
          if (!cell) {
            damaged = true;
            continue;
          }
          if (lastKey !== undefined && compareKeys(cell.key, lastKey) <= 0) {
            report({ kind: 'tree', page: id, ...ctx, message: `Keys of ${label} are out of order on page ${id}: ${JSON.stringify(cell.key)} comes after ${JSON.stringify(lastKey)}` });
            damaged = true;
          } else if (!inRange(cell.key)) {
            report({ kind: 'tree', page: id, ...ctx, message: `Key ${JSON.stringify(cell.key)} on page ${id} lies outside the range its parent gives that page (${label})` });
            damaged = true;
          }
          lastKey = cell.key;
          entries++;
          const value = wantValues || cell.overflow ? await valueOf(cell, id, label, ctx) : cell.inline;
          await onEntry(cell.key, value);
        }
        return;
      }
      // Internal: [left child][separator] ..., then the rightmost child in nextPage
      let prevSep: Key | undefined = lo;
      for (const rec of recs) {
        if (rec.byteLength < 4) {
          report({ kind: 'tree', page: id, ...ctx, message: `A record on internal page ${id} (${label}) is too short` });
          damaged = true;
          return;
        }
        const child = new DataView(rec.buffer, rec.byteOffset, 4).getUint32(0, true);
        const sep = parseCell(rec.subarray(4), id, label);
        if (!sep) {
          damaged = true;
          return;
        }
        if ((prevSep !== undefined && compareKeys(sep.key, prevSep) < 0) || !inRange(sep.key)) {
          report({ kind: 'tree', page: id, ...ctx, message: `Separators of ${label} are out of order on internal page ${id}` });
          damaged = true;
        }
        await walk(child, prevSep, sep.key, depth + 1);
        prevSep = sep.key;
      }
      await walk(view.getUint32(6, true), prevSep, hi, depth + 1);
    };

    if (root === 0) {
      report({ kind: 'tree', ...ctx, message: `${label} has no root page` });
      return null;
    }
    await walk(root, undefined, undefined, 0);
    // The leaves, in key order, must be chained to each other
    for (let i = 0; i < leaves.length; i++) {
      const next = i + 1 < leaves.length ? leaves[i + 1].id : 0;
      const prev = i > 0 ? leaves[i - 1].id : 0;
      if (leaves[i].next !== next) {
        report({ kind: 'tree', page: leaves[i].id, ...ctx, message: `Leaf page ${leaves[i].id} of ${label} links to page ${leaves[i].next} as its next leaf; it should be ${next}` });
        damaged = true;
      } else if (leaves[i].prev !== prev) {
        report({ kind: 'tree', page: leaves[i].id, ...ctx, message: `Leaf page ${leaves[i].id} of ${label} links back to page ${leaves[i].prev}; it should be ${prev}` });
        damaged = true;
      }
    }
    return damaged ? null : entries;
  };

  const checkCount = (stored: number | undefined, found: number | null, label: string, ctx: { table?: string; index?: string }) => {
    if (stored === undefined || stored === null || found === null || stored === found) return;
    report({ kind: 'count', ...ctx, message: `${label} holds ${found} entries, but the catalog counts ${stored}` });
  };

  // ---------- Catalog ----------
  const tables: TableMeta[] = [];
  if (catalogRoot !== 0) {
    await walkTree(catalogRoot, 'the catalog', {}, (key, value) => {
      if (!value) return;
      let meta: any;
      try {
        meta = JSON.parse(lenient.decode(value));
      } catch {
        report({ kind: 'catalog', message: `The catalog entry "${String(key)}" is not valid JSON` });
        return;
      }
      if (meta?.kind === 'view') return;
      if (!meta || typeof meta.name !== 'string' || !Array.isArray(meta.columns) || typeof meta.rootPageId !== 'number') {
        report({ kind: 'catalog', message: `The catalog entry "${String(key)}" does not describe a table` });
        return;
      }
      tables.push({ ...meta, indexes: Array.isArray(meta.indexes) ? meta.indexes : [] });
    });
  } else if (header) {
    report({ kind: 'header', page: 0, message: 'The header has no catalog' });
  }

  // ---------- Tables, rows, indexes ----------
  for (const table of tables) {
    const ctx = { table: table.name };
    const columns = table.columns.map(c => c.name);
    const pkAt = columns.indexOf(table.primaryKeyCol);
    // What each index must hold, built from the rows
    const unique = new Map<string, Map<string, string>>();
    const plain = new Map<string, Set<string>>();
    for (const idx of table.indexes) {
      if (idx.isUnique) unique.set(idx.column, new Map());
      else plain.set(idx.column, new Set());
    }
    const found = await walkTree(table.rootPageId, `table "${table.name}"`, ctx, (key, value) => {
      if (!value) return;
      let values: unknown[];
      try {
        values = RecordCodec.decode(value) as unknown[];
        if (!Array.isArray(values)) throw new Error('not a row');
      } catch (err) {
        report({ kind: 'row', ...ctx, message: `The row stored under key ${JSON.stringify(key)} in "${table.name}" cannot be decoded: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      rows++;
      // (Some internal tables leave the key out of the row to save space: a null there is fine)
      const stored = pkAt >= 0 ? values[pkAt] : null;
      const pk = stored === null || stored === undefined ? key : stored;
      if (String(pk) !== String(key)) {
        report({ kind: 'row', ...ctx, message: `A row of "${table.name}" is stored under key ${JSON.stringify(key)}, but its primary key ${table.primaryKeyCol} is ${JSON.stringify(pk)}` });
      }
      for (const idx of table.indexes) {
        const at = columns.indexOf(idx.column);
        const v = at >= 0 && at < values.length ? values[at] : null;
        if (v === null || v === undefined) continue;
        if (idx.isUnique) {
          if (typeof v === 'object') continue;
          unique.get(idx.column)!.set(`${typeof v}:${String(v)}`, String(pk));
        } else {
          plain.get(idx.column)!.add(nonUniqueEntryKey(v, pk, idx.sortable));
        }
      }
    });
    checkCount(table.rowCount, found, `Table "${table.name}"`, ctx);

    for (const idx of table.indexes) {
      indexes++;
      const ictx = { table: table.name, index: idx.name };
      const label = `index "${idx.name}" on ${table.name}.${idx.column}`;
      const expectedUnique = unique.get(idx.column);
      const expectedPlain = plain.get(idx.column);
      let extra = 0;
      let firstExtra: Key | null = null;
      const entries = await walkTree(idx.rootPageId, label, ictx, (key, value) => {
        if (expectedUnique) {
          const k = `${typeof key}:${String(key)}`;
          const pk = expectedUnique.get(k);
          if (pk === undefined) {
            if (extra++ === 0) firstExtra = key;
            return;
          }
          const stored = value ? lenient.decode(value) : null;
          if (stored !== pk) report({ kind: 'index', ...ictx, message: `${label}: the entry for ${JSON.stringify(key)} points at row ${JSON.stringify(stored)}, but the row with that value is ${JSON.stringify(pk)}` });
          expectedUnique.delete(k);
        } else if (expectedPlain) {
          if (!expectedPlain.delete(String(key))) {
            if (extra++ === 0) firstExtra = key;
          }
        }
      });
      checkCount(idx.entryCount, entries, label, ictx);
      if (entries === null) continue;
      if (extra > 0) {
        report({ kind: 'index', ...ictx, message: `${label} has ${extra} entr${extra === 1 ? 'y' : 'ies'} with no matching row (first: ${JSON.stringify(firstExtra)})` });
      }
      const missing = (expectedUnique?.size ?? 0) + (expectedPlain?.size ?? 0);
      if (missing > 0) {
        const first = expectedUnique ? [...expectedUnique.keys()][0]?.replace(/^[a-z]+:/, '') : [...expectedPlain!][0];
        report({ kind: 'index', ...ictx, message: `${label} is missing ${missing} entr${missing === 1 ? 'y' : 'ies'} for rows that have a value (first: ${JSON.stringify(first)})` });
      }
    }
  }

  // ---------- Free list ----------
  for (let id = freeHead, steps = 0; id !== 0; steps++) {
    if (steps > count) {
      report({ kind: 'freelist', page: id, message: 'The free list goes round in a loop' });
      break;
    }
    if (!claim(id, 'the free list', 2)) break;
    const page = await read(id, 'the free list');
    if (!page) break;
    if (page[0] !== PageType.FREELIST) {
      report({ kind: 'freelist', page: id, message: `Page ${id} is on the free list but is not a free page (type ${page[0]}): a page in use could be handed out again` });
      break;
    }
    id = new DataView(page.buffer, page.byteOffset, PAGE_SIZE).getUint32(6, true);
  }

  // ---------- Every other page must still be readable (encrypted: its tag must check out) ----------
  let unused = 0;
  for (let id = 1; id < count; id++) {
    if (owner[id] !== 0) continue;
    unused++;
    if (source.encrypted) await read(id, 'not in use');
  }

  if (truncated) problems.push({ kind: 'page', message: `More than ${MAX_PROBLEMS} problems; only the first ${MAX_PROBLEMS} are listed` });
  return {
    ok: problems.length === 0,
    problems,
    stats: { pages: count, usedPages, freePages, unusedPages: unused, tables: tables.length, indexes, rows, encrypted: source.encrypted },
  };
}
