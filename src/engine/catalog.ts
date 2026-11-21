// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { ColumnDef } from '../parser/sql.js';
import { BTree } from '../btree/btree.js';
import { BufferPoolManager } from '../storage/buffer_pool.js';
import { CATALOG_ROOT_OFFSET, FLAG_ENCRYPTED, PageType } from '../storage/constants.js';
import { EncryptionError } from '../crypto/errors.js';
import { FormatError, headerFlags, inspectHeader, stampHeader } from '../storage/header.js';

export interface TableIndex {
  name: string;
  column: string;
  isUnique: boolean;
  /** Non-unique entries keep numbers in sort order, so ORDER BY can walk the index */
  sortable?: boolean;
  btree: BTree;
}

export interface TableSchema {
  name: string;
  columns: ColumnDef[];
  primaryKeyCol: string;
  autoIncrementCol?: string;
  nextAutoIncId: number;
  btree: BTree;
  indexes: Map<string, TableIndex>;
}

/** A stored SELECT that is read like a table (CREATE VIEW) */
export interface ViewDef {
  name: string;
  /** The SELECT as it was written */
  sql: string;
  /** Names for the result columns, when the view gives its own */
  columns?: string[];
}

interface PersistedViewMeta extends ViewDef {
  kind: 'view';
}

/**
 * Views live in the catalog tree next to the tables, under keys no table name can have (table
 * names from SQL are words; this prefix starts with a control character).
 */
const VIEW_KEY_PREFIX = '\u0001view:';

