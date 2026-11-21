// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Storage of the property graph: five tables, written and read through their B+ Trees.
 *
 *   _antopus_graph_records  id INTEGER PK, label TEXT, data JSON, vectors JSON, createdAt, updatedAt
 *                           index on label (records of a label)
 *   _antopus_graph_edges    id INTEGER PK, from, to, type, data JSON, fromLabel, toLabel,
 *                           outKey = "from|type|to" (indexed), inKey = "to|type|from" (indexed)
 *   _antopus_graph_props    id INTEGER PK, name, type, label, count   indexes on name and label
 *   _antopus_graph_values   k TEXT PK = "<prop id>\0<value>\0<record id>", record, prop
 *   _antopus_graph_stats    key TEXT PK ("L|label", "R|type|fromLabel|toLabel"), count
 *
 * A property is one (label, name, type) triple. The value table is the link between records
 * and properties: its keys are ordered by property, then value (in an order-preserving text
 * form), then record, so "records of label L whose P equals / lies between / starts with" and
 * "records having P" are range reads of one tree. The edge indexes hold the far end in the key,
 * so following relationships (by type, in either direction) never reads an edge row.
 */
import type { Catalog, TableSchema } from '../engine/catalog.js';
import type { QueryExecutor } from '../engine/executor.js';
import { indexValuePart, type Row } from '../engine/values.js';
import { RecordCodec } from '../storage/record.js';
import { RLSEngine, SYSTEM_CONTEXT, type SecurityAction } from '../rls/rls.js';
import type { ColumnDef } from '../parser/sql.js';
import { GraphError, valueEntries, type GraphValue, type PropType, type ValueEntry } from './values.js';

export const GRAPH_TABLE_PREFIX = '_antopus_graph_';
export const RECORDS = '_antopus_graph_records';
export const EDGES = '_antopus_graph_edges';
export const PROPS = '_antopus_graph_props';
export const VALUES = '_antopus_graph_values';
export const STATS = '_antopus_graph_stats';
export const GRAPH_TABLES = [RECORDS, EDGES, PROPS, VALUES, STATS] as const;

const TABLES: { name: string; columns: ColumnDef[]; indexes: string[] }[] = [
  {
    name: RECORDS,
    columns: [
      { name: 'id', type: 'INTEGER', isPrimaryKey: true, isAutoIncrement: true },
      { name: 'label', type: 'TEXT', isNotNull: true },
      { name: 'data', type: 'JSON' },
      { name: 'vectors', type: 'JSON' },
      { name: 'createdAt', type: 'INTEGER' },
      { name: 'updatedAt', type: 'INTEGER' },
    ],
    indexes: ['label'],
  },
  {
    name: EDGES,
    columns: [
      { name: 'id', type: 'INTEGER', isPrimaryKey: true, isAutoIncrement: true },
      { name: 'from', type: 'INTEGER', isNotNull: true },
      { name: 'to', type: 'INTEGER', isNotNull: true },
      { name: 'type', type: 'TEXT', isNotNull: true },
      { name: 'data', type: 'JSON' },
      { name: 'fromLabel', type: 'TEXT' },
      { name: 'toLabel', type: 'TEXT' },
      { name: 'outKey', type: 'TEXT', isNotNull: true },
      { name: 'inKey', type: 'TEXT', isNotNull: true },
    ],
    indexes: ['outKey', 'inKey'],
  },
  {
    name: PROPS,
    columns: [
      { name: 'id', type: 'INTEGER', isPrimaryKey: true, isAutoIncrement: true },
      { name: 'name', type: 'TEXT', isNotNull: true },
      { name: 'type', type: 'TEXT', isNotNull: true },
      { name: 'label', type: 'TEXT', isNotNull: true },
      { name: 'count', type: 'INTEGER' },
    ],
    indexes: ['name', 'label'],
  },
  {
    name: VALUES,
    columns: [
      { name: 'k', type: 'TEXT', isPrimaryKey: true },
      { name: 'record', type: 'INTEGER' },
      { name: 'prop', type: 'INTEGER' },
    ],
    indexes: [],
  },
  {
    name: STATS,
    columns: [
      { name: 'key', type: 'TEXT', isPrimaryKey: true },
      { name: 'count', type: 'INTEGER' },
    ],
    indexes: [],
  },
];

