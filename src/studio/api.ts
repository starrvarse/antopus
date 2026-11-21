// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Studio API added in 0.3.0: overview, views, EXPLAIN, the property graph (view, expand,
 * properties), semantic search, and the key-value browser.
 *
 * Every endpoint here reads through the public database API (db.graph, db.kv, db.query ...), so
 * row-level security applies exactly as it does for the app: the graph is read through db.graph
 * (or db.graph.as(context) when the request gives a context), never through SQL on the graph
 * tables, so a record a policy hides does not show up in the picture, in a neighbour list, in
 * property counts or in search results.
 *
 * Input rules: names (labels, properties, tables, views, vector indexes) are checked against
 * what the database says exists before anything is done with them, and only a name that also
 * matches a plain identifier pattern is ever put into SQL text; values always go in as
 * parameters. Bodies are capped (see server.ts), JSON is parsed with prototype keys dropped,
 * and every list has an upper bound.
 */
import * as fs from 'node:fs';
import type * as http from 'node:http';
import type { Antopus } from '../index.js';
import type { Graph } from '../graph/graph.js';
import { SQLParser } from '../parser/sql.js';
import { RecordCodec } from '../storage/record.js';

/** A request the API refuses: the status and a message for the page */
export class StudioError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'StudioError';
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KV_TABLE = '_antopus_kv';
const KV_SEP = '\u0000';
const MAX_CONTEXT_CHARS = 4096;
const MAX_SQL_CHARS = 100_000;
const MAX_QUERY_CHARS = 2000;

/** JSON.parse that drops __proto__ / constructor / prototype keys (so nothing can reach a prototype) */
export function safeJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text, (key, value) => (key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value));
  } catch {
    throw new StudioError(400, `${what} is not valid JSON`);
  }
}

/** The row-level security context of a request (?context=<json> or { context } in a body), or undefined */
function contextOf(raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string') {
    if (raw.length > MAX_CONTEXT_CHARS) throw new StudioError(400, `The context is longer than ${MAX_CONTEXT_CHARS} characters`);
    return safeJson(raw, 'The context');
  }
  if (JSON.stringify(raw).length > MAX_CONTEXT_CHARS) throw new StudioError(400, `The context is longer than ${MAX_CONTEXT_CHARS} characters`);
  return raw;
}