interface PersistedTableMeta {
  name: string;
  columns: ColumnDef[];
  primaryKeyCol: string;
  autoIncrementCol?: string;
  nextAutoIncId: number;
  rootPageId: number;
  /** Number of rows (absent in files written before row counts were tracked) */
  rowCount?: number;
  indexes: {
    name: string;
    column: string;
    isUnique: boolean;
    rootPageId: number;
    entryCount?: number;
    sortable?: boolean;
  }[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fingerprint(schema: TableSchema): string {
  let s = `${schema.btree.rootPageId}:${schema.btree.knownCount}:${schema.nextAutoIncId}:${schema.columns.length}`;
  for (const idx of schema.indexes.values()) s += `|${idx.name}:${idx.btree.rootPageId}:${idx.btree.knownCount}`;
  return s;
}

export class Catalog {
  private bpm: BufferPoolManager;
  private tables: Map<string, TableSchema> = new Map();
  private views: Map<string, ViewDef> = new Map();
  private catalogBTree: BTree | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  // Last JSON written to the catalog per table, to skip redundant rewrites
  private lastSavedMeta: Map<string, string> = new Map();
  /** Cheap summary of what changes between commits (roots, counts, ids, columns) */
  private lastFingerprint: Map<string, string> = new Map();

  /** Flags word from the file header (see FLAG_ENCRYPTED); 0 until the header has been read */
  public headerFlags = 0;
  /**
   * Flags a new file's header gets, and that an existing header must have (set to FLAG_ENCRYPTED
   * by the database once it knows the file is encrypted, before the header is read)
   */
  public fileFlags = 0;
  /** How to call this database in error messages (its path) */
  private name: string;

  constructor(bpm: BufferPoolManager, name = 'database') {
    this.bpm = bpm;
    this.name = name;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    // Share a single in-flight initialization between concurrent callers
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    // Check Page 0 for catalog root pointer
    const page0 = await this.bpm.getPage(0);
    const view = page0.view;

    let catRootPageId = view.getUint32(CATALOG_ROOT_OFFSET, true);
    // Recognise the file by its content before trusting anything in it
    let state;
    try {
      state = inspectHeader(page0.buffer, this.name);
      if (state === 'v1') {
        // File databases are upgraded before this point (storage/upgrade.ts)
        throw new FormatError(`"${this.name}" is in the old file format (v1) and has not been upgraded; open it through new Antopus(path)`);
      }
      if (state === 'v2' && (headerFlags(page0.buffer) & FLAG_ENCRYPTED) !== (this.fileFlags & FLAG_ENCRYPTED)) {
        // The header page says one thing and the way the file was opened another. Reading on
        // would mean treating encrypted bytes as pages (or the other way round), or starting a
        // new database over the old one
        if (this.fileFlags & FLAG_ENCRYPTED) {
          throw new EncryptionError('TAMPERED', `"${this.name}" is opened as an encrypted database, but its header page says it is not: the file was changed`);
        }
        throw new EncryptionError('KEY_REQUIRED', `"${this.name}" is encrypted (another process encrypted it, or its header was changed); open it with encryptionKey`);
      }
    } catch (err) {
      this.bpm.unpinPage(page0.id);
      this.initPromise = null;
      throw err;
    }

    // (A header without a catalog cannot be committed; if one is ever found, start the catalog)
    if (state === 'blank' || catRootPageId === 0) {
      // First time initialization: write the identity (magic, version, flags, stamp) and
      // allocate the catalog BTree
      page0.type = PageType.DB_HEADER;
      stampHeader(page0.buffer, this.fileFlags);
      this.headerFlags = this.fileFlags;

      // Create Catalog BTree
      const catTree = await BTree.create(this.bpm);
      catRootPageId = catTree.rootPageId;
      view.setUint32(CATALOG_ROOT_OFFSET, catRootPageId, true);
      this.catalogBTree = catTree;
      page0.isDirty = true;
      this.bpm.unpinPage(page0.id, true);
    } else {
      this.headerFlags = headerFlags(page0.buffer);
      this.bpm.unpinPage(page0.id);
      this.catalogBTree = new BTree(this.bpm, catRootPageId);
      const stored = await this.readCatalog();
      for (const meta of stored.tables) {
        this.tables.set(meta.name, this.fromMeta(meta));
        this.lastSavedMeta.set(meta.name, JSON.stringify(this.buildMeta(this.tables.get(meta.name)!)));
      }
      for (const view of stored.views) this.views.set(view.name, view);
    }

    this.initialized = true;
  }

  private async readCatalog(): Promise<{ tables: PersistedTableMeta[]; views: ViewDef[] }> {
    const tables: PersistedTableMeta[] = [];
    const views: ViewDef[] = [];
    for await (const entry of this.catalogBTree!.scan()) {
      try {
        const meta = JSON.parse(decoder.decode(entry.value));
        if (meta && meta.kind === 'view') {
          if (typeof meta.name === 'string' && typeof meta.sql === 'string') {
            views.push({ name: meta.name, sql: meta.sql, columns: Array.isArray(meta.columns) ? meta.columns.map(String) : undefined });
          }
        } else {
          tables.push(meta);
        }
      } catch (err) {
        console.error(`Failed to restore schema for table from catalog:`, err);
      }
    }
    return { tables, views };
  }

  private fromMeta(meta: PersistedTableMeta): TableSchema {
    const indexes = new Map<string, TableIndex>();
    for (const idxMeta of meta.indexes || []) {
      indexes.set(idxMeta.column, {
        name: idxMeta.name,
        column: idxMeta.column,
        isUnique: idxMeta.isUnique,
        sortable: idxMeta.sortable,
        btree: new BTree(this.bpm, idxMeta.rootPageId, idxMeta.entryCount ?? null),
      });
    }
    return {
      name: meta.name,
      columns: meta.columns,
      primaryKeyCol: meta.primaryKeyCol,
      autoIncrementCol: meta.autoIncrementCol,
      nextAutoIncId: meta.nextAutoIncId || 1,
      btree: new BTree(this.bpm, meta.rootPageId, meta.rowCount ?? null),
      indexes,
    };
  }

  /**
   * Re-read every table from the (restored) pages after a transaction rolled back. Existing
   * TableSchema and BTree objects are updated in place, so references held elsewhere stay valid.
   */
  async reload(): Promise<void> {
    if (!this.initialized) {
      this.initPromise = null;
      this.tables.clear();
      this.views.clear();
      this.lastSavedMeta.clear();
      return;
    }
    const page0 = await this.bpm.getPage(0);
    const root = page0.view.getUint32(12, true);
    this.bpm.unpinPage(0);
    if (root === 0) {
      // Rolled back the creation of the database itself
      this.initialized = false;
      this.initPromise = null;
      this.catalogBTree = null;
      this.tables.clear();
      this.views.clear();
      this.lastSavedMeta.clear();
      return;
    }
    this.catalogBTree = new BTree(this.bpm, root);
    this.lastFingerprint.clear();
    const stored = await this.readCatalog();
    const metas = stored.tables;
    this.views.clear();
    for (const view of stored.views) this.views.set(view.name, view);
    const seen = new Set<string>();
    for (const meta of metas) {
      seen.add(meta.name);
      const fresh = this.fromMeta(meta);
      const existing = this.tables.get(meta.name);
      if (existing) {
        existing.columns = fresh.columns;
        existing.primaryKeyCol = fresh.primaryKeyCol;
        existing.autoIncrementCol = fresh.autoIncrementCol;
        existing.nextAutoIncId = fresh.nextAutoIncId;
        existing.btree.reset(meta.rootPageId, meta.rowCount ?? null);
        for (const [column, index] of fresh.indexes) {
          const old = existing.indexes.get(column);
          if (old && old.name === index.name) {
            old.btree.reset(index.btree.rootPageId, index.btree.knownCount);
            old.sortable = index.sortable;
          }
          else existing.indexes.set(column, index);
        }
        for (const column of [...existing.indexes.keys()]) {
          if (!fresh.indexes.has(column)) existing.indexes.delete(column);
        }
      } else {
        this.tables.set(meta.name, fresh);
      }
      this.lastSavedMeta.set(meta.name, JSON.stringify(this.buildMeta(this.tables.get(meta.name)!)));
    }
    for (const name of [...this.tables.keys()]) {
      if (!seen.has(name)) {
        this.tables.delete(name);
        this.lastSavedMeta.delete(name);
      }
    }
  }

  async createTable(name: string, columns: ColumnDef[]): Promise<TableSchema> {
    await this.init();

    if (this.tables.has(name)) {
      throw new Error(`Table "${name}" already exists`);
    }
    if (this.views.has(name)) {
      throw new Error(`"${name}" is already the name of a view`);
    }

    // Determine PK column
    let pkCol = columns.find(c => c.isPrimaryKey)?.name;
    let autoIncCol = columns.find(c => c.isAutoIncrement)?.name;

    if (!pkCol) {
      pkCol = '_id';
      columns.unshift({
        name: '_id',
        type: 'INTEGER',
        isPrimaryKey: true,
        isAutoIncrement: true,
      });
      autoIncCol = '_id';
    }

    const btree = await BTree.create(this.bpm);
    const schema: TableSchema = {
      name,
      columns,
      primaryKeyCol: pkCol,
      autoIncrementCol: autoIncCol,
      nextAutoIncId: 1,
      btree,
      indexes: new Map(),
    };

    // Auto-create unique indexes for UNIQUE columns
    for (const col of columns) {
      if (col.isUnique && col.name !== pkCol) {
        const idxBtree = await BTree.create(this.bpm);
        schema.indexes.set(col.name, {
          name: `idx_${name}_${col.name}`,
          column: col.name,
          isUnique: true,
          btree: idxBtree,
        });
      }
    }

    this.tables.set(name, schema);

    // Persist schema to Catalog BTree
    await this.saveTableState(schema);

    return schema;
  }

  /**
   * Persist the metadata of a table if it changed since the last save
   * (root page ids move on B+ Tree root splits, auto-increment counter advances).
   */
  async saveTableState(schema: TableSchema): Promise<void> {
    if (!this.catalogBTree) return;
    const json = JSON.stringify(this.buildMeta(schema));
    if (this.lastSavedMeta.get(schema.name) === json) return;
    await this.writeCatalogEntry(schema.name, json);
  }

  /**
   * Persist metadata of every table that changed. Call before flushing pages to disk.
   */
  async persistAll(): Promise<void> {
    for (const schema of this.tables.values()) {
      // Runs on every commit: only serialize tables whose trees or counters moved
      const print = fingerprint(schema);
      if (this.lastFingerprint.get(schema.name) === print) continue;
      await this.saveTableState(schema);
      this.lastFingerprint.set(schema.name, print);
    }
  }

  private async writeCatalogEntry(name: string, json: string): Promise<void> {
    if (!this.catalogBTree) return;
    await this.putCatalogEntry(name, json);
    this.lastSavedMeta.set(name, json);
  }

  private async putCatalogEntry(key: string, json: string): Promise<void> {
    if (!this.catalogBTree) return;
    const rootBefore = this.catalogBTree.rootPageId;
    await this.catalogBTree.insert(key, encoder.encode(json), true);
    if (this.catalogBTree.rootPageId !== rootBefore) {
      await this.writeCatalogRootPointer(this.catalogBTree.rootPageId);
    }
  }

  private async writeCatalogRootPointer(rootPageId: number): Promise<void> {
    const page0 = await this.bpm.getPage(0);
    page0.view.setUint32(12, rootPageId, true);
    this.bpm.unpinPage(page0.id, true);
  }

  private buildMeta(schema: TableSchema): PersistedTableMeta {
    const persistedIndexes: PersistedTableMeta['indexes'] = [];
    for (const [, idx] of schema.indexes.entries()) {
      persistedIndexes.push({
        name: idx.name,
        column: idx.column,
        isUnique: idx.isUnique,
        rootPageId: idx.btree.rootPageId,
        entryCount: idx.btree.knownCount ?? undefined,
        sortable: idx.sortable || undefined,
      });
    }

    return {
      name: schema.name,
      columns: schema.columns,
      primaryKeyCol: schema.primaryKeyCol,
      autoIncrementCol: schema.autoIncrementCol,
      nextAutoIncId: schema.nextAutoIncId,
      rootPageId: schema.btree.rootPageId,
      rowCount: schema.btree.knownCount ?? undefined,
      indexes: persistedIndexes,
    };
  }

  /**
   * Add an index on one column. The caller fills it (see QueryExecutor CREATE INDEX).
   */
  async addIndex(tableName: string, indexName: string, column: string, isUnique: boolean): Promise<TableIndex> {
    const schema = this.tables.get(tableName);
    if (!schema) throw new Error(`Table "${tableName}" does not exist`);
    if (!schema.columns.some(c => c.name === column)) {
      throw new Error(`Column "${column}" does not exist in "${tableName}"`);
    }
    if (schema.indexes.has(column)) {
      throw new Error(`Column "${tableName}.${column}" already has an index (${schema.indexes.get(column)!.name})`);
    }
    for (const table of this.tables.values()) {
      for (const idx of table.indexes.values()) {
        if (idx.name === indexName) throw new Error(`Index "${indexName}" already exists`);
      }
    }
    const index: TableIndex = { name: indexName, column, isUnique, sortable: true, btree: await BTree.create(this.bpm) };
    schema.indexes.set(column, index);
    await this.saveTableState(schema);
    return index;
  }

  /** Remove an index that could not be built (e.g. duplicate values for a UNIQUE index) */
  async removeIndex(tableName: string, column: string): Promise<void> {
    const schema = this.tables.get(tableName);
    if (schema?.indexes.delete(column)) await this.saveTableState(schema);
  }

  /**
   * Point a table (and its indexes) at fresh, empty B+ Trees. Used to rebuild a damaged
   * table from entries read out of the old tree; the old pages are not reused.
   */
  async resetTableTree(name: string): Promise<TableSchema> {
    const schema = this.tables.get(name);
    if (!schema) throw new Error(`Table "${name}" does not exist`);
    schema.btree = await BTree.create(this.bpm);
    for (const index of schema.indexes.values()) {
      index.btree = await BTree.create(this.bpm);
    }
    await this.saveTableState(schema);
    return schema;
  }

  /** Every table, including internal storage tables */
  allTables(): TableSchema[] {
    return [...this.tables.values()];
  }

  getTable(name: string): TableSchema | undefined {
    return this.tables.get(name);
  }

  async dropTable(name: string): Promise<boolean> {
    await this.init();
    const deleted = this.tables.delete(name);
    this.lastSavedMeta.delete(name);
    this.lastFingerprint.delete(name);
    if (deleted && this.catalogBTree) {
      await this.catalogBTree.delete(name);
    }
    return deleted;
  }

  listTables(): string[] {
    return Array.from(this.tables.keys());
  }

  // ---------- Views ----------

  getView(name: string): ViewDef | undefined {
    return this.views.get(name);
  }

  listViews(): ViewDef[] {
    return [...this.views.values()];
  }

  async createView(view: ViewDef): Promise<void> {
    await this.init();
    if (this.tables.has(view.name)) throw new Error(`"${view.name}" is already the name of a table`);
    if (this.views.has(view.name)) throw new Error(`View "${view.name}" already exists`);
    const stored: PersistedViewMeta = { kind: 'view', name: view.name, sql: view.sql, columns: view.columns };
    await this.putCatalogEntry(VIEW_KEY_PREFIX + view.name, JSON.stringify(stored));
    this.views.set(view.name, { name: view.name, sql: view.sql, columns: view.columns });
  }

  async dropView(name: string): Promise<boolean> {
    await this.init();
    if (!this.views.delete(name)) return false;
    await this.catalogBTree?.delete(VIEW_KEY_PREFIX + name);
    return true;
  }

  // ---------- ALTER TABLE ----------

  /** Add a column at the end. Rows written before it simply have no value there (read as NULL). */
  async addColumn(tableName: string, column: ColumnDef): Promise<void> {
    const schema = this.requireTable(tableName);
    if (schema.columns.some(c => c.name === column.name)) throw new Error(`Column "${column.name}" already exists in "${tableName}"`);
    schema.columns.push({ ...column });
    if (column.isUnique) {
      schema.indexes.set(column.name, { name: this.freeIndexName(`idx_${tableName}_${column.name}`), column: column.name, isUnique: true, btree: await BTree.create(this.bpm) });
    }
    await this.saveTableState(schema);
  }

  /**
   * Rename a column. Rows hold their values by position, so no row is rewritten; the key and
   * index definitions that name the column are updated with it.
   */
  async renameColumn(tableName: string, from: string, to: string): Promise<void> {
    const schema = this.requireTable(tableName);
    const column = schema.columns.find(c => c.name === from);
    if (!column) throw new Error(`Column "${from}" does not exist in "${tableName}"`);
    if (schema.columns.some(c => c.name === to)) throw new Error(`Column "${to}" already exists in "${tableName}"`);
    column.name = to;
    if (schema.primaryKeyCol === from) schema.primaryKeyCol = to;
    if (schema.autoIncrementCol === from) schema.autoIncrementCol = to;
    const index = schema.indexes.get(from);
    if (index) {
      // Keep the order of the indexes as it was
      const entries = [...schema.indexes.entries()].map(([key, idx]) => [key === from ? to : key, idx] as const);
      schema.indexes.clear();
      for (const [key, idx] of entries) schema.indexes.set(key, idx);
      index.column = to;
      // Indexes with the automatic name follow the column, so "CREATE INDEX IF NOT EXISTS" and the ORM still find them
      if (index.name === `idx_${tableName}_${from}`) index.name = this.freeIndexName(`idx_${tableName}_${to}`, index);
    }
    await this.saveTableState(schema);
  }

  /** Rename a table: same rows, indexes and counters under the new name */
  async renameTable(from: string, to: string): Promise<void> {
    const schema = this.requireTable(from);
    if (this.tables.has(to)) throw new Error(`Table "${to}" already exists`);
    if (this.views.has(to)) throw new Error(`"${to}" is already the name of a view`);
    // Keep the order of the tables as it was
    const entries = [...this.tables.entries()].map(([key, t]) => [key === from ? to : key, t] as const);
    this.tables.clear();
    for (const [key, t] of entries) this.tables.set(key, t);
    schema.name = to;
    for (const index of schema.indexes.values()) {
      if (index.name === `idx_${from}_${index.column}`) index.name = this.freeIndexName(`idx_${to}_${index.column}`, index);
    }
    this.lastSavedMeta.delete(from);
    this.lastFingerprint.delete(from);
    await this.catalogBTree?.delete(from);
    await this.saveTableState(schema);
  }

  private requireTable(name: string): TableSchema {
    const schema = this.tables.get(name);
    if (!schema) throw new Error(`Table "${name}" does not exist`);
    return schema;
  }

  /** `wanted` if no other index has that name, else the name with a number added */
  private freeIndexName(wanted: string, self?: TableIndex): string {
    const taken = new Set<string>();
    for (const table of this.tables.values()) {
      for (const idx of table.indexes.values()) if (idx !== self) taken.add(idx.name);
    }
    let name = wanted;
    for (let n = 2; taken.has(name); n++) name = `${wanted}_${n}`;
    return name;
  }
}