/** What the graph needs from the database */
export interface GraphHost {
  catalog: Catalog;
  executor: QueryExecutor;
  /** The database's row-level security (graph policies are mirrored onto the graph tables there) */
  rls: RLSEngine;
  /** Waits for the database to open and picks up other processes' commits */
  ready(): Promise<void>;
  /** Runs fn in one transaction (joins the caller's) */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Runs a read so it sees one committed state, even while other processes write */
  read<T>(fn: () => Promise<T>): Promise<T>;
}

/** A record as stored */
export interface RecordRow {
  id: number;
  label: string;
  data: Record<string, GraphValue>;
  /** Names of the properties that hold vectors */
  vectors: string[] | null;
  createdAt: number;
  updatedAt: number;
}

/** A relationship as stored */
export interface EdgeRow {
  id: number;
  from: number;
  to: number;
  type: string;
  data: Record<string, GraphValue> | null;
  fromLabel: string;
  toLabel: string;
}

/** One relationship seen from one of its ends, read from an edge index alone */
export interface Adjacent {
  edge: number;
  /** The record at the other end */
  other: number;
  type: string;
  /** 'out': the relationship starts at this record */
  dir: 'out' | 'in';
}

export interface PropInfo {
  id: number;
  name: string;
  type: PropType;
  label: string;
}

/** A record about to be written, as handed to GraphHook.prepare (before the transaction) */
export interface PendingGraphRecord {
  label: string;
  data: Record<string, GraphValue>;
  vectors: string[];
}

/** A record that was added, changed or removed, as handed to GraphHook.changed (inside the transaction) */
export interface GraphChange {
  kind: 'add' | 'set' | 'remove';
  id: number;
  label: string;
  /** The properties after the change (null for remove) */
  data: Record<string, GraphValue> | null;
  /** The properties before the change (null for add) */
  old: Record<string, GraphValue> | null;
  vectors: string[];
  /** The object given to prepare() for this record, when there was one */
  pending?: PendingGraphRecord;
}

/**
 * @internal A hook on record writes (for indexes kept outside these tables, such as embeddings).
 * prepare() runs before the write transaction takes the lock (slow work, such as calling an
 * embedding service, goes there); changed() runs inside the transaction right after the record
 * row is written, so whatever it writes commits or rolls back with the record. changed() may
 * write its own tables (through the executor), but must not call graph write methods: graph
 * writes take turns, so it would wait for itself.
 */
export interface GraphHook {
  prepare?(records: PendingGraphRecord[]): Promise<void>;
  changed?(change: GraphChange): Promise<void>;
}

/** @internal What the graph uses of the AI layer (loaded on demand) */
export interface GraphAi {
  indexProperty(name: string, opts: { label?: string }): Promise<{ name: string; created: boolean }>;
  graphSearch(graph: any, query: any): Promise<any[]>;
}

const SEP = '\u0000';

/** Key of an entry in the value table */
export function valueKey(prop: number, enc: string, record: number): string {
  return `${prop}${SEP}${enc}${SEP}${record}`;
}

/** The record id at the end of a value-table key */
export function recordOfKey(key: string): number {
  return Number(key.slice(key.lastIndexOf(SEP) + 1));
}

/** The value part of a value-table key (between the property id and the record id) */
export function encOfKey(key: string, prefixLength: number): string {
  return key.slice(prefixLength, key.lastIndexOf(SEP));
}

const toNumber = (v: unknown) => (typeof v === 'number' ? v : Number(v));

export class GraphStore {
  /** Graph policies, by label (the same engine as SQL policies, with labels for table names) */
  readonly policies = new RLSEngine();
  private mirrored = false;
  readonly hooks = new Set<GraphHook>();
  /** @internal Loads the AI layer (indexProperty, search); set by the database */
  aiLoader: (() => Promise<GraphAi>) | null = null;

  // Properties by (label, name, type) and by id. Rows of the property table are never deleted
  // and ids only grow, so the cache only has to read rows past the highest id it knows; after a
  // rollback it starts over.
  private propsByKey = new Map<string, number>();
  private propsById = new Map<number, PropInfo>();
  private propsMaxId = 0;
  private propsToken = -1;

  // Changes to counts, applied once at the end of each write
  private propDelta = new Map<number, number>();
  private statDelta = new Map<string, number>();