function intParam(value: string | null | undefined | unknown, what: string, def: number, min: number, max: number): number {
  if (value === null || value === undefined || value === '') return def;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new StudioError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

function textParam(value: unknown, what: string, max: number, required = true): string {
  if (value === undefined || value === null || value === '') {
    if (required) throw new StudioError(400, `${what} is missing`);
    return '';
  }
  if (typeof value !== 'string') throw new StudioError(400, `${what} must be text`);
  if (value.length > max) throw new StudioError(400, `${what} is longer than ${max} characters`);
  return value;
}

/** Values made fit for the page: long number lists (vectors) are summarised, bytes are described */
function displayValue(v: unknown, depth = 0): unknown {
  if (v instanceof Uint8Array) return { $bytes: v.byteLength };
  if (Array.isArray(v)) {
    if (v.length >= 8 && v.every(x => typeof x === 'number')) return { $vector: v.length };
    return v.slice(0, 50).map(x => displayValue(x, depth + 1));
  }
  if (v && typeof v === 'object') {
    if (depth > 6) return '…';
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = displayValue(x, depth + 1);
    return out;
  }
  return v;
}

function graphOf(db: Antopus, context: unknown): Graph {
  return context === undefined ? db.graph : db.graph.as(context);
}

/** A label the graph of this context knows, or a refusal (the graph's own checks run too) */
async function knownLabel(g: Graph, label: string): Promise<string> {
  const labels = await g.labels();
  if (!labels.some(l => l.label === label)) throw new StudioError(404, `No records with the label "${label.slice(0, 80)}"`);
  return label;
}

function send(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export interface ApiContext {
  db: Antopus;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  /** The request body as JSON (capped, prototype keys dropped); {} when empty */
  body(): Promise<Record<string, unknown>>;
  /** Whether a table is internal (not shown or edited as a table) */
  isInternal(name: string): boolean;
}

/** Handle one of the endpoints of this file; false when the path is not one of them */
export async function handleApi(c: ApiContext): Promise<boolean> {
  const { db, req, url } = c;
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const q = url.searchParams;
  const post = method === 'POST';

  switch (path) {
    case '/api/overview':
      send(c.res, await overview(c));
      return true;

    case '/api/views': {
      const views = await db.getViews();
      send(c.res, { views: views.map(v => ({ name: v.name, sql: v.sql, columns: v.columns ?? null })) });
      return true;
    }

    case '/api/views/rows': {
      const name = textParam(q.get('name'), 'The view name', 200);
      const view = (await db.getViews()).find(v => v.name === name);
      // Only a view that exists and has a plain name is put into the statement
      if (!view || !IDENTIFIER.test(view.name)) throw new StudioError(404, `View "${name.slice(0, 80)}" does not exist`);
      const limit = intParam(q.get('limit'), 'limit', 100, 1, 1000);
      const result = await db.query(`SELECT * FROM ${view.name} LIMIT ?;`, [limit], contextOf(q.get('context')));
      send(c.res, { rows: result.rows.map(r => displayValue(r)), limit });
      return true;
    }

    case '/api/explain': {
      if (!post) throw new StudioError(405, 'Use POST');
      const body = await c.body();
      let sql = textParam(body.sql, 'The statement', MAX_SQL_CHARS).trim().replace(/;\s*$/, '');
      if (!/^explain\b/i.test(sql)) sql = `EXPLAIN ${sql}`;
      // Parsed first: only EXPLAIN of one SELECT is run here (the parser refuses anything after it)
      let ast;
      try {
        ast = new SQLParser().parse(sql);
      } catch (err) {
        throw new StudioError(400, err instanceof Error ? err.message : String(err));
      }
      if (ast.type !== 'EXPLAIN') throw new StudioError(400, 'EXPLAIN works on one SELECT statement');
      const params = Array.isArray(body.params) ? body.params.slice(0, 1000) : [];
      const start = performance.now();
      const result = await db.query(sql, params, contextOf(body.context));
      send(c.res, { plan: result.rows, durationMs: (performance.now() - start).toFixed(2) });
      return true;
    }

    // ---------- Graph ----------

    case '/api/graph/schema': {
      const g = graphOf(db, contextOf(q.get('context')));
      send(c.res, { labels: await g.labels(), relations: await g.relations() });
      return true;
    }

    case '/api/graph/properties': {
      const g = graphOf(db, contextOf(q.get('context')));
      const label = q.get('label');
      const props = label ? await g.properties(await knownLabel(g, textParam(label, 'The label', 200))) : await g.properties();
      // Which properties are indexed for semantic search. A database with vector indexes has
      // its AI layer loaded from the start, so asking costs nothing; without any, it is not loaded.
      const indexed = (await db.getTableSchema('_antopus_vectors'))
        ? (await db.ai.status()).indexes.flatMap(i => (i.source.kind === 'graph' ? [{ label: i.source.label, name: i.source.prop }] : []))
        : [];
      send(c.res, { properties: props, indexed });
      return true;
    }

    case '/api/graph/view': {
      const g = graphOf(db, contextOf(q.get('context')));
      const label = q.get('label');
      const limit = intParam(q.get('limit'), 'limit', 30, 1, 200);
      const labels = label ? [await knownLabel(g, textParam(label, 'The label', 200))] : undefined;
      const roots = (await g.find({ ...(labels ? { labels } : {}), limit })) as Record<string, unknown>[];
      const nodes = new Map<number, unknown>();
      const edges = new Map<number, unknown>();
      for (const r of roots) nodes.set(r.$id as number, displayValue(r));
      // One step around each record, so the picture shows how they connect
      for (const r of roots) {
        if (nodes.size >= 300) break;
        for (const n of await g.neighbours(r.$id as number, { depth: 1, limit: 12 })) {
          nodes.set(n.record.$id, displayValue(n.record));
          edges.set(n.edge.id, displayValue(n.edge));
        }
      }
      send(c.res, { nodes: [...nodes.values()], edges: [...edges.values()], truncated: roots.length === limit });
      return true;
    }

    case '/api/graph/node': {
      const g = graphOf(db, contextOf(q.get('context')));
      const id = intParam(q.get('id'), 'id', -1, 1, Number.MAX_SAFE_INTEGER);
      const record = await g.get(id);
      if (!record) throw new StudioError(404, `No record with id ${id}`);
      const limit = intParam(q.get('limit'), 'limit', 50, 1, 500);
      const around = await g.neighbours(id, { depth: 1, limit });
      send(c.res, {
        record: displayValue(record),
        neighbours: around.map(n => ({ record: displayValue(n.record), edge: displayValue(n.edge) })),
        truncated: around.length === limit,
      });
      return true;
    }

    case '/api/graph/index-property': {
      if (!post) throw new StudioError(405, 'Use POST');
      const body = await c.body();
      const name = textParam(body.name, 'The property name', 200);
      const label = body.label === undefined || body.label === null || body.label === '' ? undefined : textParam(body.label, 'The label', 200);
      const g = db.graph;
      // Only a property the graph has (for that label) can be indexed from here
      const props = await g.properties(label);
      if (!props.some(p => p.name === name && p.type === 'string')) throw new StudioError(404, `No text property "${name.slice(0, 80)}"${label ? ` on ${label.slice(0, 80)}` : ''}`);
      send(c.res, await g.indexProperty(name, label === undefined ? {} : { label }));
      return true;
    }

    // ---------- Semantic search ----------

    case '/api/ai/status': {
      send(c.res, await db.ai.status());
      return true;
    }

    case '/api/ai/search': {
      if (!post) throw new StudioError(405, 'Use POST');
      send(c.res, await semanticSearch(db, await c.body()));
      return true;
    }

    // ---------- Key-value ----------

    case '/api/kv/namespaces':
      send(c.res, { namespaces: await kvNamespaces(db) });
      return true;

    case '/api/kv/keys': {
      const ns = kvNamespace(q.get('ns'));
      const prefix = textParam(q.get('prefix'), 'The prefix', 512, false);
      const limit = intParam(q.get('limit'), 'limit', 100, 1, 1000);
      send(c.res, await kvKeys(db, ns, prefix, limit));
      return true;
    }

    case '/api/kv/get': {
      const ns = kvNamespace(q.get('ns'));
      const key = textParam(q.get('key'), 'The key', 512);
      const store = ns ? db.kv.ns(ns) : db.kv;
      const value = await store.get(key);
      if (value === undefined) throw new StudioError(404, `No key "${key.slice(0, 80)}"${ns ? ` in namespace "${ns.slice(0, 40)}"` : ''}`);
      const bytes = value instanceof Uint8Array;
      send(c.res, {
        key,
        namespace: ns,
        type: bytes ? 'bytes' : value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value,
        value: bytes ? null : value,
        bytes: bytes ? { length: value.byteLength, hex: Buffer.from(value.subarray(0, 256)).toString('hex') } : null,
        expiresAt: await kvExpiry(db, ns, key),
      });
      return true;
    }

    case '/api/kv/delete': {
      if (!post) throw new StudioError(405, 'Use POST');
      const body = await c.body();
      const ns = kvNamespace(body.ns);
      const key = textParam(body.key, 'The key', 512);
      const store = ns ? db.kv.ns(ns) : db.kv;
      send(c.res, { deleted: await store.del(key) });
      return true;
    }
  }
  return false;
}

// ---------- Overview ----------

async function overview(c: ApiContext) {
  const { db } = c;
  const all = await db.getTables();
  const tables = [];
  let system = 0;
  for (const name of all) {
    if (c.isInternal(name)) {
      system++;
      continue;
    }
    const schema = await db.getTableSchema(name);
    tables.push({ name, rows: schema ? await schema.btree.count() : 0, columns: schema?.columns.length ?? 0, indexes: schema?.indexes.size ?? 0 });
  }
  let graph: { labels: { label: string; count: number }[]; relations: number; records: number } = { labels: [], relations: 0, records: 0 };
  if (all.includes('_antopus_graph_records')) {
    const labels = await db.graph.labels();
    const relations = await db.graph.relations();
    graph = { labels, relations: relations.reduce((s, r) => s + r.count, 0), records: labels.reduce((s, l) => s + l.count, 0) };
  }
  const kv = await db.getTableSchema(KV_TABLE);
  const vectors = await db.getTableSchema('_antopus_vectors');
  let fileBytes: number | null = null;
  if (db.path !== ':memory:') {
    try {
      fileBytes = fs.statSync(db.path).size;
    } catch {
      fileBytes = null;
    }
  }
  return {
    about: db.about(),
    fileBytes,
    tables,
    systemTables: system,
    views: (await db.getViews()).length,
    graph,
    kvKeys: kv ? await kv.btree.count() : 0,
    buckets: (await db.storage.listBuckets()).length,
    searchIndexes: (await db.search.listIndexes()).length,
    // Read from the file, so the overview never loads the AI layer
    vectorIndexes: vectors ? await vectors.btree.count() : 0,
    policies: db.getRLSEngine().listPolicies().reduce((s, t) => s + t.policies.length, 0),
  };
}

// ---------- Semantic search ----------

async function semanticSearch(db: Antopus, body: Record<string, unknown>) {
  const query = textParam(body.query, 'The search text', MAX_QUERY_CHARS);
  if (!query.trim()) throw new StudioError(400, 'The search text is empty');
  const indexName = textParam(body.index, 'The index', 300);
  const mode = body.mode === undefined ? 'hybrid' : body.mode;
  if (mode !== 'hybrid' && mode !== 'semantic' && mode !== 'text') throw new StudioError(400, `mode must be hybrid, semantic or text`);
  const limit = intParam(body.limit, 'limit', 10, 1, 100);
  const context = contextOf(body.context);
  const status = await db.ai.status();
  const index = status.indexes.find(i => i.name === indexName);
  if (!index) throw new StudioError(404, `No vector index "${indexName.slice(0, 80)}"`);
  const start = performance.now();
  const source = index.source;
  if (source.kind === 'graph') {
    const hits = await graphOf(db, context).search({
      query,
      mode,
      limit,
      property: source.prop,
      ...(source.label !== null ? { labels: source.label } : {}),
    });
    return { kind: 'graph', field: source.prop, hits: hits.map(h => displayValue(h)), durationMs: (performance.now() - start).toFixed(2), model: index.model };
  }
  // A model's embed field: nearest rows by meaning, then the rows themselves through SQL, so
  // the table's row-level security decides what comes back
  if (mode === 'text') throw new StudioError(400, 'Word search (mode text) is for graph indexes; use semantic for a table field');
  const schema = await db.getTableSchema(source.table);
  if (!schema || !IDENTIFIER.test(schema.name) || !IDENTIFIER.test(source.pk) || !schema.columns.some(col => col.name === source.pk)) {
    throw new StudioError(404, `The table of index "${indexName.slice(0, 80)}" is gone`);
  }
  const engine = await db.aiEngine();
  const ranked = await engine.nearest(index.name, query, Math.min(limit * 5, 500));
  const ids = ranked.map(h => (source.pkNumeric ? Number(h.id) : h.id));
  const rows = ids.length
    ? (await db.query(`SELECT * FROM ${schema.name} WHERE ${source.pk} IN (${ids.map(() => '?').join(', ')});`, ids, context)).rows
    : [];
  const byId = new Map(rows.map(r => [String(r[source.pk]), r]));
  const hits = [];
  for (const h of ranked) {
    const row = byId.get(h.id);
    if (!row) continue;
    hits.push({ ...(displayValue(row) as Record<string, unknown>), _score: Math.round(h.score * 1e6) / 1e6 });
    if (hits.length >= limit) break;
  }
  return { kind: 'table', table: schema.name, field: source.field, hits, durationMs: (performance.now() - start).toFixed(2), model: index.model };
}

// ---------- Key-value ----------

function kvNamespace(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new StudioError(400, 'The namespace must be text');
  if (raw.length > 128 || raw.includes(KV_SEP)) throw new StudioError(400, 'The namespace is not valid');
  return raw;
}

interface KvRow {
  key: string;
  type: string;
  bytes: number;
  preview: string;
  expiresAt: number | null;
}

/** Namespaces in use: one seek per namespace (skip-scan), so this costs the number of namespaces */
async function kvNamespaces(db: Antopus): Promise<{ name: string }[]> {
  const t = await db.getTableSchema(KV_TABLE);
  if (!t) return [];
  const out: { name: string }[] = [];
  let from = '';
  for (let i = 0; i < 1000; i++) {
    let next: string | null = null;
    for await (const entry of t.btree.scan(from, undefined, { keysOnly: true })) {
      next = String(entry.key);
      break;
    }
    if (next === null) break;
    const cut = next.indexOf(KV_SEP);
    const ns = cut >= 0 ? next.slice(0, cut) : next;
    out.push({ name: ns });
    // The next namespace starts after every key of this one (separator \0, so \u0001 is past them)
    from = ns + '\u0001';
  }
  return out;
}

async function kvKeys(db: Antopus, ns: string, prefix: string, limit: number): Promise<{ keys: KvRow[]; more: boolean }> {
  const t = await db.getTableSchema(KV_TABLE);
  if (!t) return { keys: [], more: false };
  const start = ns + KV_SEP + prefix;
  const now = Date.now();
  const keys: KvRow[] = [];
  let more = false;
  for await (const entry of t.btree.scan(start)) {
    const k = String(entry.key);
    if (!k.startsWith(start)) break;
    const [, type, bytes, exp] = RecordCodec.decode(entry.value) as [string, 'j' | 'b', Uint8Array, number | null];
    if (exp != null && exp <= now) continue;
    if (keys.length >= limit) {
      more = true;
      break;
    }
    let preview: string;
    let kind: string;
    if (type === 'b') {
      kind = 'bytes';
      preview = `${bytes.byteLength} bytes`;
    } else {
      const text = Buffer.from(bytes.subarray(0, 400)).toString('utf8');
      const first = text[0];
      kind = first === '{' ? 'object' : first === '[' ? 'list' : first === '"' ? 'string' : text.startsWith('null') ? 'null' : text === 'true' || text === 'false' ? 'boolean' : 'number';
      preview = bytes.byteLength > 400 ? text.slice(0, 160) + '…' : text.length > 160 ? text.slice(0, 160) + '…' : text;
    }
    keys.push({ key: k.slice(ns.length + 1), type: kind, bytes: bytes.byteLength, preview, expiresAt: exp ?? null });
  }
  return { keys, more };
}

async function kvExpiry(db: Antopus, ns: string, key: string): Promise<number | null> {
  const t = await db.getTableSchema(KV_TABLE);
  const raw = t ? await t.btree.get(ns + KV_SEP + key) : null;
  if (!raw) return null;
  return ((RecordCodec.decode(raw) as unknown[])[3] as number | null) ?? null;
}