  // Graph writes take turns even inside one transaction (several calls may run at once in a
  // db.transaction): the counts and the property cache are changed by one write at a time
  private writeTail: Promise<unknown> = Promise.resolve();

  constructor(readonly host: GraphHost) {}

  /** Run fn after every graph write that started before it (inside the caller's transaction) */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeTail.then(fn);
    this.writeTail = run.catch(() => {});
    return run;
  }

  // ---------- Tables ----------

  table(name: string): TableSchema | undefined {
    return this.host.catalog.getTable(name);
  }

  /** Create whichever graph tables are missing (inside the write transaction) */
  async ensureTables(): Promise<void> {
    const catalog = this.host.catalog;
    for (const def of TABLES) {
      if (catalog.getTable(def.name)) continue;
      await catalog.createTable(def.name, def.columns.map(c => ({ ...c })));
      for (const column of def.indexes) await catalog.addIndex(def.name, `idx_${def.name}_${column}`, column, false);
    }
  }

  /** Forget cached state after a rollback (the rolled-back transaction may have added properties) */
  reset(): void {
    this.propsByKey.clear();
    this.propsById.clear();
    this.propsMaxId = 0;
    this.propsToken = -1;
    this.propDelta.clear();
    this.statDelta.clear();
  }

  // ---------- Policies ----------

  /**
   * The graph tables are also tables that SQL can read. Once any label has a policy, rows of
   * the record table are checked against the policies of their label for SQL too, and the other
   * graph tables (which would show hidden values and relationships) are closed to SQL; the graph
   * itself reads them under the system context.
   */
  mirrorPolicies(): void {
    if (this.mirrored) return;
    this.mirrored = true;
    const rls = this.host.rls;
    for (const action of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as SecurityAction[]) {
      rls.definePolicy(RECORDS, `graph_label_policies_${action.toLowerCase()}`, [action], (ctx, row: Row) => {
        const record = this.rowToRecord(row);
        return record !== null && this.policies.authorize(record.label, action, ctx, toPublic(record));
      });
    }
    for (const table of [EDGES, PROPS, VALUES, STATS]) {
      rls.definePolicy(table, 'graph_internal', ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], () => false);
    }
  }

  // ---------- Rows ----------

  rowToRecord(row: Row | null | undefined): RecordRow | null {
    if (!row) return null;
    const data = row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
    return {
      id: toNumber(row.id),
      label: String(row.label),
      data,
      vectors: Array.isArray(row.vectors) && row.vectors.length > 0 ? row.vectors.map(String) : null,
      createdAt: toNumber(row.createdAt ?? 0),
      updatedAt: toNumber(row.updatedAt ?? 0),
    };
  }

  private rowToEdge(row: Row): EdgeRow {
    return {
      id: toNumber(row.id),
      from: toNumber(row.from),
      to: toNumber(row.to),
      type: String(row.type),
      data: row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : null,
      fromLabel: String(row.fromLabel ?? ''),
      toLabel: String(row.toLabel ?? ''),
    };
  }

  async getRecord(id: number): Promise<RecordRow | null> {
    const table = this.table(RECORDS);
    if (!table || !Number.isSafeInteger(id)) return null;
    const raw = await table.btree.get(id);
    return raw ? this.rowToRecord(this.host.executor.deserializeRow(table, raw)) : null;
  }

  /** Records by id, read leaf by leaf in batches; missing ids are left out */
  async getRecords(ids: Iterable<number>): Promise<Map<number, RecordRow>> {
    const out = new Map<number, RecordRow>();
    const table = this.table(RECORDS);
    if (!table) return out;
    const keys = [...new Set(ids)].filter(Number.isSafeInteger).sort((a, b) => a - b);
    for (let at = 0; at < keys.length; at += 512) {
      const batch = keys.slice(at, at + 512);
      const raws = batch.length > 1 ? await table.btree.getMany(batch) : [await table.btree.get(batch[0])];
      for (let i = 0; i < batch.length; i++) {
        const raw = raws[i];
        if (raw) out.set(batch[i], this.rowToRecord(this.host.executor.deserializeRow(table, raw))!);
      }
    }
    return out;
  }

  async getEdges(ids: Iterable<number>): Promise<Map<number, EdgeRow>> {
    const out = new Map<number, EdgeRow>();
    const table = this.table(EDGES);
    if (!table) return out;
    const keys = [...new Set(ids)].filter(Number.isSafeInteger).sort((a, b) => a - b);
    for (let at = 0; at < keys.length; at += 512) {
      const batch = keys.slice(at, at + 512);
      const raws = batch.length > 1 ? await table.btree.getMany(batch) : [await table.btree.get(batch[0])];
      for (let i = 0; i < batch.length; i++) {
        const raw = raws[i];
        if (raw) out.set(batch[i], this.rowToEdge(this.host.executor.deserializeRow(table, raw)));
      }
    }
    return out;
  }

  /** Every record, in id order */
  async *scanRecords(): AsyncGenerator<RecordRow> {
    const table = this.table(RECORDS);
    if (!table) return;
    for await (const entry of table.btree.scan()) yield this.rowToRecord(this.host.executor.deserializeRow(table, entry.value))!;
  }

  async *scanEdges(): AsyncGenerator<EdgeRow> {
    const table = this.table(EDGES);
    if (!table) return;
    for await (const entry of table.btree.scan()) yield this.rowToEdge(this.host.executor.deserializeRow(table, entry.value));
  }

  /** Entries of a non-unique index whose (text) value starts with `prefix`, with their row keys */
  private async *indexPrefix(tableName: string, column: string, prefix: string): AsyncGenerator<{ key: string; pk: number }> {
    const index = this.table(tableName)?.indexes.get(column);
    if (!index) return;
    const start = indexValuePart(prefix, index.sortable);
    for await (const entry of index.btree.scan(start, undefined, { keysOnly: false })) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(start)) break;
      yield { key: entry.key, pk: toNumber(RecordCodec.decode(entry.value)[0]) };
    }
  }

  /** Ids of the records with a label, in id order (from the label index) */
  async *labelIds(label: string): AsyncGenerator<number> {
    // The exact value: the index adds "\0" + the row key after it
    const index = this.table(RECORDS)?.indexes.get('label');
    if (!index) return;
    const start = indexValuePart(label, index.sortable) + SEP;
    for await (const entry of index.btree.scan(start, undefined, { keysOnly: false })) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(start)) break;
      yield toNumber(RecordCodec.decode(entry.value)[0]);
    }
  }

  /**
   * The relationships at a record, from the edge indexes alone: outgoing ones through outKey
   * ("from|type|to"), incoming ones through inKey ("to|type|from"), optionally of some types.
   */
  async adjacent(id: number, direction: 'out' | 'in' | 'both', types: readonly string[] | null): Promise<Adjacent[]> {
    const out: Adjacent[] = [];
    const sides: ('out' | 'in')[] = direction === 'both' ? ['out', 'in'] : [direction];
    for (const dir of sides) {
      const column = dir === 'out' ? 'outKey' : 'inKey';
      const prefixes = types ? types.map(t => `${id}|${t}|`) : [`${id}|`];
      for (const prefix of prefixes) {
        for await (const { key, pk } of this.indexPrefix(EDGES, column, prefix)) {
          // key = "s" + "id|type|other" + "\0" + row key
          const text = key.slice(1, key.indexOf(SEP));
          const last = text.lastIndexOf('|');
          const first = text.indexOf('|');
          out.push({ edge: pk, other: Number(text.slice(last + 1)), type: text.slice(first + 1, last), dir });
        }
      }
    }
    return out;
  }

  // ---------- Properties ----------

  /** Bring the property cache up to date with the table (other processes may have added rows) */
  async syncProps(): Promise<void> {
    const table = this.table(PROPS);
    if (!table) {
      if (this.propsToken !== -1) this.reset();
      return;
    }
    if (table.nextAutoIncId === this.propsToken) return;
    for await (const entry of table.btree.scan(this.propsMaxId + 1)) {
      const row = this.host.executor.deserializeRow(table, entry.value);
      const info: PropInfo = { id: toNumber(row.id), name: String(row.name), type: row.type as PropType, label: String(row.label) };
      this.propsById.set(info.id, info);
      this.propsByKey.set(propKey(info.label, info.name, info.type), info.id);
      if (info.id > this.propsMaxId) this.propsMaxId = info.id;
    }
    this.propsToken = table.nextAutoIncId;
  }

  prop(id: number): PropInfo | undefined {
    return this.propsById.get(id);
  }

  propId(label: string, name: string, type: PropType): number | undefined {
    return this.propsByKey.get(propKey(label, name, type));
  }

  /** Properties with a name, of some labels (all labels when null) */
  propsNamed(name: string, labels: readonly string[] | null): PropInfo[] {
    const out: PropInfo[] = [];
    for (const info of this.propsById.values()) {
      if (info.name === name && (labels === null || labels.includes(info.label))) out.push(info);
    }
    return out;
  }

  /** Property rows (with their counts) of one label, through the label index, or all of them */
  async propRows(label?: string): Promise<(PropInfo & { count: number })[]> {
    const table = this.table(PROPS);
    if (!table) return [];
    const rows: Row[] = [];
    if (label !== undefined) {
      const index = table.indexes.get('label');
      if (!index) return [];
      const start = indexValuePart(label, index.sortable) + SEP;
      const ids: number[] = [];
      for await (const entry of index.btree.scan(start, undefined, { keysOnly: false })) {
        if (typeof entry.key !== 'string' || !entry.key.startsWith(start)) break;
        ids.push(toNumber(RecordCodec.decode(entry.value)[0]));
      }
      ids.sort((a, b) => a - b);
      const raws = ids.length ? await table.btree.getMany(ids) : [];
      for (const raw of raws) if (raw) rows.push(this.host.executor.deserializeRow(table, raw));
    } else {
      for await (const entry of table.btree.scan()) rows.push(this.host.executor.deserializeRow(table, entry.value));
    }
    return rows.map(row => ({ id: toNumber(row.id), name: String(row.name), type: row.type as PropType, label: String(row.label), count: toNumber(row.count ?? 0) }));
  }

  private async ensureProp(label: string, name: string, type: PropType): Promise<number> {
    const known = this.propId(label, name, type);
    if (known !== undefined) return known;
    const row = await this.host.executor.insertRow(PROPS, { name, type, label, count: 0 }, SYSTEM_CONTEXT);
    const info: PropInfo = { id: toNumber(row.id), name, type, label };
    this.propsById.set(info.id, info);
    this.propsByKey.set(propKey(label, name, type), info.id);
    if (info.id > this.propsMaxId) this.propsMaxId = info.id;
    this.propsToken = this.table(PROPS)!.nextAutoIncId;
    return info.id;
  }

  /**
   * Record ids from the value table of one property: keys from `start` (inclusive) while
   * `keep(enc)` holds for the value part (the scan stops at the first value it rejects).
   */
  async valueIds(prop: number, start: string, keep: (enc: string) => boolean, into: Set<number>): Promise<void> {
    const table = this.table(VALUES);
    if (!table) return;
    const prefix = `${prop}${SEP}`;
    for await (const entry of table.btree.scan(prefix + start, undefined, { keysOnly: true })) {
      const key = entry.key;
      if (typeof key !== 'string' || !key.startsWith(prefix)) break;
      if (!keep(encOfKey(key, prefix.length))) break;
      into.add(recordOfKey(key));
    }
  }

  /** Record ids with exactly this index value for a property */
  async exactIds(prop: number, enc: string, into: Set<number>): Promise<void> {
    const table = this.table(VALUES);
    if (!table) return;
    const prefix = `${prop}${SEP}${enc}${SEP}`;
    for await (const entry of table.btree.scan(prefix, undefined, { keysOnly: true })) {
      const key = entry.key;
      if (typeof key !== 'string' || !key.startsWith(prefix)) break;
      // The rest is the record id alone: a longer value that merely starts the same way is escaped differently
      const rest = key.slice(prefix.length);
      if (/^\d+$/.test(rest)) into.add(Number(rest));
    }
  }

  // ---------- Writes (inside a transaction) ----------

  /** Start of every write: tables exist, caches are current, no counts left from a failed write */
  async beginWrite(): Promise<void> {
    await this.ensureTables();
    this.propDelta.clear();
    this.statDelta.clear();
    await this.syncProps();
  }

  async insertRecord(label: string, data: Record<string, GraphValue>, vectors: string[], now: number, times?: { createdAt: number; updatedAt: number }): Promise<RecordRow> {
    const row = await this.host.executor.insertRow(
      RECORDS,
      { label, data, vectors: vectors.length ? vectors : null, createdAt: times?.createdAt ?? now, updatedAt: times?.updatedAt ?? now },
      SYSTEM_CONTEXT
    );
    const record = this.rowToRecord(row)!;
    await this.addValues(record.id, label, valueEntries(data, new Set(vectors)));
    this.bump(`L|${label}`, 1);
    return record;
  }

  async updateRecord(old: RecordRow, data: Record<string, GraphValue>, vectors: string[], now: number): Promise<RecordRow> {
    const updated: RecordRow = { ...old, data, vectors: vectors.length ? vectors : null, updatedAt: now };
    await this.host.executor.updateRow(RECORDS, this.recordToRow(old), this.recordToRow(updated));
    // Only the entries that differ move
    const before = valueEntries(old.data, new Set(old.vectors ?? []));
    const after = valueEntries(data, new Set(vectors));
    const id = (e: ValueEntry) => `${e.name}\u0000${e.type}\u0000${e.enc}`;
    const afterIds = new Set(after.map(id));
    const beforeIds = new Set(before.map(id));
    await this.removeValues(old.id, old.label, before.filter(e => !afterIds.has(id(e))), before);
    await this.addValues(old.id, old.label, after.filter(e => !beforeIds.has(id(e))), after.filter(e => beforeIds.has(id(e))));
    return updated;
  }

  async deleteRecord(record: RecordRow): Promise<void> {
    const entries = valueEntries(record.data, new Set(record.vectors ?? []));
    await this.removeValues(record.id, record.label, entries, entries);
    await this.host.executor.deleteRow(RECORDS, this.recordToRow(record));
    this.bump(`L|${record.label}`, -1);
  }

  private recordToRow(r: RecordRow): Row {
    return { id: r.id, label: r.label, data: r.data, vectors: r.vectors, createdAt: r.createdAt, updatedAt: r.updatedAt };
  }

  /**
   * Write value entries. `kept` are entries the record keeps from before: a property counts a
   * record once, so its count only grows for properties the record did not have yet.
   */
  private async addValues(id: number, label: string, entries: ValueEntry[], kept: ValueEntry[] = []): Promise<void> {
    if (entries.length === 0) return;
    const table = this.table(VALUES)!;
    const had = new Set<number>();
    for (const e of kept) {
      const pid = this.propId(label, e.name, e.type);
      if (pid !== undefined) had.add(pid);
    }
    const counted = new Set<number>();
    for (const e of entries) {
      const pid = await this.ensureProp(label, e.name, e.type);
      const k = valueKey(pid, e.enc, id);
      await table.btree.insert(k, RecordCodec.encode([k, id, pid]), true);
      if (!had.has(pid) && !counted.has(pid)) {
        counted.add(pid);
        this.propDelta.set(pid, (this.propDelta.get(pid) ?? 0) + 1);
      }
    }
  }

  /** Delete value entries; `all` is every entry the record had (a property stops counting it when none is left) */
  private async removeValues(id: number, label: string, entries: ValueEntry[], all: ValueEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const table = this.table(VALUES);
    if (!table) return;
    const removed = new Map<number, number>();
    const total = new Map<number, number>();
    for (const e of all) {
      const pid = this.propId(label, e.name, e.type);
      if (pid !== undefined) total.set(pid, (total.get(pid) ?? 0) + 1);
    }
    for (const e of entries) {
      const pid = this.propId(label, e.name, e.type);
      if (pid === undefined) continue;
      if (await table.btree.delete(valueKey(pid, e.enc, id))) removed.set(pid, (removed.get(pid) ?? 0) + 1);
    }
    for (const [pid, n] of removed) {
      if (n >= (total.get(pid) ?? 0)) this.propDelta.set(pid, (this.propDelta.get(pid) ?? 0) - 1);
    }
  }

  async insertEdge(from: RecordRow, to: RecordRow, type: string, data: Record<string, GraphValue> | null): Promise<EdgeRow> {
    const row = await this.host.executor.insertRow(
      EDGES,
      { from: from.id, to: to.id, type, data, fromLabel: from.label, toLabel: to.label, outKey: `${from.id}|${type}|${to.id}`, inKey: `${to.id}|${type}|${from.id}` },
      SYSTEM_CONTEXT
    );
    this.bump(`R|${type}|${from.label}|${to.label}`, 1);
    return this.rowToEdge(row);
  }

  async updateEdgeData(edge: EdgeRow, data: Record<string, GraphValue> | null): Promise<EdgeRow> {
    const table = this.table(EDGES)!;
    const raw = await table.btree.get(edge.id);
    if (!raw) return edge;
    const row = this.host.executor.deserializeRow(table, raw);
    await this.host.executor.updateRow(EDGES, row, { ...row, data });
    return { ...edge, data };
  }

  async deleteEdge(edge: EdgeRow): Promise<void> {
    const table = this.table(EDGES)!;
    const raw = await table.btree.get(edge.id);
    if (!raw) return;
    await this.host.executor.deleteRow(EDGES, this.host.executor.deserializeRow(table, raw));
    this.bump(`R|${edge.type}|${edge.fromLabel}|${edge.toLabel}`, -1);
  }

  private bump(key: string, by: number): void {
    this.statDelta.set(key, (this.statDelta.get(key) ?? 0) + by);
  }

  /** End of every write: apply the counted changes to the property and statistics rows */
  async finishWrite(): Promise<void> {
    const executor = this.host.executor;
    const props = this.table(PROPS)!;
    for (const [pid, delta] of [...this.propDelta].sort((a, b) => a[0] - b[0])) {
      if (delta === 0) continue;
      const raw = await props.btree.get(pid);
      if (!raw) continue;
      const row = executor.deserializeRow(props, raw);
      await executor.updateRow(PROPS, row, { ...row, count: Math.max(0, toNumber(row.count ?? 0) + delta) });
    }
    const stats = this.table(STATS)!;
    for (const [key, delta] of [...this.statDelta].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (delta === 0) continue;
      const raw = await stats.btree.get(key);
      const row = raw ? executor.deserializeRow(stats, raw) : null;
      const count = (row ? toNumber(row.count ?? 0) : 0) + delta;
      if (row && count <= 0) await executor.deleteRow(STATS, row);
      else if (row) await executor.updateRow(STATS, row, { ...row, count });
      else if (count > 0) await executor.insertRow(STATS, { key, count }, SYSTEM_CONTEXT);
    }
    this.propDelta.clear();
    this.statDelta.clear();
  }

  /** Counters with a key prefix ("L|" labels, "R|" relationships) */
  async stats(prefix: string): Promise<{ key: string; count: number }[]> {
    const table = this.table(STATS);
    if (!table) return [];
    const out: { key: string; count: number }[] = [];
    for await (const entry of table.btree.scan(prefix)) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) break;
      const row = this.host.executor.deserializeRow(table, entry.value);
      out.push({ key: entry.key, count: toNumber(row.count ?? 0) });
    }
    return out;
  }

  // ---------- Hooks ----------

  /** @internal See GraphHook. Returns a function that removes the hook. */
  addHook(hook: GraphHook): () => void {
    this.hooks.add(hook);
    return () => this.hooks.delete(hook);
  }

  async prepare(records: PendingGraphRecord[]): Promise<void> {
    if (records.length === 0) return;
    for (const hook of this.hooks) if (hook.prepare) await hook.prepare(records);
  }

  async changed(change: GraphChange): Promise<void> {
    for (const hook of this.hooks) if (hook.changed) await hook.changed(change);
  }
}

function propKey(label: string, name: string, type: string): string {
  return `${label}\u0000${name}\u0000${type}`;
}

/** The record as the app sees it: { $id, $label, ...properties, $createdAt, $updatedAt } */
export function toPublic(r: RecordRow): GraphRecord {
  const out: Record<string, unknown> = { $id: r.id, $label: r.label };
  for (const key of Object.keys(r.data)) {
    const v = r.data[key];
    out[key] = Array.isArray(v) ? [...v] : v;
  }
  out.$createdAt = r.createdAt;
  out.$updatedAt = r.updatedAt;
  return out as GraphRecord;
}

/** A record of the graph: its id, label, properties and times (ms since 1970) */
export type GraphRecord = {
  $id: number;
  $label: string;
  $createdAt: number;
  $updatedAt: number;
  [property: string]: GraphValue | GraphRecord | GraphRecord[] | undefined;
};

export function notFound(id: unknown, where: string): GraphError {
  return new GraphError('NOT_FOUND', `${where}: no record with id ${String(id).slice(0, 40)}`);
}
