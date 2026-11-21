// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as http from 'node:http';
import type { Antopus } from '../index.js';
import { handleApi, safeJson, StudioError } from './api.js';
import { EXTRA_ICON_PATHS, lockedPage, studioExtraCss, studioExtraHtml, studioExtraScript, studioExtraSidebar, studioViewsSidebar } from './ui.js';
import { SIGNATURE } from '../identity.js';
import { SQL_RESERVED_WORDS } from '../parser/sql.js';
import { createStorageHandler, StorageHandler } from '../blob/http.js';
import { createSearchHandler, SearchHandler } from '../search/http.js';
import { STORAGE_TABLE_PREFIX } from '../blob/storage.js';
import { SEARCH_TABLE_PREFIX } from '../search/engine.js';
import { GRAPH_TABLE_PREFIX } from '../graph/store.js';

/**
 * Internal tables (storage files, search indexes, the graph, and every other _antopus_ system
 * table: key-value, vectors, history, change feed ...) are not shown or edited as tables; they
 * have their own views (Storage, Search, Graph, Key-value) or are bookkeeping.
 */
const isInternalTable = (name: string) =>
  name.startsWith(STORAGE_TABLE_PREFIX) || name.startsWith(SEARCH_TABLE_PREFIX) || name.startsWith(GRAPH_TABLE_PREFIX) || name.startsWith('_antopus_');

/** Host names that mean this machine (the Host header is checked against them, see guard()) */
const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1|\[::ffff:127(\.\d{1,3}){3}\])$/i;
const isLoopbackAddress = (a: string | undefined) => !!a && /^(127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i.test(a);
/** Most bytes a JSON body of the API may have (uploads to storage stream and have their own limits) */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** A key sent to unlock an encrypted database is small */
const MAX_KEY_BODY_BYTES = 4096;
import { RecordCodec } from '../storage/record.js';
import type { TableSchema } from '../engine/catalog.js';
import type { BTreeKey } from '../btree/btree.js';

/** Same text the grid shows for a value, so server-side search matches what you see */
function displayText(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export interface StudioOptions {
  port?: number;
  host?: string;
  open?: boolean;
  /**
   * Cross-origin access to the Studio API. Off by default: the Studio UI is served from the same
   * origin and needs no CORS, and leaving CORS off stops other websites you visit from reaching
   * this unauthenticated admin API through your browser. Pass an allowed origin (or a list) to let
   * specific sites call it, or `true` to allow any origin — only do that behind your own auth.
   */
  cors?: boolean | string | string[];
  /**
   * @internal For an encrypted database opened without its key (see startStudio): the page asks
   * for the key and this opens the database with it. Until then every API call is refused.
   */
  unlock?: (key: string) => Promise<Antopus>;
  /** @internal The file the locked page names */
  lockedFile?: string;
}

/**
 * Flat, single-color line icons (24x24, stroke = currentColor).
 * Defined once and shared by the server-rendered HTML and the client script.
 */
const ICON_PATHS: Record<string, string> = {
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
  columns: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  download: '<path d="M12 4v12M6 10l6 6 6-6M4 20h16"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  bucket: '<path d="M4 7h16l-1.5 13h-13z"/><path d="M8 7a4 4 0 0 1 8 0"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  upload: '<path d="M12 20V8M6 14l6-6 6 6M4 4h16"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  alert: '<path d="M12 3l9.5 17h-19z"/><path d="M12 10v4.5M12 17.5v.5"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M15 8l2 2"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronsLeft: '<path d="M12 6l-6 6 6 6M18 6l-6 6 6 6"/>',
  chevronsRight: '<path d="M6 6l6 6-6 6M12 6l6 6-6 6"/>',
  ...EXTRA_ICON_PATHS,
};

const ICONS: Record<string, string> = Object.fromEntries(
  Object.entries(ICON_PATHS).map(([name, paths]) => [
    name,
    `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`,
  ])
);

function icon(name: keyof typeof ICON_PATHS): string {
  return ICONS[name] ?? '';
}

export class StudioServer {
  private current: Antopus | null;
  private server: http.Server | null = null;
  private handlers: { storage: StorageHandler; search: SearchHandler } | null = null;
  public port: number;
  public host: string;
  private cors?: boolean | string | string[];
  private unlocker: ((key: string) => Promise<Antopus>) | null;
  private unlockFile: string;
  /** One unlock attempt at a time; a wrong key costs a pause, so keys cannot be tried quickly */
  private unlocking: Promise<unknown> = Promise.resolve();

  /**
   * @param db the database to show, or null with options.unlock for an encrypted database whose
   *   key the page asks for
   */
  constructor(db: Antopus | null, options?: StudioOptions) {
    if (!db && !options?.unlock) throw new TypeError('StudioServer: give the database (or, for a locked one, options.unlock)');
    this.current = db;
    this.port = options?.port ?? 5555;
    this.host = options?.host ?? 'localhost';
    this.cors = options?.cors;
    this.unlocker = options?.unlock ?? null;
    this.unlockFile = options?.lockedFile ?? '';
  }

  /** The database on show (null while an encrypted database waits for its key) */
  get database(): Antopus | null {
    return this.current;
  }

  /** Whether the page is waiting for the key of an encrypted database */
  get locked(): boolean {
    return this.current === null;
  }

  private get db(): Antopus {
    if (!this.current) throw new StudioError(423, 'The database is locked: enter its key first');
    return this.current;
  }

  private get storageHandler(): StorageHandler {
    return this.api().storage;
  }

  private get searchHandler(): SearchHandler {
    return this.api().search;
  }

  private api(): { storage: StorageHandler; search: SearchHandler } {
    if (!this.handlers) {
      const db = this.db;
      this.handlers = {
        storage: createStorageHandler(db.storage, { basePath: '/api/storage', allowBucketManagement: true }),
        search: createSearchHandler(db.search, { basePath: '/es', allowIndexManagement: true }),
      };
    }
    return this.handlers;
  }

  /** Whether the server listens on this machine only */
  private get loopbackOnly(): boolean {
    return LOOPBACK_HOST.test(this.host);
  }

  /** An origin the cors option lets in (only then may another site call the API) */
  private originAllowed(origin: string): boolean {
    const c = this.cors;
    if (!c) return false;
    if (c === true) return true;
    return (Array.isArray(c) ? c : [c]).includes(origin);
  }

  /**
   * Refuse requests a browser makes on behalf of another site, before anything runs:
   * - DNS rebinding: when Studio listens on this machine only, the Host header must name this
   *   machine (a page on evil.example whose name is pointed at 127.0.0.1 sends Host:
   *   evil.example, and is refused);
   * - cross-site requests (CSRF): a request that changes anything and says it comes from
   *   another origin (Origin, or Sec-Fetch-Site cross-site / same-site) is refused, unless the
   *   cors option lets that origin in. CORS being off already stops other sites from READING
   *   answers; this stops them from SENDING writes (a form post needs no CORS).
   * Tools that are not browsers send neither header and are not affected.
   * Returns the reason for a refusal, or null.
   */
  private guard(req: http.IncomingMessage): string | null {
    const hostHeader = req.headers.host ?? '';
    const hostname = hostHeader.replace(/:\d+$/, '');
    if (this.loopbackOnly && !LOOPBACK_HOST.test(hostname)) {
      return `Studio only answers to localhost, not to "${hostHeader.slice(0, 100)}"`;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const sameOrigin = origin !== undefined && origin === `http://${hostHeader}`;
    if (origin !== undefined && !sameOrigin && !this.originAllowed(origin)) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return 'Cross-origin requests are not allowed';
    }
    if ((site === 'cross-site' || site === 'same-site') && !(origin && this.originAllowed(origin))) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return 'Cross-site requests are not allowed';
    }
    return null;
  }

  /**
   * POST /api/unlock { key }: open the locked database with this key. Only from this machine:
   * the key would otherwise cross the network in plain HTTP. The key is used once and not kept
   * (the database keeps only the keys it derives from it).
   */
  private async unlock(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.unlocker || this.current) throw new StudioError(409, 'The database is not locked');
    if (!isLoopbackAddress(req.socket.remoteAddress) || !LOOPBACK_HOST.test((req.headers.host ?? '').replace(/:\d+$/, ''))) {
      throw new StudioError(403, 'The key is only accepted from this machine (over the network it would travel in plain HTTP)');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`) throw new StudioError(403, 'The key is only accepted from the Studio page itself');
    const body = safeJson((await this.readBody(req, MAX_KEY_BODY_BYTES)) || '{}', 'The request') as Record<string, unknown>;
    const key = body?.key;
    if (typeof key !== 'string' || key === '') throw new StudioError(400, 'Enter the key or passphrase');
    const attempt = this.unlocking.then(async () => {
      if (this.current) return this.current;
      try {
        const db = await this.unlocker!(key);
        this.current = db;
        return db;
      } catch (err) {
        // A wrong key costs a second, so guessing is slow
        await new Promise(resolve => setTimeout(resolve, 1000));
        throw err;
      }
    });
    this.unlocking = attempt.catch(() => {});
    try {
      await attempt;
    } catch (err: any) {
      const code = err?.code ? ` [${err.code}]` : '';
      throw new StudioError(err?.code === 'WRONG_KEY' || err?.code === 'BAD_KEY' ? 401 : 400, `${err?.message ?? String(err)}${code}`);
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ unlocked: true }));
  }

  /** The Access-Control-Allow-Origin value for a request, or null to send no CORS headers. */
  private corsOrigin(origin?: string): string | null {
    const c = this.cors;
    if (!c) return null;                       // default: no CORS — same-origin UI only
    if (c === true) return origin ?? '*';       // any origin (opt-in; pair with your own auth)
    const list = Array.isArray(c) ? c : [c];
    return origin && list.includes(origin) ? origin : null;
  }

  async start(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        // CORS is OFF by default: the Studio UI is same-origin and needs none, and leaving it off
        // stops other websites from reaching this unauthenticated admin API through the browser.
        // Opt in with the `cors` option only when a trusted site must call the API.
        const allowOrigin = this.corsOrigin(req.headers.origin);
        if (allowOrigin) {
          res.setHeader('Access-Control-Allow-Origin', allowOrigin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Content-SHA256, X-Metadata, Range, If-None-Match, If-Range');
          res.setHeader('Access-Control-Expose-Headers', 'ETag, Content-Range, Content-Length, X-Metadata');
        }

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const refused = this.guard(req);
        if (refused) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: refused }));
          return;
        }

        const url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);
        // Every answer: no framing by other sites, no guessing of content types
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('X-Content-Type-Options', 'nosniff');

        try {
          if (url.pathname === '/api/unlock' && req.method === 'POST') {
            await this.unlock(req, res);
            return;
          }
          if (url.pathname === '/api/session') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ locked: this.locked, file: this.locked ? null : this.db.path }));
            return;
          }
          if (this.locked) {
            if (url.pathname.startsWith('/api/') || url.pathname === '/es' || url.pathname.startsWith('/es/')) throw new StudioError(423, 'The database is locked: enter its key first');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(lockedPage(icon, this.unlockFile));
            return;
          }

          // API added in 0.3.0 (overview, views, EXPLAIN, graph, semantic search, key-value)
          if (
            await handleApi({
              db: this.db,
              req,
              res,
              url,
              body: async () => {
                const parsed = safeJson((await this.readBody(req)) || '{}', 'The request body');
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new StudioError(400, 'The request body must be a JSON object');
                return parsed as Record<string, unknown>;
              },
              isInternal: isInternalTable,
            })
          ) {
            return;
          }

          // API: Blob storage (buckets & files)
          if (url.pathname === '/api/storage' || url.pathname.startsWith('/api/storage/')) {
            await this.storageHandler(req, res);
            return;
          }
          // API: Elasticsearch-compatible search endpoints (point Elasticsearch tools at <studio>/es)
          if (url.pathname === '/es' || url.pathname.startsWith('/es/')) {
            await this.searchHandler(req, res);
            return;
          }

          // API: List Tables & Schemas (storage internals are shown under Storage instead)
          if (url.pathname === '/api/tables') {
            const tableNames = (await this.db.getTables()).filter(n => !isInternalTable(n));
            const details = [];

            for (const name of tableNames) {
              const schema = await this.db.getTableSchema(name);
              // Stored count: O(1) (tables from older files are counted once)
              const rowCount = schema ? await schema.btree.count() : 0;
              details.push({
                name,
                columns: schema?.columns ?? [],
                pk: schema?.primaryKeyCol,
                indexes: Array.from(schema?.indexes.keys() ?? []),
                rowCount
              });
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(details));
            return;
          }

          // API: Create Table
          if (url.pathname === '/api/create-table' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { sql } = JSON.parse(body || '{}');
            await this.db.exec(sql);
            await this.db.checkpoint();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
            return;
          }

          // API: Raw SQL Query
          if (url.pathname === '/api/query' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { sql, params, context } = JSON.parse(body || '{}');

            const start = performance.now();
            const result = await this.db.query(sql, params, context);
            const duration = (performance.now() - start).toFixed(2);

            if (/insert|update|delete|create|drop/i.test(sql)) {
              await this.db.checkpoint();
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...result, durationMs: duration }));
            return;
          }

          // API: Insert Record
          if (url.pathname === '/api/insert' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { table, data } = JSON.parse(body || '{}');
            const schema = typeof table === 'string' && !isInternalTable(table) ? await this.db.getTableSchema(table) : undefined;
            if (!schema) throw new Error(`Table "${table}" does not exist`);
            const valid = new Set(schema.columns.map(c => c.name));
            const cols = Object.keys(data);
            for (const c of cols) if (!valid.has(c)) throw new Error(`Column "${c}" does not exist in "${schema.name}"`);
            const placeholders = cols.map(() => '?').join(', ');
            const values = Object.values(data);

            const sql = `INSERT INTO ${schema.name} (${cols.join(', ')}) VALUES (${placeholders});`;
            const result = await this.db.run(sql, values);
            await this.db.checkpoint();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }

          // API: Full-text search indexes
          if (url.pathname === '/api/search/indexes') {
            if (req.method === 'POST') {
              const { name, source, mappings, analyzer } = JSON.parse((await this.readBody(req)) || '{}');
              await this.db.search.createIndex(name, { source, mappings, analyzer });
            }
            const indexes = await this.db.search.listIndexes();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ indexes }));
            return;
          }
          const searchRoute = /^\/api\/search\/indexes\/([^/]+)(?:\/(_search|_suggest|_reindex))?$/.exec(url.pathname);
          if (searchRoute) {
            const name = decodeURIComponent(searchRoute[1]);
            const action = searchRoute[2];
            let body: unknown;
            if (!action && req.method === 'DELETE') {
              body = { deleted: await this.db.search.dropIndex(name) };
            } else if (action === '_search') {
              const request = req.method === 'POST' ? JSON.parse((await this.readBody(req)) || '{}') : { query: { simple_query_string: { query: url.searchParams.get('q') ?? '' } } };
              body = await this.db.search.index(name).search(request);
            } else if (action === '_suggest') {
              body = { suggestions: await this.db.search.index(name).suggest(url.searchParams.get('field') ?? '', url.searchParams.get('prefix') ?? '') };
            } else if (action === '_reindex' && req.method === 'POST') {
              await this.db.search.index(name).reindex();
              body = { ok: true };
            } else {
              const info = (await this.db.search.listIndexes()).find(i => i.name === name);
              if (!info) throw new Error(`Search index "${name}" does not exist`);
              body = info;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
            return;
          }

          // API: One page of rows, walked by primary key so every page costs the same at any table size
          if (url.pathname === '/api/rows') {
            const schema = await this.userTable(url.searchParams.get('table'));
            const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100));
            const dir = url.searchParams.get('dir') ?? 'first';
            const cursorParam = url.searchParams.get('cursor');
            const cursor = cursorParam === null ? undefined : JSON.parse(cursorParam);
            const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();

            const columns = schema.columns.map(c => c.name);
            const decode = (raw: Uint8Array) => {
              const values = RecordCodec.decode(raw);
              const row: Record<string, unknown> = {};
              columns.forEach((c, i) => { row[c] = values[i] ?? null; });
              return row;
            };
            const matches = (row: Record<string, unknown>) =>
              !q || Object.values(row).some(v => displayText(v).toLowerCase().includes(q));

            // Walk forward (first / next / from) or backward (prev / last) and take limit + 1 rows
            const backward = dir === 'prev' || dir === 'last';
            const entries = backward
              ? schema.btree.scanReverse(dir === 'prev' ? cursor : undefined)
              : schema.btree.scan(dir === 'next' || dir === 'from' ? cursor : undefined);
            const rows: Record<string, unknown>[] = [];
            let more = false;
            for await (const entry of entries) {
              // next / prev exclude the cursor row itself; from includes it
              if ((dir === 'next' || dir === 'prev') && entry.key === cursor) continue;
              const row = decode(entry.value);
              if (!matches(row)) continue;
              if (rows.length === limit) { more = true; break; }
              rows.push(row);
            }
            if (backward) rows.reverse();

            // "more" is about the walking direction; the other side is known from how we got here
            let hasNext: boolean;
            let hasPrev: boolean;
            if (backward) {
              hasPrev = more;
              hasNext = dir === 'prev';
            } else {
              hasNext = more;
              hasPrev = dir === 'next' || (dir === 'from' && cursor !== undefined && (await this.hasRowBefore(schema, cursor)));
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ rows, total: q ? null : await schema.btree.count(), hasNext, hasPrev }));
            return;
          }

          // API: Stream a whole table as CSV (no row limit, constant memory)
          if (url.pathname === '/api/export') {
            const schema = await this.userTable(url.searchParams.get('table'));
            const columns = schema.columns.map(c => c.name);
            const cell = (v: unknown) => {
              if (v === null || v === undefined) return '';
              const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
              return '"' + s.replace(/"/g, '""') + '"';
            };
            res.writeHead(200, {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(schema.name)}.csv`,
            });
            const write = (text: string) =>
              res.write(text) ? Promise.resolve() : new Promise<void>(resolve => res.once('drain', resolve));
            await write(columns.join(',') + '\n');
            for await (const entry of schema.btree.scan()) {
              const values = RecordCodec.decode(entry.value);
              await write(columns.map((_, i) => cell(values[i])).join(',') + '\n');
              if (res.destroyed) break;
            }
            res.end();
            return;
          }

          // API: Update one cell. Table and column are checked against the schema, never interpolated raw.
          if (url.pathname === '/api/update' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { table, pkVal, column, value } = JSON.parse(body || '{}');
            const schema = typeof table === 'string' && !isInternalTable(table)
              ? await this.db.getTableSchema(table)
              : undefined;
            if (!schema) throw new Error(`Table "${table}" does not exist`);
            const col = schema.columns.find(c => c.name === column);
            if (!col) throw new Error(`Column "${column}" does not exist in "${schema.name}"`);
            if (col.name === schema.primaryKeyCol) throw new Error('The primary key cannot be edited');

            const pk = schema.primaryKeyCol;
            const result = await this.db.run(`UPDATE ${schema.name} SET ${col.name} = ? WHERE ${pk} = ?;`, [value, pkVal]);
            if (result.rowCount === 0) throw new Error('This row no longer exists');
            const updated = await this.db.query(`SELECT * FROM ${schema.name} WHERE ${pk} = ?;`, [pkVal]);
            await this.db.checkpoint();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ row: updated.rows[0] ?? null }));
            return;
          }

          // API: Delete Record
          if (url.pathname === '/api/delete' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { table, pkCol, pkVal } = JSON.parse(body || '{}');
            const schema = typeof table === 'string' && !isInternalTable(table) ? await this.db.getTableSchema(table) : undefined;
            if (!schema) throw new Error(`Table "${table}" does not exist`);
            const pk = schema.primaryKeyCol;
            if (pkCol !== undefined && pkCol !== pk) throw new Error(`Column "${pkCol}" is not the primary key of "${schema.name}"`);
            const sql = `DELETE FROM ${schema.name} WHERE ${pk} = ?;`;
            const result = await this.db.run(sql, [pkVal]);
            await this.db.checkpoint();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }

          // API: Drop Table
          if (url.pathname === '/api/drop-table' && req.method === 'POST') {
            const body = await this.readBody(req);
            const { table } = JSON.parse(body || '{}');
            const schema = typeof table === 'string' && !isInternalTable(table) ? await this.db.getTableSchema(table) : undefined;
            if (!schema) throw new Error(`Table "${table}" does not exist`);
            await this.db.exec(`DROP TABLE ${schema.name};`);
            await this.db.checkpoint();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
            return;
          }

          // API: Database Stats
          if (url.pathname === '/api/stats') {
            const tableList = (await this.db.getTables()).filter(n => !isInternalTable(n));
            const stats = {
              tables: tableList.length,
              buckets: (await this.db.storage.listBuckets()).length,
              searchIndexes: (await this.db.search.listIndexes()).length,
              rlsPolicies: this.db.getRLSEngine().listPolicies(),
              cachedPages: this.db.getBufferPool().cachedPageCount,
              dbPath: this.db.path,
              about: this.db.about()
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(stats));
            return;
          }

          // Serve HTML UI (Daylight Mode by default with Dark Mode toggle)
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
          });
          res.end(this.getHtml());
        } catch (err: any) {
          // A streamed response (e.g. CSV export) may already be under way
          if (res.headersSent) {
            res.destroy(err);
            return;
          }
          // Refusals of the request itself say so (400, 404, 423 ...); anything else is a 500
          res.writeHead(err instanceof StudioError ? err.status : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message ?? String(err) }));
        }
      });

      this.server.on('error', (err) => {
        reject(err);
      });

      this.server.listen(this.port, this.host, () => {
        // Port 0 picks a free port; report the real one
        const address = this.server?.address();
        if (address && typeof address === 'object') this.port = address.port;
        // The Studio API is unauthenticated. Warn loudly if it is reachable beyond this machine.
        const loopback = /^(localhost|127(\.\d+){3}|::1|\[::1\]|::ffff:127(\.\d+){3})$/i.test(this.host);
        if (!loopback) {
          console.warn(
            `[antopus] Studio is listening on ${this.host}:${this.port} with NO authentication — ` +
            `anyone who can reach it has full read/write access to the database. ` +
            `Keep it on localhost, or put your own authentication/proxy in front of it.`
          );
        }
        const url = `http://${this.host}:${this.port}`;
        resolve(url);
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
        this.server = null;
      } else {
        resolve();
      }
    });
  }

  /** Schema of a user table (internal storage tables are not browsable here) */
  private async userTable(name: string | null): Promise<TableSchema> {
    const schema = name && !isInternalTable(name) ? await this.db.getTableSchema(name) : undefined;
    if (!schema) throw new Error(`Table "${name}" does not exist`);
    return schema;
  }

  private async hasRowBefore(schema: TableSchema, key: unknown): Promise<boolean> {
    for await (const entry of schema.btree.scanReverse(key as BTreeKey, undefined, { keysOnly: true })) {
      if (entry.key !== key) return true;
    }
    return false;
  }

  private readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
    // A body announced as too big is refused before any of it is read (and the answer says why)
    const announced = Number(req.headers['content-length']);
    if (Number.isFinite(announced) && announced > maxBytes) return Promise.reject(new StudioError(413, `Request body exceeds the ${maxBytes}-byte limit`));
    return new Promise((resolve, reject) => {
      let data = '';
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new StudioError(413, `Request body exceeds the ${maxBytes}-byte limit`));
          return;
        }
        data += chunk;
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
  }

  private getHtml(): string {
    return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Antopus Studio</title>
  <style>
    /* Daylight Mode (Default) */
    :root {
      --bg-page: #f6f7f9;
      --bg-surface: #ffffff;
      --bg-sidebar: #fbfbfc;
      --bg-hover: #f0f2f5;
      --bg-active: #e9eef7;
      --border-subtle: #e3e6eb;
      --border-strong: #c9ced6;

      --text-main: #111827;
      --text-muted: #5b6472;
      --text-subtle: #8a93a1;

      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --primary-text: #ffffff;
      --primary-light: #eef3fe;
      --primary-border: #bfd0f8;

      --danger: #dc2626;
      --danger-hover: #b91c1c;
      --danger-light: #fdf0f0;
      --success: #16a34a;
      --success-light: #effaf3;

      --badge-bg: #eef0f3;
      --badge-text: #4b5563;

      --grid-line: #e2e5ea;
      --sheet-head: #f5f6f8;
      --sheet-readonly: #fafbfc;

      --radius: 0;
      --control-h: 28px;
      --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
    }

    /* Dark Mode */
    [data-theme="dark"] {
      --bg-page: #0b0e14;
      --bg-surface: #11151d;
      --bg-sidebar: #0e1219;
      --bg-hover: #1a202b;
      --bg-active: #1a2435;
      --border-subtle: #222a36;
      --border-strong: #333d4c;

      --text-main: #e6e9ee;
      --text-muted: #9aa3b1;
      --text-subtle: #6b7482;

      --primary: #3b82f6;
      --primary-hover: #2f6fd8;
      --primary-text: #ffffff;
      --primary-light: #15223a;
      --primary-border: #24406e;

      --danger: #f87171;
      --danger-hover: #ef4444;
      --danger-light: #2a1416;
      --success: #4ade80;
      --success-light: #102419;

      --badge-bg: #1c232e;
      --badge-text: #b4bcc8;

      --grid-line: #1f2631;
      --sheet-head: #141922;
      --sheet-readonly: #0f131a;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif; }

    /* Thin, light scrollbars everywhere (native controls follow the theme) */
    :root { color-scheme: light; --scroll-thumb: rgba(15, 23, 42, 0.16); --scroll-thumb-hover: rgba(15, 23, 42, 0.32); }
    [data-theme="dark"] { color-scheme: dark; --scroll-thumb: rgba(255, 255, 255, 0.12); --scroll-thumb-hover: rgba(255, 255, 255, 0.26); }
    * { scrollbar-width: thin; scrollbar-color: var(--scroll-thumb) transparent; }
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--scroll-thumb); border: 2px solid transparent; border-radius: 8px; background-clip: padding-box; }
    ::-webkit-scrollbar-thumb:hover { background-color: var(--scroll-thumb-hover); }
    body { background: var(--bg-page); color: var(--text-main); display: flex; height: 100vh; overflow: hidden; font-size: 13px; line-height: 1.45; }
    code, pre { font-family: var(--mono); }

    /* Left Sidebar */
    .sidebar {
      width: 220px;
      background: var(--bg-sidebar);
      border-right: 1px solid var(--border-subtle);
      display: flex;
      flex-direction: column;
      flex-shrink: 0;
    }

    .sidebar-header {
      height: 44px;
      padding: 0 10px 0 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border-subtle);
    }

    .brand-box {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 13px;
      color: var(--text-main);
    }

    .brand-icon {
      display: flex;
      color: var(--primary);
    }

    .brand-icon .icon { width: 18px; height: 18px; }

    /* Flat line icons */
    .icon {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }

    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border: 1px solid transparent;
      border-radius: var(--radius);
      background: transparent;
      color: var(--text-muted);
      cursor: pointer;
      text-decoration: none;
      transition: background 0.1s, color 0.1s;
    }

    .icon-btn:hover {
      background: var(--bg-hover);
      color: var(--text-main);
    }

    .icon-btn .icon { width: 14px; height: 14px; }
    .icon-btn.danger:hover { color: var(--danger); }

    .empty-hint {
      padding: 4px 10px;
      font-size: 12px;
      color: var(--text-subtle);
    }

    .flag-yes { color: var(--success); display: inline-flex; }
    .flag-no { color: var(--text-subtle); }

    .sidebar-menu {
      flex: 1;
      overflow-y: auto;
      padding: 10px 6px;
    }

    .sidebar-footer {
      padding: 8px 14px;
      border-top: 1px solid var(--border-subtle);
      font-size: 10.5px;
      line-height: 1.4;
      color: var(--text-subtle);
    }

    .nav-item {
      display: flex;
      align-items: center;
      gap: 8px;
      height: 28px;
      padding: 0 8px;
      border-radius: var(--radius);
      color: var(--text-muted);
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      margin-bottom: 1px;
    }

    .nav-item span:not(.row-count) {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .nav-item:hover {
      background: var(--bg-hover);
      color: var(--text-main);
    }

    .nav-item.active {
      background: var(--bg-active);
      color: var(--primary);
      font-weight: 500;
    }

    .nav-item .row-count {
      margin-left: auto;
      font-size: 11px;
      color: var(--text-subtle);
      font-variant-numeric: tabular-nums;
    }

    .menu-group-header {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-subtle);
      padding: 0 2px 4px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    /* Main Content Area */
    .main-area {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--bg-page);
    }

    /* Top Content Header */
    .content-header {
      height: 44px;
      padding: 0 20px;
      background: var(--bg-surface);
      border-bottom: 1px solid var(--border-subtle);
      display: flex;
      align-items: center;
      gap: 16px;
      flex-shrink: 0;
    }

    .content-header h1 {
      font-size: 15px;
      font-weight: 600;
      color: var(--text-main);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 30%;
      flex-shrink: 0;
    }

    .content-header #insertRowBtn { margin-left: auto; flex-shrink: 0; }

    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: var(--control-h);
      padding: 0 10px;
      border-radius: var(--radius);
      font-size: 12.5px;
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
      border: 1px solid var(--border-strong);
      background: var(--bg-surface);
      color: var(--text-main);
      text-decoration: none;
      transition: background 0.1s, border-color 0.1s;
    }

    .btn .icon { width: 14px; height: 14px; }

    .btn:hover {
      background: var(--bg-hover);
    }

    .btn:disabled { opacity: 0.55; cursor: default; }

    .btn-primary {
      background: var(--primary);
      color: var(--primary-text);
      border-color: var(--primary);
    }

    .btn-primary:hover {
      background: var(--primary-hover);
      border-color: var(--primary-hover);
    }

    .btn-danger {
      color: var(--danger);
    }

    .btn-danger:hover {
      background: var(--danger-light);
      border-color: var(--danger);
    }

    /* Navigation Tabs */
    /* Tabs live inside the header row; the active underline sits on the header's bottom border */
    .segmented-tabs-bar {
      align-self: stretch;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: stretch;
      gap: 18px;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .segmented-tabs-bar::-webkit-scrollbar { display: none; }

    /* Divider between the title and the tabs */
    .segmented-tabs-bar::before {
      content: '';
      flex-shrink: 0;
      align-self: center;
      width: 1px;
      height: 18px;
      margin-right: 2px;
      background: var(--border-strong);
    }

    .seg-tab {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      font-size: 13px;
      white-space: nowrap;
      color: var(--text-muted);
      cursor: pointer;
      border-bottom: 2px solid transparent;
      border-top: 2px solid transparent;
      margin-bottom: -1px;
    }

    .seg-tab:hover {
      color: var(--text-main);
    }

    .seg-tab.active {
      color: var(--text-main);
      font-weight: 500;
      border-bottom-color: var(--primary);
    }

    .seg-tab.active .icon { color: var(--primary); }

    .tab-badge {
      font-size: 11px;
      line-height: 16px;
      padding: 0 5px;
      border-radius: 0;
      background: var(--badge-bg);
      color: var(--badge-text);
      font-variant-numeric: tabular-nums;
    }

    /* Toolbar Filter Bar */
    .toolbar-bar {
      padding: 12px 20px 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .search-box {
      position: relative;
      width: 260px;
    }

    .search-box input {
      width: 100%;
      height: var(--control-h);
      padding: 0 8px 0 28px;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      background: var(--bg-surface);
      color: var(--text-main);
      font-size: 12.5px;
      outline: none;
    }

    .search-box input:focus {
      border-color: var(--primary);
    }

    .search-icon {
      position: absolute;
      left: 9px;
      top: 50%;
      transform: translateY(-50%);
      color: var(--text-subtle);
      display: flex;
    }

    .search-icon .icon { width: 13px; height: 13px; }

    /* Content */
    .content-body {
      flex: 1;
      overflow: auto;
      padding: 12px 20px 20px;
    }

    .table-container {
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-radius: var(--radius);
      overflow: auto;
    }

    table.data-grid {
      width: 100%;
      border-collapse: collapse;
      text-align: left;
      font-size: 13px;
    }

    table.data-grid th {
      position: sticky;
      top: 0;
      background: var(--bg-surface);
      height: 32px;
      padding: 0 12px;
      border-bottom: 1px solid var(--border-subtle);
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-muted);
      white-space: nowrap;
    }

    table.data-grid td {
      height: 34px;
      padding: 0 12px;
      border-bottom: 1px solid var(--border-subtle);
      color: var(--text-main);
      vertical-align: middle;
      white-space: nowrap;
      max-width: 420px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    table.data-grid tr:last-child td {
      border-bottom: none;
    }

    table.data-grid tbody tr:hover {
      background: var(--bg-hover);
    }

    .col-pk {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }

    .cell-json {
      font-family: var(--mono);
      font-size: 12px;
      background: var(--badge-bg);
      padding: 1px 5px;
      border-radius: 0;
      color: var(--primary);
      max-width: 320px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      display: inline-block;
      vertical-align: middle;
    }

    .cell-empty {
      text-align: center;
      padding: 28px 12px !important;
      height: auto !important;
      color: var(--text-subtle) !important;
      white-space: normal !important;
    }

    /* Spreadsheet grid (Records) */
    .formula-bar {
      display: flex;
      align-items: stretch;
      height: 28px;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-bottom: none;
      border-radius: var(--radius) var(--radius) 0 0;
    }

    .cell-ref {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 72px;
      flex-shrink: 0;
      border-right: 1px solid var(--border-subtle);
      font-size: 12px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      color: var(--text-muted);
    }

    .fx {
      display: flex;
      align-items: center;
      padding: 0 8px;
      border-right: 1px solid var(--border-subtle);
      font-family: var(--mono);
      font-style: italic;
      font-size: 12px;
      color: var(--text-subtle);
    }

    .formula-input {
      flex: 1;
      min-width: 0;
      border: none;
      outline: none;
      padding: 0 8px;
      background: transparent;
      color: var(--text-main);
      font-size: 13px;
    }

    .formula-input:focus { box-shadow: inset 0 -2px 0 var(--primary); }
    .formula-input:disabled { cursor: default; }
    .formula-input[readonly] { color: var(--text-muted); }

    .sheet-wrap {
      position: relative;
      overflow: auto;
      max-height: calc(100vh - 186px);
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      outline: none;
    }

    table.sheet {
      border-collapse: separate;
      border-spacing: 0;
      table-layout: fixed;
      width: max-content;
      min-width: 100%;
      font-size: 13px;
      user-select: none;
    }

    .sheet th,
    .sheet td {
      height: 28px;
      padding: 0 8px;
      border-right: 1px solid var(--grid-line);
      border-bottom: 1px solid var(--grid-line);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: left;
      color: var(--text-main);
      cursor: cell;
    }

    .sheet thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--sheet-head);
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
      cursor: default;
    }

    .sheet .rownum {
      position: sticky;
      left: 0;
      z-index: 1;
      padding: 0 4px;
      background: var(--sheet-head);
      color: var(--text-subtle);
      font-size: 11.5px;
      text-align: center;
      font-variant-numeric: tabular-nums;
      cursor: default;
    }

    .sheet thead .rownum { z-index: 3; }

    .col-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .col-name { overflow: hidden; text-overflow: ellipsis; }
    .col-type { margin-left: auto; font-size: 10px; letter-spacing: 0.03em; text-transform: uppercase; color: var(--text-subtle); }
    .col-key { display: flex; color: var(--primary); }
    .col-key .icon { width: 12px; height: 12px; }

    .col-resizer {
      position: absolute;
      top: 0;
      right: -3px;
      bottom: 0;
      width: 7px;
      cursor: col-resize;
      z-index: 4;
    }

    .col-resizer:hover, .col-resizer.dragging { background: var(--primary); opacity: 0.35; }

    .sheet th.col-active { background: var(--primary-light); color: var(--primary); box-shadow: inset 0 -2px 0 var(--primary); }
    .sheet td.rownum.row-active { background: var(--primary-light); color: var(--primary); box-shadow: inset -2px 0 0 var(--primary); }

    .sheet td.active { box-shadow: inset 0 0 0 2px var(--primary); }
    .sheet td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .sheet td.bool { text-align: center; font-size: 12px; letter-spacing: 0.02em; }
    .sheet td.json { font-family: var(--mono); font-size: 12px; color: var(--primary); }
    .sheet td.null { color: var(--text-subtle); font-style: italic; font-size: 12px; }
    .sheet td.readonly { background: var(--sheet-readonly); color: var(--text-muted); }
    .sheet td.saving { opacity: 0.55; }
    .sheet td.saved { animation: cell-saved 1.2s ease-out; }
    @keyframes cell-saved { from { background: var(--success-light); } }

    .sheet td.editing { padding: 0; overflow: visible; box-shadow: inset 0 0 0 2px var(--primary); }

    .cell-editor {
      display: block;
      width: 100%;
      height: 100%;
      padding: 0 6px 0 8px;
      border: none;
      outline: none;
      background: var(--bg-surface);
      color: var(--text-main);
      font: inherit;
      user-select: text;
      box-shadow: inset 0 0 0 2px var(--primary);
    }

    .sheet td.json .cell-editor { font-family: var(--mono); font-size: 12px; }

    /* Row number doubles as the delete handle on hover */
    .row-del { display: none; width: 22px; height: 20px; margin: 0 auto; }
    .sheet tbody tr:hover .row-del { display: inline-flex; }
    .sheet tbody tr:hover .row-num-label { display: none; }

    .sheet-empty {
      height: auto !important;
      padding: 32px 12px !important;
      text-align: center !important;
      color: var(--text-subtle) !important;
      white-space: normal !important;
      cursor: default !important;
      border-right: none !important;
    }

    /* Status bar: summary | pager | keyboard hints */
    .sheet-status {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      align-items: center;
      gap: 16px;
      flex-shrink: 0;
      padding: 0 6px 0 10px;
      height: 30px;
      background: var(--sheet-head);
      border: 1px solid var(--border-subtle);
      border-top: none;
      font-size: 11.5px;
      color: var(--text-subtle);
      white-space: nowrap;
    }

    .sheet-status > span { overflow: hidden; text-overflow: ellipsis; }
    .sheet-hint { text-align: right; }

    .pager {
      display: flex;
      align-items: center;
      gap: 2px;
      font-variant-numeric: tabular-nums;
      color: var(--text-muted);
    }

    .pager .icon-btn { width: 22px; height: 22px; }
    .pager .icon-btn:disabled { opacity: 0.35; cursor: default; background: transparent; }
    .pager-label { padding: 0 8px; }

    @media (max-width: 1100px) {
      .sheet-hint { display: none; }
      .sheet-status { grid-template-columns: 1fr auto; }
    }

    /* Records view fills the screen; the status bar sits on the bottom edge */
    .content-body.fill {
      display: flex;
      flex-direction: column;
      overflow: hidden;
      padding-bottom: 0;
    }

    .content-body.fill > #view-records {
      flex: 1;
      min-height: 0;
      display: flex !important;
      flex-direction: column;
    }

    .content-body.fill .sheet-wrap {
      flex: 1;
      min-height: 0;
      max-height: none;
    }

    /* Panels (SQL, policies, stats) */
    .sql-view-container {
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-radius: var(--radius);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .panel-title {
      font-size: 13px;
      font-weight: 600;
    }

    .panel-hint {
      font-size: 12px;
      color: var(--text-muted);
    }

    .code-editor {
      width: 100%;
      height: 120px;
      padding: 8px 10px;
      background: var(--bg-page);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--text-main);
      outline: none;
      resize: vertical;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .code-editor:focus {
      border-color: var(--primary);
    }

    pre.code-editor { overflow: auto; resize: none; }

    .inline-code {
      font-family: var(--mono);
      font-size: 12px;
      background: var(--badge-bg);
      padding: 1px 5px;
      border-radius: 0;
    }

    .stat-row {
      display: grid;
      grid-template-columns: 140px 1fr;
      gap: 12px;
      padding: 6px 0;
      border-bottom: 1px solid var(--border-subtle);
      font-size: 13px;
    }

    .stat-row:last-child { border-bottom: none; }
    .stat-row > span:first-child { color: var(--text-muted); }
    .stat-row > span:last-child { word-break: break-all; }

    /* Inline messages: errors never overlap content, they take their own line */
    .msg {
      display: none;
      padding: 7px 10px;
      border: 1px solid;
      border-left-width: 3px;
      border-radius: var(--radius);
      font-size: 12.5px;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .msg.show { display: block; }
    .msg.error { color: var(--danger); background: var(--danger-light); border-color: var(--danger); }
    .msg.success { color: var(--success); background: var(--success-light); border-color: var(--success); }

    /* Toast notifications for actions */
    #toastStack {
      position: fixed;
      right: 16px;
      bottom: 16px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      z-index: 200;
      max-width: min(420px, calc(100vw - 32px));
    }

    .toast {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 8px 6px 8px 10px;
      background: var(--bg-surface);
      color: var(--text-main);
      border: 1px solid var(--border-strong);
      border-left: 3px solid var(--primary);
      border-radius: var(--radius);
      font-size: 12.5px;
      animation: toast-in 0.16s ease-out;
    }

    .toast.leaving { animation: toast-out 0.16s ease-in forwards; }

    @keyframes toast-in { from { opacity: 0; transform: translateY(6px); } }
    @keyframes toast-out { to { opacity: 0; transform: translateX(12px); } }

    .toast-icon { display: flex; padding-top: 1px; color: var(--primary); }
    .toast-icon .icon { width: 15px; height: 15px; }
    .toast-text { flex: 1; min-width: 0; padding-top: 1px; word-break: break-word; }
    .toast .icon-btn { width: 20px; height: 20px; margin-left: 4px; }
    .toast .icon-btn .icon { width: 12px; height: 12px; }

    .toast.error { border-left-color: var(--danger); }
    .toast.error .toast-icon { color: var(--danger); }
    .toast.success { border-left-color: var(--success); }
    .toast.success .toast-icon { color: var(--success); }

    /* Confirm popup */
    .confirm-card { width: 400px; }

    .confirm-body {
      display: flex;
      gap: 12px;
    }

    .confirm-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 32px;
      height: 32px;
      border-radius: var(--radius);
      background: var(--primary-light);
      color: var(--primary);
    }

    .confirm-card.danger .confirm-icon { background: var(--danger-light); color: var(--danger); }
    .confirm-icon .icon { width: 16px; height: 16px; }

    .confirm-title { font-size: 14px; font-weight: 600; margin-bottom: 4px; }
    .confirm-message { font-size: 13px; color: var(--text-muted); word-break: break-word; }
    .confirm-message strong { color: var(--text-main); font-weight: 500; }

    .btn-danger-solid {
      background: var(--danger);
      border-color: var(--danger);
      color: #ffffff;
    }

    .btn-danger-solid:hover {
      background: var(--danger-hover);
      border-color: var(--danger-hover);
    }

    /* Modal Form */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(10, 14, 20, 0.5);
      display: none;
      align-items: flex-start;
      justify-content: center;
      padding-top: 12vh;
      z-index: 100;
    }

    .modal-card {
      background: var(--bg-surface);
      border: 1px solid var(--border-strong);
      border-radius: 0;
      width: 440px;
      max-width: calc(100vw - 32px);
      max-height: 76vh;
      overflow: auto;
      padding: 16px;
    }

    .modal-card h2 {
      font-size: 14px !important;
      font-weight: 600 !important;
      margin-bottom: 14px !important;
    }

    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 16px;
    }

    .form-group {
      margin-bottom: 10px;
    }

    .form-label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
      margin-bottom: 4px;
    }

    .form-input {
      width: 100%;
      height: var(--control-h);
      padding: 0 8px;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      background: var(--bg-surface);
      color: var(--text-main);
      font-size: 13px;
      outline: none;
    }

    .form-input:focus { border-color: var(--primary); }

    select.form-input { cursor: pointer; padding-right: 4px; }

    /* New-table column builder */
    .modal-card.wide { width: 560px; }

    .col-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 110px auto auto 26px;
      align-items: center;
      gap: 6px;
      margin-bottom: 6px;
    }

    .col-row-fixed {
      grid-template-columns: auto 1fr;
      height: var(--control-h);
      padding: 0 8px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      font-size: 12.5px;
    }

    .col-fixed-name { font-weight: 600; }
    .col-fixed-note { color: var(--text-subtle); }

    .check-label {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
      color: var(--text-muted);
      cursor: pointer;
      white-space: nowrap;
    }

    .btn-ghost {
      border-style: dashed;
      color: var(--text-muted);
    }

    .form-error {
      color: var(--danger);
      background: var(--danger-light);
      border: 1px solid var(--danger);
      border-left-width: 3px;
      border-radius: var(--radius);
      padding: 6px 10px;
      font-size: 12.5px;
      margin-top: 12px;
      word-break: break-word;
    }

    .form-error:empty { display: none; }

    /* Storage file browser */
    .breadcrumb {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 2px;
      font-size: 13px;
      color: var(--text-subtle);
      min-width: 0;
    }

    .crumb {
      cursor: pointer;
      padding: 1px 4px;
      border-radius: 0;
      color: var(--text-muted);
    }

    .crumb:hover { background: var(--bg-hover); color: var(--text-main); }
    .crumb.current { color: var(--text-main); font-weight: 500; cursor: default; }
    .crumb.current:hover { background: transparent; }

    .file-name {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      max-width: 100%;
      color: var(--text-main);
      text-decoration: none;
      cursor: pointer;
    }

    .file-name span { overflow: hidden; text-overflow: ellipsis; }
    .file-name:hover { color: var(--primary); }
    .file-name .icon { color: var(--text-subtle); }
    .file-name.folder { font-weight: 500; }

    .row-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0;
    }

    /* Upload progress */
    .upload-panel {
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-radius: var(--radius);
      padding: 10px 12px;
      margin-bottom: 10px;
    }

    .upload-head {
      display: flex;
      align-items: center;
      gap: 12px;
      font-size: 12.5px;
    }

    .upload-title {
      flex: 1;
      min-width: 0;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .upload-stats {
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .progress {
      height: 4px;
      background: var(--badge-bg);
      border-radius: 0;
      overflow: hidden;
    }

    .upload-head + .progress { margin-top: 8px; }

    .progress-fill {
      height: 100%;
      width: 0;
      background: var(--primary);
      transition: width 0.15s linear;
    }

    .progress-fill.done { background: var(--success); }
    .progress-fill.error { background: var(--danger); }

    /* Bytes are all sent, waiting for the server to store them */
    .progress-fill.saving {
      background: repeating-linear-gradient(-45deg, var(--primary) 0 6px, var(--primary-hover) 6px 12px);
      background-size: 17px 100%;
      animation: progress-stripes 0.6s linear infinite;
    }

    @keyframes progress-stripes { to { background-position: 17px 0; } }

    .upload-files {
      margin-top: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--border-subtle);
      max-height: 150px;
      overflow-y: auto;
    }

    .upload-file {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 120px 170px;
      align-items: center;
      gap: 12px;
      padding: 3px 0;
      font-size: 12px;
    }

    .upload-file-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .upload-file-status {
      text-align: right;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .upload-file-status.error { color: var(--danger); }
    .upload-file-status.done { color: var(--success); }

    /* Search view */
    .search-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 10px;
    }

    .search-box-wide { flex: 1; width: auto; }

    .filter-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .filter-chips:not(:empty) { margin-bottom: 10px; }

    .chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 24px;
      padding: 0 4px 0 8px;
      background: var(--primary-light);
      border: 1px solid var(--primary-border);
      border-radius: var(--radius);
      color: var(--primary);
      font-size: 12px;
    }

    .chip .icon-btn { width: 18px; height: 18px; color: var(--primary); }
    .chip .icon-btn .icon { width: 11px; height: 11px; }

    .search-layout {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 240px;
      gap: 12px;
      align-items: start;
    }

    @media (max-width: 1000px) { .search-layout { grid-template-columns: 1fr; } }

    .search-results, .search-facets {
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-radius: var(--radius);
    }

    .search-meta {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border-subtle);
      font-size: 12px;
      color: var(--text-muted);
    }

    .hit {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border-subtle);
    }

    .hit:last-child { border-bottom: none; }

    .hit-head {
      display: flex;
      align-items: baseline;
      gap: 10px;
    }

    .hit-title {
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    .hit-score {
      margin-left: auto;
      flex-shrink: 0;
      font-size: 11px;
      color: var(--text-subtle);
      font-variant-numeric: tabular-nums;
    }

    .hit-snippet {
      margin-top: 3px;
      font-size: 12.5px;
      color: var(--text-muted);
      line-height: 1.5;
      word-break: break-word;
    }

    .hit-snippet mark, .hit-title mark {
      background: #fde68a;
      color: #111827;
      border-radius: 0;
      padding: 0 1px;
    }

    [data-theme="dark"] .hit-snippet mark, [data-theme="dark"] .hit-title mark { background: #a16207; color: #fff7d6; }

    .hit-fields {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 12px;
      margin-top: 5px;
      font-size: 11.5px;
      color: var(--text-subtle);
    }

    .hit-fields b { font-weight: 500; color: var(--text-muted); }

    .hit-json-toggle {
      font-size: 11.5px;
      color: var(--primary);
      cursor: pointer;
      margin-left: 6px;
    }

    .hit pre.code-editor { margin-top: 6px; height: auto; max-height: 260px; }

    .search-pager {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 12px;
      border-top: 1px solid var(--border-subtle);
      font-size: 12px;
      color: var(--text-muted);
    }

    .search-pager:empty { display: none; }

    .facet { padding: 8px 10px 10px; border-bottom: 1px solid var(--border-subtle); }
    .facet:last-child { border-bottom: none; }

    .facet-title {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-subtle);
      margin-bottom: 4px;
    }

    .facet-row {
      display: flex;
      align-items: center;
      gap: 8px;
      height: 24px;
      padding: 0 6px;
      border-radius: var(--radius);
      font-size: 12.5px;
      cursor: pointer;
    }

    .facet-row:hover { background: var(--bg-hover); }
    .facet-row.active { background: var(--primary-light); color: var(--primary); }

    .facet-label {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .facet-count {
      font-size: 11px;
      color: var(--text-subtle);
      font-variant-numeric: tabular-nums;
    }

    #view-storage.drag-over .table-container {
      border-color: var(--primary);
      outline: 2px solid var(--primary-light);
    }
${studioExtraCss()}
  </style>
</head>
<body>

  <!-- Left Sidebar: brand + table list only -->
  <aside class="sidebar">
    <div class="sidebar-header">
      <div class="brand-box">
        <span class="brand-icon">${icon('database')}</span>
        <span>Antopus Studio</span>
      </div>
      <button class="icon-btn" onclick="toggleDayLightMode()" title="Toggle theme" id="themeToggleBtn">${icon('sun')}</button>
    </div>

    <div class="sidebar-menu">
${studioExtraSidebar(icon)}
      <div class="menu-group-header">
        <span>Tables</span>
        <button class="icon-btn" onclick="openCreateTableModal()" title="New table">${icon('plus')}</button>
      </div>
      <div id="sidebarTablesList">
        <div class="empty-hint">No tables yet</div>
      </div>
${studioViewsSidebar()}

      <div class="menu-group-header" style="margin-top: 14px;">
        <span>Storage</span>
        <button class="icon-btn" onclick="openCreateBucketModal()" title="New bucket">${icon('plus')}</button>
      </div>
      <div id="sidebarBucketsList">
        <div class="empty-hint">No buckets yet</div>
      </div>

      <div class="menu-group-header" style="margin-top: 14px;">
        <span>Search</span>
        <button class="icon-btn" onclick="openCreateIndexModal()" title="New search index">${icon('plus')}</button>
      </div>
      <div id="sidebarIndexesList">
        <div class="empty-hint">No search indexes yet</div>
      </div>
    </div>
    <div class="sidebar-footer" id="signatureFooter">${SIGNATURE}</div>
  </aside>

  <!-- Main Content Area -->
  <main class="main-area">
    <!-- Header: title, tabs and primary action on one row -->
    <header class="content-header">
      <h1 id="viewTitle">No table selected</h1>

      <!-- Tabs: the single navigation for every view -->
      <nav class="segmented-tabs-bar">
        <div class="seg-tab active" id="tab-records" onclick="switchMainTab('records')">
          ${icon('table')}<span>Records</span>
          <span class="tab-badge" id="recordsCountBadge">0</span>
        </div>
        <div class="seg-tab" id="tab-schema" onclick="switchMainTab('schema')">
          ${icon('columns')}<span>Schema</span>
        </div>
        <div class="seg-tab" id="tab-sql" onclick="switchMainTab('sql')">
          ${icon('terminal')}<span>SQL</span>
        </div>
        <div class="seg-tab" id="tab-rls" onclick="switchMainTab('rls')">
          ${icon('shield')}<span>Policies</span>
        </div>
        <div class="seg-tab" id="tab-metrics" onclick="switchMainTab('metrics')">
          ${icon('activity')}<span>Stats</span>
        </div>
      </nav>

      <button class="btn btn-primary" id="insertRowBtn" onclick="openAddRowModal()">
        ${icon('plus')}<span>Insert Row</span>
      </button>
    </header>

    <!-- Toolbar (Records view only) -->
    <div class="toolbar-bar" id="recordsToolbar">
      <div class="search-box">
        <span class="search-icon">${icon('search')}</span>
        <input type="text" id="searchInput" placeholder="Search rows" oninput="filterGridData()">
      </div>
      <div class="toolbar-actions">
        <button class="icon-btn" onclick="exportData('csv')" title="Export CSV">${icon('download')}</button>
        <button class="icon-btn" onclick="reloadCurrentTable()" title="Refresh">${icon('refresh')}</button>
      </div>
    </div>

    <!-- Body Content Area -->
    <div class="content-body fill">
      <!-- Records: spreadsheet grid with formula bar -->
      <div id="view-records">
        <div class="formula-bar">
          <span class="cell-ref" id="cellRef">&nbsp;</span>
          <span class="fx">fx</span>
          <input type="text" id="formulaInput" class="formula-input" spellcheck="false" autocomplete="off" placeholder="Select a cell" disabled>
        </div>
        <div class="sheet-wrap" id="sheetWrap" tabindex="0">
          <table class="sheet" id="mainGridTable">
            <tbody><tr><td class="sheet-empty">Select a table from the sidebar or click + next to Tables to create one.</td></tr></tbody>
          </table>
        </div>
        <div class="sheet-status">
          <span id="sheetSummary"></span>
          <div class="pager" id="sheetPager" style="visibility: hidden;">
            <button class="icon-btn" id="pageFirst" title="First page" onclick="goToPage('first')">${icon('chevronsLeft')}</button>
            <button class="icon-btn" id="pagePrev" title="Previous page" onclick="goToPage('prev')">${icon('chevronLeft')}</button>
            <span class="pager-label" id="pageLabel"></span>
            <button class="icon-btn" id="pageNext" title="Next page" onclick="goToPage('next')">${icon('chevronRight')}</button>
            <button class="icon-btn" id="pageLast" title="Last page" onclick="goToPage('last')">${icon('chevronsRight')}</button>
          </div>
          <span class="sheet-hint">Double-click, Enter or type to edit &nbsp;·&nbsp; Esc cancels &nbsp;·&nbsp; Delete clears &nbsp;·&nbsp; Ctrl+C / Ctrl+V</span>
        </div>
      </div>

      <!-- Schema View -->
      <div id="view-schema" style="display: none;" class="table-container">
        <table class="data-grid" id="schemaGridTable">
          <thead>
            <tr>
              <th>COLUMN</th>
              <th>TYPE</th>
              <th>PRIMARY KEY</th>
              <th>AUTO INCREMENT</th>
              <th>UNIQUE</th>
              <th>NOT NULL</th>
            </tr>
          </thead>
          <tbody id="schemaTableBody"></tbody>
        </table>
      </div>

      <!-- SQL Console View -->
      <div id="view-sql" style="display: none;">
        <div class="sql-view-container">
          <textarea id="sqlInput" class="code-editor" placeholder="Write SQL query..." spellcheck="false">SELECT * FROM users LIMIT 25;</textarea>
          <div id="sqlError" class="msg error"></div>
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 12px;">
            <span id="sqlExecutionMeta" class="panel-hint">Ctrl + Enter to run</span>
            <div style="display: flex; gap: 8px;">
              <button class="btn" onclick="explainSql()" title="Show the plan without running the query">${icon('plan')}<span>Explain</span></button>
              <button class="btn btn-primary" onclick="runSql()">${icon('play')}<span>Run</span></button>
            </div>
          </div>
        </div>
        <div class="table-container" style="margin-top: 12px;">
          <table class="data-grid" id="sqlResultGrid">
            <thead><tr><th>Query output</th></tr></thead>
            <tbody><tr><td class="cell-empty">Results will appear here</td></tr></tbody>
          </table>
        </div>
      </div>

      <!-- RLS View -->
      <div id="view-rls" style="display: none;">
        <div class="sql-view-container">
          <div class="panel-title">Row-level security policies</div>
          <div id="rlsPoliciesList">Loading policies...</div>
        </div>
      </div>

      <!-- Metrics View -->
      <div id="view-metrics" style="display: none;">
        <div class="sql-view-container">
          <div class="panel-title">Database stats</div>
          <div id="statsDetail">Loading...</div>
        </div>
      </div>

      <!-- Storage: file browser for the selected bucket -->
      <div id="view-storage" style="display: none;">
        <div class="toolbar-bar" style="padding: 0 0 10px;">
          <div class="breadcrumb" id="storageBreadcrumb"></div>
          <div class="toolbar-actions">
            <input type="file" id="storageFileInput" multiple style="display: none;" onchange="uploadFiles(this.files); this.value = '';">
            <button class="btn btn-primary" id="storageUploadBtn" onclick="document.getElementById('storageFileInput').click()">${icon('upload')}<span>Upload</span></button>
            <button class="icon-btn" onclick="loadFiles(true)" title="Refresh">${icon('refresh')}</button>
            <button class="btn btn-danger" onclick="deleteCurrentBucket()">Delete bucket</button>
          </div>
        </div>
        <div class="upload-panel" id="uploadPanel" style="display: none;">
          <div class="upload-head">
            <span class="upload-title" id="uploadTitle"></span>
            <span class="upload-stats" id="uploadStats"></span>
            <button class="btn" id="uploadCancelBtn" onclick="cancelUpload()">Cancel</button>
            <button class="icon-btn" id="uploadCloseBtn" onclick="hideUploadPanel()" title="Dismiss" style="display: none;">${icon('close')}</button>
          </div>
          <div class="progress"><div class="progress-fill" id="uploadOverallBar"></div></div>
          <div class="upload-files" id="uploadFileList"></div>
        </div>
        <div class="table-container">
          <table class="data-grid">
            <thead>
              <tr><th>Name</th><th>Type</th><th>Size</th><th>Uploaded</th><th style="width: 96px;"></th></tr>
            </thead>
            <tbody id="storageFilesBody"></tbody>
          </table>
        </div>
        <div style="display: flex; justify-content: center; margin-top: 10px;">
          <button class="btn" id="storageLoadMore" style="display: none;" onclick="loadFiles(false)">Load more</button>
        </div>
      </div>

      <!-- Search: query an index, with highlighted hits and facets -->
      <div id="view-search" style="display: none;">
        <div class="search-bar">
          <div class="search-box search-box-wide">
            <span class="search-icon">${icon('search')}</span>
            <input type="text" id="searchQueryInput" autocomplete="off" spellcheck="false"
              placeholder='Search, e.g.  wireless "noise cancelling" -earbuds  head*'
              onkeydown="if (event.key === 'Enter') runIndexSearch(0)">
          </div>
          <button class="btn btn-primary" onclick="runIndexSearch(0)">${icon('search')}<span>Search</span></button>
          <button class="btn" id="dslToggle" onclick="toggleDsl()">Query DSL</button>
          <button class="icon-btn" onclick="showIndexInfo()" title="Mappings">${icon('info')}</button>
          <button class="icon-btn" onclick="reindexCurrent()" title="Rebuild index">${icon('refresh')}</button>
          <button class="btn btn-danger" onclick="deleteCurrentIndex()">Delete index</button>
        </div>
        <div id="dslPanel" style="display: none;">
          <textarea id="dslInput" class="code-editor" spellcheck="false" style="height: 150px;"></textarea>
          <div class="panel-hint" style="margin: 4px 0 8px;">Elasticsearch-style request: query, sort, aggs, highlight, from, size. Ctrl + Enter to run.</div>
        </div>
        <div id="searchError" class="msg error" style="margin-bottom: 8px;"></div>
        <div id="activeFilters" class="filter-chips"></div>
        <div class="search-layout">
          <section class="search-results">
            <div class="search-meta" id="searchMeta"></div>
            <div id="searchHits"></div>
            <div class="search-pager" id="searchPager"></div>
          </section>
          <aside class="search-facets" id="searchFacets"></aside>
        </div>
      </div>
${studioExtraHtml(icon)}
    </div>
  </main>

  <!-- Create Search Index Modal -->
  <div class="modal-backdrop" id="createIndexModal">
    <div class="modal-card">
      <h2>New search index</h2>
      <div class="form-group">
        <label class="form-label" for="newIndexName">Index name</label>
        <input type="text" class="form-input" id="newIndexName" placeholder="e.g. products" autocomplete="off">
      </div>
      <div class="form-group">
        <label class="form-label" for="newIndexSource">Keep in sync with</label>
        <select class="form-input" id="newIndexSource"></select>
      </div>
      <div class="form-group">
        <label class="form-label" for="newIndexAnalyzer">Text analyzer</label>
        <select class="form-input" id="newIndexAnalyzer">
          <option value="standard">Standard (any language, accent-insensitive)</option>
          <option value="english">English (stopwords and stemming: running = run)</option>
        </select>
      </div>
      <p class="panel-hint">Field types are detected from the data: text is full-text searchable and also gets an exact <code class="inline-code">.keyword</code> version for filters and facets.</p>
      <div id="createIndexError" class="form-error"></div>
      <div class="modal-actions">
        <button class="btn" onclick="closeModal('createIndexModal')">Cancel</button>
        <button class="btn btn-primary" onclick="submitCreateIndex()">Create Index</button>
      </div>
    </div>
  </div>

  <!-- Create Bucket Modal -->
  <div class="modal-backdrop" id="createBucketModal">
    <div class="modal-card">
      <h2>New bucket</h2>
      <div class="form-group">
        <label class="form-label" for="newBucketName">Bucket name</label>
        <input type="text" class="form-input" id="newBucketName" placeholder="e.g. avatars" autocomplete="off">
      </div>
      <div id="createBucketError" class="form-error"></div>
      <div class="modal-actions">
        <button class="btn" onclick="closeModal('createBucketModal')">Cancel</button>
        <button class="btn btn-primary" onclick="submitCreateBucket()">Create Bucket</button>
      </div>
    </div>
  </div>

  <!-- File Details Modal -->
  <div class="modal-backdrop" id="fileDetailsModal">
    <div class="modal-card wide">
      <h2 style="word-break: break-all;" id="fileDetailsTitle"></h2>
      <div id="fileDetailsBody"></div>
      <div class="modal-actions">
        <button class="btn" onclick="closeModal('fileDetailsModal')">Close</button>
      </div>
    </div>
  </div>

  <!-- Create Table Modal -->
  <div class="modal-backdrop" id="createTableModal">
    <div class="modal-card wide">
      <h2>New table</h2>
      <div class="form-group">
        <label class="form-label" for="newTableName">Table name</label>
        <input type="text" class="form-input" id="newTableName" placeholder="e.g. users" autocomplete="off">
      </div>

      <label class="form-label">Columns</label>
      <div class="col-row col-row-fixed">
        <span class="col-fixed-name">id</span>
        <span class="col-fixed-note">Number, added automatically</span>
      </div>
      <div id="columnRows"></div>
      <button class="btn btn-ghost" onclick="addColumnRow()">${icon('plus')}<span>Add column</span></button>

      <div id="createTableError" class="form-error"></div>
      <div class="modal-actions">
        <button class="btn" onclick="closeCreateTableModal()">Cancel</button>
        <button class="btn btn-primary" onclick="submitCreateTable()">Create Table</button>
      </div>
    </div>
  </div>

  <!-- Insert Record Modal -->
  <div class="modal-backdrop" id="addRowModal">
    <div class="modal-card">
      <h2 id="modalTitle">Insert Row</h2>
      <div id="modalFormFields"></div>
      <div id="addRowError" class="form-error"></div>
      <div class="modal-actions">
        <button class="btn" onclick="closeAddRowModal()">Cancel</button>
        <button class="btn btn-primary" onclick="submitNewRecord()">Insert</button>
      </div>
    </div>
  </div>

  <!-- Confirm Popup (used instead of window.confirm) -->
  <div class="modal-backdrop" id="confirmModal">
    <div class="modal-card confirm-card" id="confirmCard" role="alertdialog" aria-modal="true" aria-labelledby="confirmTitle">
      <div class="confirm-body">
        <div class="confirm-icon" id="confirmIcon"></div>
        <div style="min-width: 0;">
          <div class="confirm-title" id="confirmTitle"></div>
          <div class="confirm-message" id="confirmMessage"></div>
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn" id="confirmCancelBtn">Cancel</button>
        <button class="btn btn-primary" id="confirmOkBtn">OK</button>
      </div>
    </div>
  </div>

  <div id="toastStack" aria-live="polite"></div>

  <script>
    const ICONS = ${JSON.stringify(ICONS).replace(/</g, '\\u003c')};
    let currentTable = null;
    let tablesMeta = [];
    let currentRows = [];

    // ---------- Toasts ----------
    // notify(message, 'error' | 'success' | 'info'); errors stay longer than confirmations
    function notify(message, type) {
      type = type || 'error';
      const stack = document.getElementById('toastStack');
      const el = document.createElement('div');
      el.className = 'toast ' + type;
      el.setAttribute('role', type === 'error' ? 'alert' : 'status');
      el.innerHTML = '<span class="toast-icon">' + (type === 'success' ? ICONS.check : type === 'error' ? ICONS.alert : ICONS.info) + '</span>' +
        '<span class="toast-text"></span><button class="icon-btn" title="Dismiss">' + ICONS.close + '</button>';
      el.querySelector('.toast-text').textContent = message;

      let timer;
      const dismiss = () => {
        clearTimeout(timer);
        if (el.classList.contains('leaving')) return;
        el.classList.add('leaving');
        setTimeout(() => el.remove(), 160);
      };
      const arm = () => { timer = setTimeout(dismiss, type === 'error' ? 7000 : 3500); };
      el.querySelector('button').onclick = dismiss;
      // Keep the toast while the pointer is over it
      el.onmouseenter = () => clearTimeout(timer);
      el.onmouseleave = arm;

      stack.appendChild(el);
      while (stack.children.length > 4) stack.firstChild.remove();
      arm();
    }

    const toast = {
      success: message => notify(message, 'success'),
      error: message => notify(message, 'error'),
      info: message => notify(message, 'info'),
    };

    // ---------- Confirm popup ----------
    // await confirmDialog({ title, message, detail, confirmText, danger }) -> true / false
    let confirmResolve = null;

    function confirmDialog(options) {
      const modal = document.getElementById('confirmModal');
      if (confirmResolve) confirmResolve(false);

      document.getElementById('confirmCard').classList.toggle('danger', !!options.danger);
      document.getElementById('confirmIcon').innerHTML = options.danger ? ICONS.trash : ICONS.info;
      document.getElementById('confirmTitle').textContent = options.title || 'Are you sure?';
      const message = document.getElementById('confirmMessage');
      message.textContent = options.message || '';
      if (options.detail) {
        // Name of the thing being acted on, shown in bold
        const strong = document.createElement('strong');
        strong.textContent = options.detail;
        message.textContent = '';
        const [before, after] = (options.message || '{detail}').split('{detail}');
        message.append(before || '', strong, after || '');
      }

      const ok = document.getElementById('confirmOkBtn');
      ok.textContent = options.confirmText || 'Confirm';
      ok.className = 'btn ' + (options.danger ? 'btn-danger-solid' : 'btn-primary');
      const cancel = document.getElementById('confirmCancelBtn');
      cancel.textContent = options.cancelText || 'Cancel';

      modal.style.display = 'flex';
      // Destructive actions focus Cancel so Enter does not delete by accident
      setTimeout(() => (options.danger ? cancel : ok).focus(), 30);

      return new Promise(resolve => {
        confirmResolve = resolve;
        const finish = value => {
          if (confirmResolve !== resolve) return;
          confirmResolve = null;
          modal.style.display = 'none';
          resolve(value);
        };
        ok.onclick = () => finish(true);
        cancel.onclick = () => finish(false);
        modal.onclick = e => { if (e.target === modal) finish(false); };
      });
    }

    // Escape closes the top-most open popup (confirm counts as Cancel)
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      const open = [...document.querySelectorAll('.modal-backdrop')].filter(m => m.style.display === 'flex');
      const top = open[open.length - 1];
      if (!top) return;
      if (top.id === 'confirmModal') document.getElementById('confirmCancelBtn').click();
      else top.style.display = 'none';
    });

    function escapeHtml(value) {
      return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // Daylight / Dark theme
    function initTheme() {
      const saved = localStorage.getItem('antopus_theme') || 'light';
      document.documentElement.setAttribute('data-theme', saved);
      updateThemeIcon(saved);
    }

    function toggleDayLightMode() {
      const current = document.documentElement.getAttribute('data-theme');
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('antopus_theme', next);
      updateThemeIcon(next);
    }

    function updateThemeIcon(theme) {
      const btn = document.getElementById('themeToggleBtn');
      if (btn) btn.innerHTML = theme === 'dark' ? ICONS.moon : ICONS.sun;
    }

    async function initStudio() {
      initTheme();
      await fetchTables();
      await fetchBuckets();
      await fetchIndexes();
      await fetchViews();
      // The page opens on the overview; #graph, #kv ... open that view instead
      const start = location.hash.slice(1);
      showPanel(PANELS.includes(start) && start !== 'viewdef' ? start : 'overview');
    }

    async function fetchTables() {
      try {
        const res = await fetch('/api/tables');
        tablesMeta = await res.json();
        renderSidebarTables();

        if (tablesMeta.length > 0) {
          if (!currentTable || !tablesMeta.some(t => t.name === currentTable)) {
            selectTable(tablesMeta[0].name);
          } else {
            selectTable(currentTable);
          }
        } else {
          currentTable = null;
          document.getElementById('viewTitle').innerText = 'No tables';
          currentRows = [];
          renderGrid([]);
        }
      } catch (err) {
        toast.error('Could not load tables: ' + err.message);
      }
    }

    function renderSidebarTables() {
      const container = document.getElementById('sidebarTablesList');
      container.innerHTML = '';
      if (tablesMeta.length === 0) {
        container.innerHTML = '<div class="empty-hint">No tables yet</div>';
        return;
      }
      tablesMeta.forEach(t => {
        const item = document.createElement('div');
        item.className = 'nav-item' + (!currentBucket && !currentIndex && !currentPanel && currentTable === t.name ? ' active' : '');
        item.innerHTML = ICONS.table + '<span></span><span class="row-count"></span>';
        item.children[1].textContent = t.name;
        item.children[2].textContent = t.rowCount;
        item.onclick = () => selectTable(t.name);
        container.appendChild(item);
      });
    }

    async function selectTable(name) {
      if (currentBucket || currentIndex || currentPanel) showTableMode();
      if (currentTable !== name) {
        sheet.active = null;
        sheet.page = 0;
        sheet.query = '';
        document.getElementById('searchInput').value = '';
      }
      currentTable = name;
      document.getElementById('viewTitle').innerText = name;
      document.getElementById('sqlInput').value = 'SELECT * FROM ' + name + ' LIMIT 50;';
      renderSidebarTables();
      await reloadCurrentTable();
      renderSchema();
    }

    // Reload the page on screen (e.g. after an insert or delete), staying where we are
    async function reloadCurrentTable() {
      if (!currentTable) return;
      try {
        const first = sheet.rows[0];
        if (sheet.page > 0 && first && sheet.pk && first[sheet.pk] !== undefined) {
          await loadPage('from', first[sheet.pk]);
          // Everything from here on was deleted: show the new last page instead
          if (sheet.rows.length === 0 && sheet.hasPrev) await goToPage('last');
        } else {
          sheet.page = 0;
          await loadPage('first');
        }
      } catch (err) {
        toast.error('Could not load "' + currentTable + '": ' + err.message);
      }
    }

    // Table cell for any value: escaped, truncated with the full value in a tooltip
    function valueCell(val, className) {
      if (val === null || val === undefined) {
        return '<td' + (className ? ' class="' + className + '"' : '') + '><span style="color: var(--text-subtle);">NULL</span></td>';
      }
      if (typeof val === 'object') {
        const json = escapeHtml(JSON.stringify(val));
        return '<td title="' + json + '"><span class="cell-json">' + json + '</span></td>';
      }
      const text = escapeHtml(val);
      return '<td' + (className ? ' class="' + className + '"' : '') + ' title="' + text + '">' + text + '</td>';
    }

    // ---------- Spreadsheet grid (Records) ----------
    // rows: the page on screen (same objects as currentRows), cols: schema columns,
    // active: selected cell {r, c}, editing: open in-cell editor.
    // Pages come from the server one at a time (walked by primary key), so a page costs the
    // same at any table size: page = zero-based page index, total = row count (null while searching)
    const sheet = { rows: [], cols: [], pk: null, active: null, editing: null, page: 0, total: null, hasNext: false, hasPrev: false, query: '' };
    const PAGE_SIZE = 100;

    function pageCount() {
      return sheet.total === null ? null : Math.max(1, Math.ceil(sheet.total / PAGE_SIZE));
    }

    // Fetch one page. dir: first | next | prev | last | from (cursor = primary key to walk from)
    async function loadPage(dir, cursor, limit) {
      const table = currentTable;
      const params = new URLSearchParams({ table, dir, limit: String(limit || PAGE_SIZE) });
      if (cursor !== undefined && cursor !== null) params.set('cursor', JSON.stringify(cursor));
      if (sheet.query) params.set('q', sheet.query);
      const res = await fetch('/api/rows?' + params);
      const data = await res.json();
      if (currentTable !== table) return false;
      if (data.error) {
        toast.error('Could not load "' + table + '": ' + data.error);
        return false;
      }
      sheet.total = data.total;
      sheet.hasNext = data.hasNext;
      sheet.hasPrev = data.hasPrev;
      currentRows = data.rows;
      if (data.total !== null) document.getElementById('recordsCountBadge').innerText = data.total.toLocaleString();
      renderGrid(currentRows);
      return true;
    }

    // Go to another page; optionally select a cell on it ({ r, c } with r = -1 meaning last row)
    async function goToPage(where, select) {
      if (sheet.editing) finishEdit(true, 0, 0, true);
      const first = sheet.rows[0];
      const last = sheet.rows[sheet.rows.length - 1];
      let ok;
      if (where === 'next') {
        if (!sheet.hasNext || !last) return;
        ok = await loadPageAt(sheet.page + 1, 'next', last[sheet.pk]);
      } else if (where === 'prev') {
        if (!sheet.hasPrev || !first) return;
        ok = await loadPageAt(sheet.page - 1, 'prev', first[sheet.pk]);
      } else if (where === 'last') {
        const pages = pageCount();
        if (pages === null) return;
        // Keep pages aligned to multiples of PAGE_SIZE: the last page holds the remainder
        const size = sheet.total - (pages - 1) * PAGE_SIZE || PAGE_SIZE;
        ok = await loadPageAt(pages - 1, 'last', undefined, size);
      } else {
        ok = await loadPageAt(0, 'first');
      }
      if (!ok) return;
      document.getElementById('sheetWrap').scrollTop = 0;
      if (select && sheet.rows.length) {
        setActiveCell(select.r === -1 ? sheet.rows.length - 1 : Math.min(select.r, sheet.rows.length - 1), select.c);
      }
      document.getElementById('sheetWrap').focus({ preventScroll: true });
    }

    async function loadPageAt(page, dir, cursor, limit) {
      const before = sheet.page;
      sheet.page = Math.max(0, page);
      sheet.active = null;
      const ok = await loadPage(dir, cursor, limit);
      if (!ok) sheet.page = before;
      return ok;
    }

    const TYPE_LABELS = { INTEGER: 'int', INT: 'int', REAL: 'real', FLOAT: 'real', DOUBLE: 'real', NUMERIC: 'num', BOOLEAN: 'bool', BOOL: 'bool', JSON: 'json', TEXT: 'text', BLOB: 'blob' };

    function colLetter(index) {
      let s = '';
      for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
      return s;
    }

    function isReadonlyCol(col) {
      return !!(col.isPrimaryKey || col.isAutoIncrement || col.name === sheet.pk || (col.type || '').toUpperCase() === 'BLOB');
    }

    function typeOf(col) {
      return (col.type || 'TEXT').toUpperCase();
    }

    function defaultColWidth(col) {
      const t = typeOf(col);
      if (col.name === sheet.pk) return 72;
      if (t === 'INTEGER' || t === 'INT' || t === 'REAL' || t === 'FLOAT' || t === 'DOUBLE' || t === 'NUMERIC') return 110;
      if (t === 'BOOLEAN' || t === 'BOOL') return 90;
      if (t === 'JSON') return 280;
      return 190;
    }

    function colWidthsKey() { return 'antopus_colw:' + currentTable; }

    function loadColWidths() {
      try { return JSON.parse(localStorage.getItem(colWidthsKey()) || '{}'); } catch { return {}; }
    }

    // Text shown in a cell
    function displayText(val) {
      if (val === null || val === undefined) return 'NULL';
      if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
      if (typeof val === 'object') return JSON.stringify(val);
      return String(val);
    }

    // Text put in the editor / formula bar / clipboard
    function editText(val) {
      if (val === null || val === undefined) return '';
      if (typeof val === 'object') return JSON.stringify(val);
      return String(val);
    }

    // Turn typed text into a value of the column's type
    function parseCellInput(text, col) {
      const t = typeOf(col);
      const s = text.trim();
      if (s === '') return { value: null };
      if (t === 'INTEGER' || t === 'INT') {
        const n = Number(s);
        return Number.isInteger(n) ? { value: n } : { error: 'must be a whole number' };
      }
      if (t === 'REAL' || t === 'FLOAT' || t === 'DOUBLE' || t === 'NUMERIC') {
        const n = Number(s);
        return isFinite(n) ? { value: n } : { error: 'must be a number' };
      }
      if (t === 'BOOLEAN' || t === 'BOOL') {
        const v = s.toLowerCase();
        if (['true', '1', 'yes', 'y'].includes(v)) return { value: true };
        if (['false', '0', 'no', 'n'].includes(v)) return { value: false };
        return { error: 'must be true or false' };
      }
      if (t === 'JSON') {
        try { return { value: JSON.parse(s) }; } catch { return { error: 'is not valid JSON' }; }
      }
      return { value: text };
    }

    function cellHtml(val, col, r, c) {
      const cls = [];
      if (isReadonlyCol(col)) cls.push('readonly');
      if (val === null || val === undefined) cls.push('null');
      else if (typeof val === 'boolean') cls.push('bool');
      else if (typeof val === 'number') cls.push('num');
      else if (typeof val === 'object') cls.push('json');
      const text = escapeHtml(displayText(val));
      return '<td class="' + cls.join(' ') + '" data-r="' + r + '" data-c="' + c + '" title="' + text + '">' + text + '</td>';
    }

    function renderGrid(rows) {
      const table = document.getElementById('mainGridTable');
      const schema = tablesMeta.find(t => t.name === currentTable);
      rows = rows || [];
      const cols = schema && schema.columns.length
        ? schema.columns
        : (rows[0] ? Object.keys(rows[0]).map(name => ({ name, type: 'TEXT' })) : []);

      // A re-render (e.g. background reload) must not throw away a cell being edited
      let resume = null;
      if (sheet.editing && sheet.rows[sheet.editing.r] && sheet.cols[sheet.editing.c]) {
        resume = {
          pkVal: sheet.rows[sheet.editing.r][sheet.pk],
          col: sheet.cols[sheet.editing.c].name,
          text: sheet.editing.input.value,
          caret: sheet.editing.input.selectionStart
        };
      }

      // rows is one page (at most PAGE_SIZE rows) fetched from the server
      const offset = sheet.page * PAGE_SIZE;

      sheet.rows = rows;
      sheet.cols = cols;
      sheet.pk = (schema && schema.pk) || (cols[0] && cols[0].name) || null;
      sheet.editing = null;
      if (sheet.active && (sheet.active.r >= rows.length || sheet.active.c >= cols.length)) sheet.active = null;

      const colText = cols.length + (cols.length === 1 ? ' column' : ' columns');
      const range = (offset + 1).toLocaleString() + '–' + (offset + rows.length).toLocaleString();
      let summary;
      if (sheet.query) {
        summary = rows.length === 0 ? 'No matches' : 'Matches ' + range + (sheet.hasNext ? ' (more on next page)' : '');
      } else if (sheet.total !== null && sheet.total <= PAGE_SIZE && sheet.page === 0) {
        summary = sheet.total + (sheet.total === 1 ? ' row' : ' rows');
      } else {
        summary = 'Rows ' + (rows.length ? range : '0') + ' of ' + (sheet.total ?? 0).toLocaleString();
      }
      document.getElementById('sheetSummary').textContent = summary + '  ·  ' + colText;

      const pages = pageCount();
      document.getElementById('sheetPager').style.visibility = sheet.hasPrev || sheet.hasNext ? 'visible' : 'hidden';
      document.getElementById('pageLabel').textContent = 'Page ' + (sheet.page + 1).toLocaleString() + (pages ? ' of ' + pages.toLocaleString() : '');
      document.getElementById('pageFirst').disabled = document.getElementById('pagePrev').disabled = !sheet.hasPrev;
      document.getElementById('pageNext').disabled = !sheet.hasNext;
      document.getElementById('pageLast').disabled = !sheet.hasNext || pages === null;

      if (cols.length === 0) {
        table.innerHTML = '<tbody><tr><td class="sheet-empty">' + (currentTable ? 'This table has no columns.' : 'Select a table from the sidebar or click + next to Tables to create one.') + '</td></tr></tbody>';
        updateFormulaBar();
        return;
      }

      const widths = loadColWidths();
      let html = '<colgroup><col style="width: 46px;">' +
        cols.map(c => '<col style="width: ' + (widths[c.name] || defaultColWidth(c)) + 'px;">').join('') + '</colgroup>';

      html += '<thead><tr><th class="rownum"></th>' + cols.map((c, j) =>
        '<th data-c="' + j + '" title="' + escapeHtml(c.name + ' (' + (c.type || 'TEXT') + ')' + (isReadonlyCol(c) ? ', read-only' : '')) + '">' +
          '<div class="col-head">' +
            (c.name === sheet.pk ? '<span class="col-key">' + ICONS.key + '</span>' : '') +
            '<span class="col-name">' + escapeHtml(c.name) + '</span>' +
            '<span class="col-type">' + escapeHtml(TYPE_LABELS[typeOf(c)] || typeOf(c).toLowerCase()) + '</span>' +
          '</div>' +
          '<span class="col-resizer" data-c="' + j + '"></span>' +
        '</th>'
      ).join('') + '</tr></thead>';

      html += '<tbody>';
      if (rows.length === 0) {
        html += '<tr><td class="sheet-empty" colspan="' + (cols.length + 1) + '">' +
          (document.getElementById('searchInput').value ? 'No rows match your search.' : 'No rows yet. Use Insert Row to add one.') + '</td></tr>';
      } else {
        html += rows.map((row, r) =>
          '<tr><td class="rownum" data-r="' + r + '"><span class="row-num-label">' + (offset + r + 1) + '</span>' +
            '<button class="icon-btn danger row-del" title="Delete row" data-del="' + r + '">' + ICONS.trash + '</button></td>' +
            cols.map((c, j) => cellHtml(row[c.name], c, r, j)).join('') +
          '</tr>'
        ).join('');
      }
      html += '</tbody>';
      table.innerHTML = html;

      if (resume) {
        const r = rows.findIndex(row => row[sheet.pk] === resume.pkVal);
        const c = cols.findIndex(col => col.name === resume.col);
        if (r !== -1 && c !== -1) {
          setActiveCell(r, c, false);
          startEdit(resume.text);
          if (sheet.editing && resume.caret !== null) sheet.editing.input.setSelectionRange(resume.caret, resume.caret);
          return;
        }
      }
      if (sheet.active) setActiveCell(sheet.active.r, sheet.active.c, false);
      else updateFormulaBar();
    }

    function cellEl(r, c) {
      return document.querySelector('#mainGridTable td[data-r="' + r + '"][data-c="' + c + '"]');
    }

    function renderCell(r, c, flash) {
      const td = cellEl(r, c);
      if (!td) return;
      const tmp = document.createElement('tbody');
      tmp.innerHTML = '<tr>' + cellHtml(sheet.rows[r][sheet.cols[c].name], sheet.cols[c], r, c) + '</tr>';
      const fresh = tmp.querySelector('td');
      if (flash) fresh.classList.add(flash);
      if (sheet.active && sheet.active.r === r && sheet.active.c === c) fresh.classList.add('active');
      td.replaceWith(fresh);
      if (sheet.active && sheet.active.r === r && sheet.active.c === c) updateFormulaBar();
    }

    function setActiveCell(r, c, scroll) {
      if (!sheet.rows.length || !sheet.cols.length) return;
      r = Math.max(0, Math.min(sheet.rows.length - 1, r));
      c = Math.max(0, Math.min(sheet.cols.length - 1, c));
      const table = document.getElementById('mainGridTable');
      table.querySelectorAll('.active, .col-active, .row-active').forEach(el => el.classList.remove('active', 'col-active', 'row-active'));
      sheet.active = { r, c };
      const td = cellEl(r, c);
      if (td) {
        td.classList.add('active');
        if (scroll !== false) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const th = table.querySelector('th[data-c="' + c + '"]');
      if (th) th.classList.add('col-active');
      const rowNum = table.querySelector('td.rownum[data-r="' + r + '"]');
      if (rowNum) rowNum.classList.add('row-active');
      updateFormulaBar();
    }

    function updateFormulaBar() {
      const ref = document.getElementById('cellRef');
      const input = document.getElementById('formulaInput');
      if (!sheet.active || !sheet.rows.length) {
        ref.innerHTML = '&nbsp;';
        input.value = '';
        input.disabled = true;
        return;
      }
      const { r, c } = sheet.active;
      const col = sheet.cols[c];
      ref.textContent = colLetter(c) + (sheet.page * PAGE_SIZE + r + 1);
      input.disabled = false;
      input.readOnly = isReadonlyCol(col);
      input.title = input.readOnly ? col.name + ' cannot be edited' : 'Edit ' + col.name + ', press Enter to save';
      if (document.activeElement !== input) input.value = editText(sheet.rows[r][col.name]);
    }

    function startEdit(initialText) {
      if (!sheet.active || sheet.editing) return;
      const { r, c } = sheet.active;
      const col = sheet.cols[c];
      if (isReadonlyCol(col)) {
        toast.info('"' + col.name + '" is ' + (col.name === sheet.pk ? 'the primary key' : 'read-only') + ' and cannot be edited');
        return;
      }
      const td = cellEl(r, c);
      if (!td) return;
      const input = document.createElement('input');
      input.className = 'cell-editor';
      input.spellcheck = false;
      input.value = initialText !== undefined ? initialText : editText(sheet.rows[r][col.name]);
      td.classList.add('editing');
      td.textContent = '';
      td.appendChild(input);
      sheet.editing = { r, c, input };
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finishEdit(true, e.shiftKey ? -1 : 1, 0); }
        else if (e.key === 'Tab') { e.preventDefault(); finishEdit(true, 0, e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); finishEdit(false, 0, 0); }
      });
      input.addEventListener('blur', () => {
        // Switching to another window must not commit a half-typed value; focus returns here later
        if (!document.hasFocus()) return;
        if (sheet.editing && sheet.editing.input === input) finishEdit(true, 0, 0, true);
      });
      input.addEventListener('input', () => {
        const fx = document.getElementById('formulaInput');
        fx.value = input.value;
      });
    }

    // Close the editor (saving or not), then optionally move the selection
    function finishEdit(save, dr, dc, fromBlur) {
      const ed = sheet.editing;
      if (!ed) return;
      if (save) {
        const ok = commitValue(ed.r, ed.c, ed.input.value);
        if (!ok) {
          // Invalid input: keep editing so nothing is lost (but never trap focus on blur)
          if (!fromBlur) ed.input.focus();
          else { sheet.editing = null; renderCell(ed.r, ed.c); }
          return;
        }
      } else {
        sheet.editing = null;
        renderCell(ed.r, ed.c);
      }
      sheet.editing = null;
      if (!fromBlur) {
        // Moving down past the last row on a page continues on the next page
        if (dr || dc) moveSelection(dr, dc);
        else setActiveCell(ed.r, ed.c);
        document.getElementById('sheetWrap').focus({ preventScroll: true });
      }
    }

    // Validate and save a value typed for cell (r, c). Returns false if the text is invalid.
    function commitValue(r, c, text) {
      const col = sheet.cols[c];
      const row = sheet.rows[r];
      if (!col || !row || isReadonlyCol(col)) return true;
      const parsed = parseCellInput(text, col);
      if (parsed.error) {
        toast.error('"' + col.name + '" ' + parsed.error);
        return false;
      }
      const old = row[col.name];
      if (sheet.editing && sheet.editing.r === r && sheet.editing.c === c) sheet.editing = null;
      if (JSON.stringify(old === undefined ? null : old) === JSON.stringify(parsed.value)) {
        renderCell(r, c);
        return true;
      }
      row[col.name] = parsed.value;
      renderCell(r, c, 'saving');
      saveCell(row, col, parsed.value, old);
      return true;
    }

    async function saveCell(row, col, value, old) {
      const table = currentTable;
      const pkVal = row[sheet.pk];
      const locate = () => {
        if (currentTable !== table) return null;
        const r = sheet.rows.indexOf(row);
        const c = sheet.cols.findIndex(x => x.name === col.name);
        return r === -1 || c === -1 ? null : { r, c };
      };
      let error = null;
      try {
        const res = await fetch('/api/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ table, pkVal, column: col.name, value })
        });
        const data = await res.json();
        if (data.error) error = data.error;
        else if (data.row) Object.assign(row, data.row);
      } catch (err) {
        error = err.message;
      }
      if (error) {
        row[col.name] = old;
        toast.error('Could not save "' + col.name + '": ' + error);
      }
      const at = locate();
      if (at) renderCell(at.r, at.c, error ? null : 'saved');
    }

    function moveSelection(dr, dc) {
      if (!sheet.active) return setActiveCell(0, 0);
      const r = sheet.active.r + dr;
      const c = Math.max(0, Math.min(sheet.cols.length - 1, sheet.active.c + dc));
      // Stepping past the first/last row of a page flips to the neighbouring page
      if (dr > 0 && r >= sheet.rows.length && sheet.hasNext) return goToPage('next', { r: r - sheet.rows.length, c });
      if (dr < 0 && r < 0 && sheet.hasPrev) return goToPage('prev', { r: r === -1 ? -1 : Math.max(0, PAGE_SIZE + r), c });
      setActiveCell(r, c);
    }

    // Grid interaction (delegated once; the table is re-rendered freely)
    (function initSheet() {
      const wrap = document.getElementById('sheetWrap');
      const table = document.getElementById('mainGridTable');
      const fx = document.getElementById('formulaInput');

      table.addEventListener('mousedown', e => {
        const del = e.target.closest('[data-del]');
        if (del) return;
        if (e.target.closest('.col-resizer')) return;
        const td = e.target.closest('td[data-c]');
        if (!td) return;
        if (sheet.editing) {
          if (td.classList.contains('editing')) return;
          finishEdit(true, 0, 0, true);
        }
        e.preventDefault();
        setActiveCell(Number(td.dataset.r), Number(td.dataset.c), false);
        wrap.focus({ preventScroll: true });
      });

      table.addEventListener('dblclick', e => {
        const td = e.target.closest('td[data-c]');
        if (td && !sheet.editing) startEdit();
      });

      table.addEventListener('click', e => {
        const del = e.target.closest('[data-del]');
        if (!del) return;
        const row = sheet.rows[Number(del.dataset.del)];
        if (row) deleteRow(row[sheet.pk]);
      });

      wrap.addEventListener('keydown', e => {
        if (sheet.editing || !sheet.rows.length) return;
        const mod = e.ctrlKey || e.metaKey;
        const keys = {
          ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
          PageUp: [-10, 0], PageDown: [10, 0]
        };
        if (keys[e.key]) {
          e.preventDefault();
          const [dr, dc] = keys[e.key];
          if (mod && sheet.active) {
            // Ctrl+Arrow jumps to the edge, like a spreadsheet
            setActiveCell(dr ? (dr < 0 ? 0 : sheet.rows.length - 1) : sheet.active.r, dc ? (dc < 0 ? 0 : sheet.cols.length - 1) : sheet.active.c);
          } else {
            moveSelection(dr, dc);
          }
          return;
        }
        if (!sheet.active) {
          if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); setActiveCell(0, 0); }
          return;
        }
        if (e.key === 'Tab') { e.preventDefault(); moveSelection(0, e.shiftKey ? -1 : 1); }
        else if (e.key === 'Home') { e.preventDefault(); setActiveCell(mod ? 0 : sheet.active.r, 0); }
        else if (e.key === 'End') { e.preventDefault(); setActiveCell(mod ? sheet.rows.length - 1 : sheet.active.r, sheet.cols.length - 1); }
        else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); startEdit(); }
        else if (e.key === 'Delete') {
          e.preventDefault();
          const col = sheet.cols[sheet.active.c];
          if (isReadonlyCol(col)) startEdit(); // shows the read-only message
          else commitValue(sheet.active.r, sheet.active.c, '');
        }
        else if (e.key === 'Backspace') { e.preventDefault(); startEdit(''); }
        else if (e.key.length === 1 && !mod && !e.altKey) { e.preventDefault(); startEdit(e.key); }
      });

      // Copy / paste the selected cell
      wrap.addEventListener('copy', e => {
        if (sheet.editing || !sheet.active) return;
        e.preventDefault();
        const { r, c } = sheet.active;
        e.clipboardData.setData('text/plain', editText(sheet.rows[r][sheet.cols[c].name]));
        toast.info('Copied ' + colLetter(c) + (sheet.page * PAGE_SIZE + r + 1));
      });

      wrap.addEventListener('paste', e => {
        if (sheet.editing || !sheet.active) return;
        e.preventDefault();
        const text = (e.clipboardData.getData('text/plain') || '').replace(/[\\r\\n]+$/, '');
        const col = sheet.cols[sheet.active.c];
        if (isReadonlyCol(col)) { startEdit(); return; }
        commitValue(sheet.active.r, sheet.active.c, text);
      });

      // Formula bar edits the selected cell
      fx.addEventListener('keydown', e => {
        if (!sheet.active) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (fx.readOnly) return;
          if (commitValue(sheet.active.r, sheet.active.c, fx.value)) {
            setActiveCell(sheet.active.r + 1, sheet.active.c);
            wrap.focus({ preventScroll: true });
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          fx.value = editText(sheet.rows[sheet.active.r][sheet.cols[sheet.active.c].name]);
          wrap.focus({ preventScroll: true });
        }
      });
      fx.addEventListener('blur', () => {
        if (!sheet.active || fx.readOnly || sheet.editing) return;
        const { r, c } = sheet.active;
        const current = editText(sheet.rows[r] && sheet.rows[r][sheet.cols[c].name]);
        if (fx.value !== current && !commitValue(r, c, fx.value)) fx.value = current;
      });

      // Drag a header edge to resize a column; widths are remembered per table
      table.addEventListener('mousedown', e => {
        const handle = e.target.closest('.col-resizer');
        if (!handle) return;
        e.preventDefault();
        e.stopPropagation();
        const c = Number(handle.dataset.c);
        const colEl = table.querySelectorAll('col')[c + 1];
        const startX = e.clientX;
        const startW = colEl.getBoundingClientRect().width || parseInt(colEl.style.width, 10);
        handle.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
        const onMove = ev => { colEl.style.width = Math.max(48, Math.round(startW + ev.clientX - startX)) + 'px'; };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          handle.classList.remove('dragging');
          document.body.style.cursor = '';
          const widths = loadColWidths();
          widths[sheet.cols[c].name] = parseInt(colEl.style.width, 10);
          localStorage.setItem(colWidthsKey(), JSON.stringify(widths));
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      }, true);
    })();

    function renderSchema() {
      const thead = document.querySelector('#schemaGridTable thead');
      const tbody = document.getElementById('schemaTableBody');

      if (!tablesMeta || tablesMeta.length === 0) {
        thead.innerHTML = '<tr><th>No Tables Created</th></tr>';
        tbody.innerHTML = '<tr><td class="cell-empty">No tables yet.</td></tr>';
        return;
      }

      const flag = on => on ? '<span class="flag-yes">' + ICONS.check + '</span>' : '<span class="flag-no">–</span>';
      const schema = tablesMeta.find(t => t.name === currentTable) || tablesMeta[0];
      if (schema) {
        thead.innerHTML = '<tr><th>Column</th><th>Type</th><th>Primary key</th><th>Auto inc.</th><th>Unique</th><th>Not null</th></tr>';
        tbody.innerHTML = schema.columns.map(c => {
          return '<tr>' +
            '<td style="font-weight: 500;">' + escapeHtml(c.name) + '</td>' +
            '<td><code class="inline-code">' + escapeHtml(c.type) + '</code></td>' +
            '<td>' + flag(c.isPrimaryKey) + '</td>' +
            '<td>' + flag(c.isAutoIncrement) + '</td>' +
            '<td>' + flag(c.isUnique) + '</td>' +
            '<td>' + flag(c.isNotNull) + '</td>' +
          '</tr>';
        }).join('');
      }
    }

    // Search runs on the server across the whole table and returns the first page of matches
    let searchTimer = null;
    function filterGridData() {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        sheet.query = document.getElementById('searchInput').value.trim();
        goToPage('first');
      }, 250);
    }

    async function runSql() {
      const sql = document.getElementById('sqlInput').value;
      const meta = document.getElementById('sqlExecutionMeta');
      const errorBox = document.getElementById('sqlError');
      const table = document.getElementById('sqlResultGrid');
      meta.innerText = 'Running...';
      errorBox.classList.remove('show');

      let data;
      try {
        const res = await fetch('/api/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql })
        });
        data = await res.json();
      } catch (err) {
        data = { error: err.message };
      }

      if (data.error) {
        // Error gets its own line; stale results from an earlier query are cleared
        meta.innerText = 'Query failed';
        errorBox.textContent = data.error;
        errorBox.classList.add('show');
        table.innerHTML = '<thead><tr><th>Query output</th></tr></thead><tbody><tr><td class="cell-empty">No results</td></tr></tbody>';
        return;
      }

      meta.innerText = data.rowCount + ' row(s) in ' + data.durationMs + ' ms';
      if (!data.rows || data.rows.length === 0) {
        table.innerHTML = '<thead><tr><th>Result</th></tr></thead><tbody><tr><td class="cell-empty">' + (data.rowCount !== undefined ? data.rowCount + ' row(s) affected.' : 'Query succeeded with 0 rows.') + '</td></tr></tbody>';
        return;
      }
      const headers = Object.keys(data.rows[0]);
      table.innerHTML = '<thead><tr>' + headers.map(h => '<th>' + escapeHtml(h) + '</th>').join('') + '</tr></thead><tbody>' +
        data.rows.map(r => '<tr>' + headers.map(h => valueCell(r[h])).join('') + '</tr>').join('') +
        '</tbody>';

      // If query was DDL or DML, refresh table list
      if (/create|drop|alter|insert|delete|update/i.test(sql)) {
        fetchTables();
      }
    }

    function switchMainTab(tab) {
      // 1. Highlight the active tab
      document.querySelectorAll('.seg-tab').forEach(t => t.classList.remove('active'));
      const activeTab = document.getElementById('tab-' + tab);
      if (activeTab) activeTab.classList.add('active');

      // 2. Search / export / refresh only apply to the Records view, which also fills the screen height
      document.getElementById('recordsToolbar').style.display = tab === 'records' ? 'flex' : 'none';
      document.querySelector('.content-body').classList.toggle('fill', tab === 'records');

      // 3. Toggle view sections
      ['records', 'schema', 'sql', 'rls', 'metrics'].forEach(v => {
        const el = document.getElementById('view-' + v);
        if (el) el.style.display = (v === tab) ? 'block' : 'none';
      });

      // 4. View-specific loaders
      if (tab === 'records') {
        reloadCurrentTable();
      } else if (tab === 'schema') {
        renderSchema();
      } else if (tab === 'sql') {
        setTimeout(() => document.getElementById('sqlInput')?.focus(), 50);
      } else if (tab === 'rls') {
        loadRLS();
      } else if (tab === 'metrics') {
        loadMetrics();
      }
    }

    async function loadRLS() {
      const res = await fetch('/api/stats');
      const data = await res.json();
      const div = document.getElementById('rlsPoliciesList');
      let html = '';
      if (!data.rlsPolicies || data.rlsPolicies.length === 0) {
        html += '<p class="panel-hint" style="margin-bottom: 12px;">No row-level security policies are active, so all queries run unrestricted. Define policies in code with ' +
          '<code class="inline-code">db.policy("users", { for: ["SELECT"], using: (ctx, row) => ... })</code></p>';
      } else {
        html += '<pre class="code-editor" style="height: auto; max-height: 240px; margin-bottom: 12px;">' + escapeHtml(JSON.stringify(data.rlsPolicies, null, 2)) + '</pre>';
      }

      html += '<div style="border-top: 1px solid var(--border-subtle); padding-top: 12px; display: flex; flex-direction: column; gap: 8px;">' +
        '<div class="panel-title">Test a query as a user</div>' +
        '<p class="panel-hint">Run a query with a security context to see which rows it can access.</p>' +
        '<input type="text" id="rlsContextInput" class="form-input" placeholder="Context JSON, e.g. {&quot;tenantId&quot;: &quot;tenant_1&quot;, &quot;role&quot;: &quot;admin&quot;}">' +
        '<div style="display: flex; gap: 8px;">' +
          '<input type="text" id="rlsQueryInput" class="form-input" style="flex: 1;" placeholder="SELECT * FROM ' + escapeHtml(currentTable || 'users') + ';">' +
          '<button class="btn btn-primary" onclick="testRlsQuery()">Run with context</button>' +
        '</div>' +
        '<div id="rlsTestError" class="msg error"></div>' +
        '<div id="rlsTestResult"></div>' +
      '</div>';

      div.innerHTML = html;
    }

    async function testRlsQuery() {
      const sql = document.getElementById('rlsQueryInput').value || ('SELECT * FROM ' + (currentTable || 'users') + ';');
      const errorBox = document.getElementById('rlsTestError');
      const resultDiv = document.getElementById('rlsTestResult');
      errorBox.classList.remove('show');
      resultDiv.innerHTML = '';

      let context = {};
      try {
        const ctxStr = document.getElementById('rlsContextInput').value;
        if (ctxStr) context = JSON.parse(ctxStr);
      } catch (err) {
        errorBox.textContent = 'Context is not valid JSON: ' + err.message;
        errorBox.classList.add('show');
        return;
      }
      const res = await fetch('/api/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, context })
      });
      const data = await res.json();
      if (data.error) {
        errorBox.textContent = data.error;
        errorBox.classList.add('show');
        return;
      }
      resultDiv.innerHTML = '<p class="panel-hint">Returned ' + data.rowCount + ' row(s) in ' + data.durationMs + ' ms</p>' +
        '<pre class="code-editor" style="height: auto; max-height: 220px; margin-top: 6px;">' + escapeHtml(JSON.stringify(data.rows, null, 2)) + '</pre>';
    }

    async function loadMetrics() {
      const res = await fetch('/api/stats');
      const data = await res.json();
      const row = (label, value) => '<div class="stat-row"><span>' + label + '</span><span>' + escapeHtml(value) + '</span></div>';
      document.getElementById('statsDetail').innerHTML =
        row('Database file', data.dbPath) +
        row('File format', 'v' + data.about.formatVersion + (data.about.encrypted ? ', encrypted' : '')) +
        row('Antopus', data.about.version) +
        row('Tables', data.tables) +
        row('Storage buckets', data.buckets) +
        row('Search indexes', data.searchIndexes) +
        row('Cached pages', data.cachedPages + ' (' + (data.cachedPages * 4) + ' KB)');
    }

    // Modal: Create Table (column builder, SQL is generated)
    const COLUMN_TYPES = [
      { value: 'TEXT', label: 'Text' },
      { value: 'INTEGER', label: 'Number' },
      { value: 'REAL', label: 'Decimal' },
      { value: 'BOOLEAN', label: 'Yes / No' },
      { value: 'JSON', label: 'JSON' },
    ];
    const RESERVED_WORDS = ${JSON.stringify([...SQL_RESERVED_WORDS])};
    const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

    function openCreateTableModal() {
      document.getElementById('newTableName').value = '';
      document.getElementById('columnRows').innerHTML = '';
      document.getElementById('createTableError').textContent = '';
      addColumnRow('name', 'TEXT', { required: true });
      document.getElementById('createTableModal').style.display = 'flex';
      setTimeout(() => document.getElementById('newTableName').focus(), 50);
    }
    function closeCreateTableModal() {
      document.getElementById('createTableModal').style.display = 'none';
    }

    function addColumnRow(name, type, flags) {
      const row = document.createElement('div');
      row.className = 'col-row';
      row.innerHTML =
        '<input type="text" class="form-input col-name" placeholder="Column name" autocomplete="off">' +
        '<select class="form-input col-type">' +
          COLUMN_TYPES.map(t => '<option value="' + t.value + '">' + t.label + '</option>').join('') +
        '</select>' +
        '<label class="check-label" title="Value must be filled in"><input type="checkbox" class="col-required"> Required</label>' +
        '<label class="check-label" title="No two rows can have the same value"><input type="checkbox" class="col-unique"> Unique</label>' +
        '<button class="icon-btn danger" title="Remove column">' + ICONS.close + '</button>';
      row.querySelector('.col-name').value = name || '';
      row.querySelector('.col-type').value = type || 'TEXT';
      row.querySelector('.col-required').checked = !!(flags && flags.required);
      row.querySelector('.col-unique').checked = !!(flags && flags.unique);
      row.querySelector('.icon-btn').onclick = () => row.remove();
      document.getElementById('columnRows').appendChild(row);
      if (!name) row.querySelector('.col-name').focus();
    }

    // Returns an error message, or null if the name is usable
    function checkName(name, what) {
      if (!name) return what + ' name is required.';
      if (!NAME_PATTERN.test(name)) return what + ' "' + name + '" can only use letters, numbers and _, and cannot start with a number.';
      if (RESERVED_WORDS.includes(name.toUpperCase())) return '"' + name + '" is a reserved word. Choose another ' + what.toLowerCase() + ' name.';
      return null;
    }

    function buildCreateTableSql() {
      const tableName = document.getElementById('newTableName').value.trim();
      const tableErr = checkName(tableName, 'Table');
      if (tableErr) return { error: tableErr };
      if (tablesMeta.some(t => t.name.toLowerCase() === tableName.toLowerCase())) {
        return { error: 'A table named "' + tableName + '" already exists.' };
      }

      const defs = ['id INTEGER PRIMARY KEY AUTOINCREMENT'];
      const seen = new Set(['id']);
      for (const row of document.querySelectorAll('#columnRows .col-row')) {
        const name = row.querySelector('.col-name').value.trim();
        if (!name) continue; // ignore empty rows
        const err = checkName(name, 'Column');
        if (err) return { error: err };
        if (name.toLowerCase() === 'id') return { error: 'Every table already has an "id" column. Choose another name.' };
        if (seen.has(name.toLowerCase())) return { error: 'Column "' + name + '" is listed twice.' };
        seen.add(name.toLowerCase());

        let def = name + ' ' + row.querySelector('.col-type').value;
        if (row.querySelector('.col-required').checked) def += ' NOT NULL';
        if (row.querySelector('.col-unique').checked) def += ' UNIQUE';
        defs.push(def);
      }
      return { tableName, sql: 'CREATE TABLE ' + tableName + ' (' + defs.join(', ') + ');' };
    }

    async function submitCreateTable() {
      const errorBox = document.getElementById('createTableError');
      const built = buildCreateTableSql();
      if (built.error) {
        errorBox.textContent = built.error;
        return;
      }
      errorBox.textContent = '';
      const name = built.tableName;
      const sql = built.sql;
      const res = await fetch('/api/create-table', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql })
      });
      const data = await res.json();
      if (data.error) {
        errorBox.textContent = data.error;
        return;
      }
      closeCreateTableModal();
      toast.success('Table "' + name + '" created');
      await fetchTables();
      selectTable(name);
      switchMainTab('records');
    }

    // Modal: Insert Row
    function openAddRowModal() {
      if (!currentTable || tablesMeta.length === 0) {
        openCreateTableModal();
        return;
      }
      const schema = tablesMeta.find(t => t.name === currentTable);
      if (!schema) {
        openCreateTableModal();
        return;
      }
      const typeLabel = t => (COLUMN_TYPES.find(x => x.value === t) || { label: t }).label;
      const container = document.getElementById('modalFormFields');
      container.innerHTML = schema.columns
        .filter(c => !c.isAutoIncrement)
        .map(c => {
          const id = 'field_' + c.name;
          let field;
          if (c.type === 'BOOLEAN') {
            field = '<select class="form-input" id="' + id + '">' +
              (c.isNotNull ? '' : '<option value="">(empty)</option>') +
              '<option value="true">Yes</option><option value="false">No</option></select>';
          } else if (c.type === 'INTEGER' || c.type === 'INT' || c.type === 'REAL') {
            field = '<input type="number" class="form-input" id="' + id + '"' + (c.type === 'REAL' ? ' step="any"' : ' step="1"') + '>';
          } else {
            field = '<input type="text" class="form-input" id="' + id + '" autocomplete="off"' +
              (c.type === 'JSON' ? ' placeholder="{&quot;key&quot;: &quot;value&quot;}"' : '') + '>';
          }
          return '<div class="form-group">' +
            '<label class="form-label" for="' + id + '">' + c.name + ' <span style="font-weight:400;">· ' + typeLabel(c.type) +
            (c.isNotNull ? ' · required' : '') + '</span></label>' + field +
          '</div>';
        }).join('');
      document.getElementById('addRowError').textContent = '';
      document.getElementById('addRowModal').style.display = 'flex';
    }
    function closeAddRowModal() {
      document.getElementById('addRowModal').style.display = 'none';
    }
    async function submitNewRecord() {
      const schema = tablesMeta.find(t => t.name === currentTable);
      if (!schema) return;
      const errorBox = document.getElementById('addRowError');
      errorBox.textContent = '';
      const data = {};
      for (const c of schema.columns.filter(c => !c.isAutoIncrement)) {
        const val = document.getElementById('field_' + c.name).value.trim();
        if (val === '') {
          data[c.name] = null; // empty field = no value (NOT NULL is enforced by the server)
        } else if (c.type === 'INT' || c.type === 'INTEGER') {
          data[c.name] = parseInt(val, 10);
        } else if (c.type === 'REAL') {
          data[c.name] = parseFloat(val);
        } else if (c.type === 'BOOLEAN') {
          data[c.name] = val === 'true';
        } else if (c.type === 'JSON') {
          try { data[c.name] = JSON.parse(val); }
          catch { errorBox.textContent = '"' + c.name + '" is not valid JSON.'; return; }
        } else {
          data[c.name] = val;
        }
      }
      const res = await fetch('/api/insert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ table: currentTable, data })
      });
      const resData = await res.json();
      if (resData.error) {
        errorBox.textContent = resData.error;
        return;
      }
      closeAddRowModal();
      toast.success('Row inserted into "' + currentTable + '"');
      await reloadCurrentTable();
      fetchTables();
    }

    async function deleteRow(pkVal) {
      const schema = tablesMeta.find(t => t.name === currentTable);
      if (!schema) return;
      const ok = await confirmDialog({
        title: 'Delete row?',
        message: 'The row with ' + schema.pk + ' = {detail} will be permanently removed from "' + currentTable + '".',
        detail: String(pkVal),
        confirmText: 'Delete row',
        danger: true
      });
      if (!ok) return;
      const res = await fetch('/api/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ table: currentTable, pkCol: schema.pk, pkVal })
      });
      const data = await res.json();
      if (data.error) toast.error('Delete failed: ' + data.error);
      else toast.success('Row deleted');
      await reloadCurrentTable();
      fetchTables();
    }

    // The server streams the whole table, so exports work at any size
    function exportData(format) {
      if (!currentTable) return;
      if (sheet.total === 0) {
        toast.info('Nothing to export: "' + currentTable + '" has no rows');
        return;
      }
      const a = document.createElement('a');
      a.href = '/api/export?table=' + encodeURIComponent(currentTable);
      a.download = currentTable + '.csv';
      a.click();
      toast.success('Exporting ' + (sheet.total !== null ? sheet.total.toLocaleString() + ' row(s)' : 'all rows') + ' to ' + a.download);
    }

    // ---------- Storage (buckets & files) ----------
    let bucketsMeta = [];
    let currentBucket = null;
    let currentPrefix = '';
    let storageCursor = null;

    function closeModal(id) {
      document.getElementById(id).style.display = 'none';
    }

    function storageFileUrl(key, bucket) {
      return '/api/storage/buckets/' + encodeURIComponent(bucket || currentBucket) + '/files/' +
        key.split('/').map(encodeURIComponent).join('/');
    }

    function formatBytes(n) {
      if (n < 1024) return n + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let v = n / 1024, i = 0;
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return v.toFixed(v < 10 ? 1 : 0) + ' ' + units[i];
    }

    async function storageError(res) {
      try { return (await res.json()).error || res.statusText; } catch { return res.statusText; }
    }

    async function fetchBuckets() {
      try {
        const res = await fetch('/api/storage/buckets');
        bucketsMeta = (await res.json()).buckets || [];
      } catch (err) {
        console.error('Failed to fetch buckets:', err);
        bucketsMeta = [];
      }
      renderSidebarBuckets();
    }

    function renderSidebarBuckets() {
      const container = document.getElementById('sidebarBucketsList');
      container.innerHTML = '';
      if (bucketsMeta.length === 0) {
        container.innerHTML = '<div class="empty-hint">No buckets yet</div>';
        return;
      }
      bucketsMeta.forEach(b => {
        const item = document.createElement('div');
        item.className = 'nav-item' + (currentBucket === b.name ? ' active' : '');
        item.innerHTML = ICONS.bucket + '<span></span>';
        item.children[1].textContent = b.name;
        item.onclick = () => selectBucket(b.name);
        container.appendChild(item);
      });
    }

    function showStorageMode() {
      document.querySelector('.segmented-tabs-bar').style.display = 'none';
      document.getElementById('recordsToolbar').style.display = 'none';
      document.getElementById('insertRowBtn').style.display = 'none';
      ['records', 'schema', 'sql', 'rls', 'metrics'].forEach(v => {
        document.getElementById('view-' + v).style.display = 'none';
      });
      document.getElementById('view-search').style.display = 'none';
      leavePanel();
      document.getElementById('view-storage').style.display = 'block';
      document.querySelector('.content-body').classList.remove('fill');
    }

    function showTableMode() {
      currentBucket = null;
      currentIndex = null;
      leavePanel();
      document.getElementById('view-storage').style.display = 'none';
      document.getElementById('view-search').style.display = 'none';
      document.querySelector('.segmented-tabs-bar').style.display = 'flex';
      document.getElementById('recordsToolbar').style.display = 'flex';
      document.getElementById('insertRowBtn').style.display = '';
      document.querySelectorAll('.seg-tab').forEach(t => t.classList.toggle('active', t.id === 'tab-records'));
      ['records', 'schema', 'sql', 'rls', 'metrics'].forEach(v => {
        document.getElementById('view-' + v).style.display = v === 'records' ? 'block' : 'none';
      });
      document.querySelector('.content-body').classList.add('fill');
      renderSidebarBuckets();
      renderSidebarIndexes();
    }

    function selectBucket(name) {
      currentBucket = name;
      currentIndex = null;
      currentPrefix = '';
      document.getElementById('viewTitle').innerText = name;
      showStorageMode();
      renderSidebarTables();
      renderSidebarBuckets();
      renderSidebarIndexes();
      loadFiles(true);
    }

    function openFolder(prefix) {
      currentPrefix = prefix;
      loadFiles(true);
    }

    function renderBreadcrumb() {
      const box = document.getElementById('storageBreadcrumb');
      box.innerHTML = '';
      const parts = currentPrefix.split('/').filter(p => p.length > 0);
      const crumbs = [{ label: currentBucket, prefix: '' }];
      let acc = '';
      parts.forEach(p => { acc += p + '/'; crumbs.push({ label: p, prefix: acc }); });
      crumbs.forEach((c, i) => {
        if (i > 0) {
          const sep = document.createElement('span');
          sep.textContent = '/';
          box.appendChild(sep);
        }
        const el = document.createElement('span');
        el.className = 'crumb' + (i === crumbs.length - 1 ? ' current' : '');
        el.textContent = c.label;
        if (i < crumbs.length - 1) el.onclick = () => openFolder(c.prefix);
        box.appendChild(el);
      });
    }

    async function loadFiles(reset) {
      if (!currentBucket) return;
      const body = document.getElementById('storageFilesBody');
      if (reset) {
        storageCursor = null;
        body.innerHTML = '';
        renderBreadcrumb();
      }
      const params = new URLSearchParams({ delimiter: '/', limit: '200', prefix: currentPrefix });
      if (storageCursor) params.set('cursor', storageCursor);

      const res = await fetch('/api/storage/buckets/' + encodeURIComponent(currentBucket) + '/files?' + params);
      if (!res.ok) {
        body.innerHTML = '<tr><td colspan="5" class="cell-empty" style="color: var(--danger) !important;"></td></tr>';
        body.querySelector('td').textContent = 'Error: ' + await storageError(res);
        return;
      }
      const data = await res.json();
      storageCursor = data.nextCursor;
      document.getElementById('storageLoadMore').style.display = storageCursor ? '' : 'none';

      data.folders.forEach(folder => body.appendChild(folderRow(folder)));
      data.files.forEach(file => body.appendChild(fileRow(file)));

      if (body.children.length === 0) {
        body.innerHTML = '<tr><td colspan="5" class="cell-empty">' +
          (currentPrefix ? 'This folder is empty.' : 'No files yet. Click Upload or drop files here.') + '</td></tr>';
      }
    }

    function cell(content) {
      const td = document.createElement('td');
      if (typeof content === 'string') td.textContent = content;
      else if (content) td.appendChild(content);
      return td;
    }

    function folderRow(folder) {
      const tr = document.createElement('tr');
      const name = document.createElement('a');
      name.className = 'file-name folder';
      name.innerHTML = ICONS.folder + '<span></span>';
      name.children[1].textContent = folder.slice(currentPrefix.length);
      name.onclick = () => openFolder(folder);
      tr.append(cell(name), cell('Folder'), cell(''), cell(''), cell(''));
      return tr;
    }

    function fileRow(file) {
      const tr = document.createElement('tr');
      const name = document.createElement('a');
      name.className = 'file-name';
      name.href = storageFileUrl(file.key);
      name.target = '_blank';
      name.rel = 'noopener';
      name.innerHTML = ICONS.file + '<span></span>';
      name.children[1].textContent = file.key.slice(currentPrefix.length);

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      const info = document.createElement('button');
      info.className = 'icon-btn';
      info.title = 'Details';
      info.innerHTML = ICONS.info;
      info.onclick = () => showFileDetails(file);
      const download = document.createElement('a');
      download.className = 'icon-btn';
      download.title = 'Download';
      download.href = storageFileUrl(file.key) + '?download=1';
      download.innerHTML = ICONS.download;
      const del = document.createElement('button');
      del.className = 'icon-btn danger';
      del.title = 'Delete file';
      del.innerHTML = ICONS.close;
      del.onclick = () => deleteFile(file.key);
      actions.append(info, download, del);

      tr.append(
        cell(name),
        cell(file.contentType),
        cell(formatBytes(file.size)),
        cell(new Date(file.uploadedAt).toLocaleString()),
        cell(actions)
      );
      return tr;
    }

    function showFileDetails(file) {
      document.getElementById('fileDetailsTitle').textContent = file.key;
      const body = document.getElementById('fileDetailsBody');
      body.innerHTML = '';
      const rows = [
        ['Bucket', file.bucket],
        ['Type', file.contentType],
        ['Size', formatBytes(file.size) + ' (' + file.size.toLocaleString() + ' bytes)'],
        ['Uploaded', new Date(file.uploadedAt).toLocaleString()],
        ['SHA-256 checksum', file.etag],
      ];
      rows.forEach(([label, value]) => {
        const row = document.createElement('div');
        row.className = 'stat-row';
        const name = document.createElement('span');
        name.textContent = label;
        const val = document.createElement('span');
        val.textContent = value;
        row.append(name, val);
        body.appendChild(row);
      });
      const metaLabel = document.createElement('div');
      metaLabel.className = 'form-label';
      metaLabel.style.marginTop = '12px';
      metaLabel.textContent = 'Metadata';
      const pre = document.createElement('pre');
      pre.className = 'code-editor';
      pre.style.height = 'auto';
      pre.style.maxHeight = '200px';
      pre.textContent = JSON.stringify(file.metadata, null, 2);
      body.append(metaLabel, pre);
      document.getElementById('fileDetailsModal').style.display = 'flex';
    }

    // ---------- Uploads with progress, speed and time remaining ----------
    let activeUpload = null; // { xhr, cancelled } while an upload batch runs
    let uploadHideTimer = null;

    function formatDuration(seconds) {
      if (!isFinite(seconds) || seconds < 0) return '';
      seconds = Math.round(seconds);
      if (seconds < 60) return seconds + 's';
      const m = Math.floor(seconds / 60), s = seconds % 60;
      if (m < 60) return m + 'm ' + String(s).padStart(2, '0') + 's';
      return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
    }

    // fetch() cannot report upload progress, so uploads use XMLHttpRequest
    function putFile(url, file, onProgress) {
      return new Promise(resolve => {
        const xhr = new XMLHttpRequest();
        activeUpload.xhr = xhr;
        xhr.open('PUT', url);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        xhr.upload.onprogress = e => onProgress(e.loaded);
        xhr.upload.onload = () => onProgress(file.size, true);
        xhr.onload = () => {
          if (xhr.status < 400) return resolve({ ok: true });
          let error = xhr.statusText || ('HTTP ' + xhr.status);
          try { error = JSON.parse(xhr.responseText).error || error; } catch {}
          resolve({ ok: false, error });
        };
        xhr.onerror = () => resolve({ ok: false, error: 'Network error' });
        xhr.onabort = () => resolve({ ok: false, aborted: true });
        xhr.send(file);
      });
    }

    function cancelUpload() {
      if (!activeUpload) return;
      activeUpload.cancelled = true;
      if (activeUpload.xhr) activeUpload.xhr.abort();
    }

    function hideUploadPanel() {
      if (activeUpload) return;
      clearTimeout(uploadHideTimer);
      document.getElementById('uploadPanel').style.display = 'none';
    }

    function setBar(el, fraction, state) {
      el.style.width = (Math.max(0, Math.min(1, fraction)) * 100).toFixed(1) + '%';
      el.className = 'progress-fill' + (state ? ' ' + state : '');
    }

    async function uploadFiles(fileList) {
      const files = Array.from(fileList || []);
      if (!currentBucket || files.length === 0) return;
      if (activeUpload) {
        toast.info('An upload is already in progress');
        return;
      }

      const bucket = currentBucket;
      const prefix = currentPrefix;
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      activeUpload = { xhr: null, cancelled: false };
      clearTimeout(uploadHideTimer);

      const panel = document.getElementById('uploadPanel');
      const title = document.getElementById('uploadTitle');
      const stats = document.getElementById('uploadStats');
      const overall = document.getElementById('uploadOverallBar');
      const list = document.getElementById('uploadFileList');
      const uploadBtn = document.getElementById('storageUploadBtn');
      panel.style.display = 'block';
      document.getElementById('uploadCancelBtn').style.display = '';
      document.getElementById('uploadCloseBtn').style.display = 'none';
      uploadBtn.disabled = true;
      setBar(overall, 0);

      // One row per file: name, bar, status
      list.innerHTML = '';
      list.style.display = files.length > 1 ? 'block' : 'none';
      const rows = files.map(f => {
        const row = document.createElement('div');
        row.className = 'upload-file';
        row.innerHTML = '<span class="upload-file-name"></span><div class="progress"><div class="progress-fill"></div></div><span class="upload-file-status">Waiting</span>';
        row.children[0].textContent = f.name;
        row.children[0].title = f.name;
        list.appendChild(row);
        return { bar: row.querySelector('.progress-fill'), status: row.children[2] };
      });

      const startedAt = performance.now();
      let doneBytes = 0;        // bytes of files already finished
      let speed = 0;            // smoothed bytes per second
      let sample = { t: startedAt, bytes: 0 };
      let succeeded = 0;
      const failures = [];

      const render = (currentLoaded, fileIndex, saving) => {
        const sent = doneBytes + currentLoaded;
        const now = performance.now();
        const dt = (now - sample.t) / 1000;
        if (dt >= 0.25) {
          const instant = (sent - sample.bytes) / dt;
          speed = speed ? speed * 0.7 + instant * 0.3 : instant;
          sample = { t: now, bytes: sent };
        }
        const f = files[fileIndex];
        title.textContent = (saving ? 'Saving ' : 'Uploading ') +
          (files.length > 1 ? (fileIndex + 1) + ' of ' + files.length + ': ' : '') + f.name;
        const parts = [formatBytes(sent) + ' / ' + formatBytes(totalBytes)];
        if (speed > 0 && !saving) {
          parts.push(formatBytes(speed) + '/s');
          const eta = formatDuration((totalBytes - sent) / speed);
          if (eta) parts.push(eta + ' left');
        }
        stats.textContent = parts.join('  ·  ');
        setBar(overall, totalBytes ? sent / totalBytes : 1, saving ? 'saving' : '');

        const row = rows[fileIndex];
        const fraction = f.size ? currentLoaded / f.size : 1;
        setBar(row.bar, fraction, saving ? 'saving' : '');
        row.status.className = 'upload-file-status';
        row.status.textContent = saving ? 'Saving...' : Math.floor(fraction * 100) + '%  ·  ' + formatBytes(currentLoaded) + ' / ' + formatBytes(f.size);
      };

      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const row = rows[i];
        if (activeUpload.cancelled) {
          row.status.textContent = 'Cancelled';
          continue;
        }
        render(0, i, false);
        const result = await putFile(storageFileUrl(prefix + f.name, bucket), f, (loaded, sentAll) => render(loaded, i, !!sentAll));

        if (result.ok) {
          succeeded++;
          doneBytes += f.size;
          setBar(row.bar, 1, 'done');
          row.status.className = 'upload-file-status done';
          row.status.textContent = 'Done  ·  ' + formatBytes(f.size);
        } else {
          setBar(row.bar, 1, 'error');
          row.status.className = 'upload-file-status error';
          row.status.textContent = result.aborted ? 'Cancelled' : 'Failed: ' + result.error;
          row.status.title = row.status.textContent;
          if (!result.aborted) failures.push(f.name + ': ' + result.error);
        }
      }

      const seconds = (performance.now() - startedAt) / 1000;
      const cancelled = activeUpload.cancelled;
      activeUpload = null;
      uploadBtn.disabled = false;
      document.getElementById('uploadCancelBtn').style.display = 'none';
      document.getElementById('uploadCloseBtn').style.display = '';

      title.textContent = cancelled
        ? 'Upload cancelled (' + succeeded + ' of ' + files.length + ' uploaded)'
        : failures.length
          ? succeeded + ' of ' + files.length + ' uploaded, ' + failures.length + ' failed'
          : 'Uploaded ' + files.length + (files.length === 1 ? ' file' : ' files');
      stats.textContent = formatBytes(doneBytes) + ' in ' + (formatDuration(seconds) || '0s') +
        (seconds > 0 && doneBytes > 0 ? '  ·  avg ' + formatBytes(doneBytes / seconds) + '/s' : '');
      setBar(overall, 1, failures.length || cancelled ? 'error' : 'done');
      if (files.length === 1 && failures.length) {
        list.style.display = 'block';
      }

      // A clean run tidies itself away; failures stay until dismissed
      if (!failures.length && !cancelled) {
        uploadHideTimer = setTimeout(hideUploadPanel, 4000);
      }
      if (currentBucket === bucket) {
        await loadFiles(true);
      } else if (!cancelled) {
        // The progress panel is out of view, so report the result here
        if (failures.length) toast.error(failures.length + ' of ' + files.length + ' uploads to "' + bucket + '" failed');
        else toast.success('Uploaded ' + files.length + (files.length === 1 ? ' file' : ' files') + ' to "' + bucket + '"');
      }
    }

    async function deleteFile(key) {
      const name = key.split('/').pop() || key;
      const ok = await confirmDialog({
        title: 'Delete file?',
        message: '{detail} will be permanently deleted from "' + currentBucket + '".',
        detail: key,
        confirmText: 'Delete file',
        danger: true
      });
      if (!ok) return;
      const res = await fetch(storageFileUrl(key), { method: 'DELETE' });
      if (!res.ok) toast.error('Could not delete "' + name + '": ' + await storageError(res));
      else toast.success('Deleted "' + name + '"');
      await loadFiles(true);
    }

    async function deleteCurrentBucket() {
      if (!currentBucket) return;
      const bucket = currentBucket;

      // Tell the user how much is about to go
      let contents = 'all of its files';
      try {
        const res = await fetch('/api/storage/buckets/' + encodeURIComponent(bucket) + '/files?limit=1000');
        const data = await res.json();
        const n = data.files.length;
        contents = n === 0 ? 'it (it is empty)' : (data.nextCursor ? 'more than 1000 files' : n + (n === 1 ? ' file' : ' files')) + ' inside it';
      } catch {}

      const ok = await confirmDialog({
        title: 'Delete bucket?',
        message: 'Bucket {detail} and ' + contents + ' will be permanently deleted. This cannot be undone.',
        detail: bucket,
        confirmText: 'Delete bucket',
        danger: true
      });
      if (!ok) return;
      const res = await fetch('/api/storage/buckets/' + encodeURIComponent(bucket) + '?force=true', { method: 'DELETE' });
      if (!res.ok) {
        toast.error('Could not delete bucket "' + bucket + '": ' + await storageError(res));
        return;
      }
      toast.success('Bucket "' + bucket + '" deleted');
      await fetchBuckets();
      if (tablesMeta.length > 0) {
        selectTable(currentTable || tablesMeta[0].name);
      } else if (bucketsMeta.length > 0) {
        selectBucket(bucketsMeta[0].name);
      } else {
        showTableMode();
        document.getElementById('viewTitle').innerText = 'No tables';
      }
    }

    function openCreateBucketModal() {
      document.getElementById('newBucketName').value = '';
      document.getElementById('createBucketError').textContent = '';
      document.getElementById('createBucketModal').style.display = 'flex';
      setTimeout(() => document.getElementById('newBucketName').focus(), 50);
    }

    async function submitCreateBucket() {
      const name = document.getElementById('newBucketName').value.trim();
      const errorBox = document.getElementById('createBucketError');
      const res = await fetch('/api/storage/buckets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      if (!res.ok) {
        errorBox.textContent = await storageError(res);
        return;
      }
      closeModal('createBucketModal');
      toast.success('Bucket "' + name + '" created');
      await fetchBuckets();
      selectBucket(name);
    }

    document.getElementById('newBucketName').addEventListener('keydown', e => {
      if (e.key === 'Enter') submitCreateBucket();
    });

    // Drag & drop files onto the file browser to upload them
    const storageView = document.getElementById('view-storage');
    storageView.addEventListener('dragover', e => {
      e.preventDefault();
      storageView.classList.add('drag-over');
    });
    storageView.addEventListener('dragleave', () => storageView.classList.remove('drag-over'));
    storageView.addEventListener('drop', e => {
      e.preventDefault();
      storageView.classList.remove('drag-over');
      uploadFiles(e.dataTransfer.files);
    });

    // ---------- Search (full-text indexes) ----------
    let indexesMeta = [];
    let currentIndex = null;
    const SEARCH_PAGE = 20;
    const searchState = { page: 0, filters: [] };
    const HL_PRE = '\\u0001';
    const HL_POST = '\\u0002';

    async function fetchIndexes() {
      try {
        const res = await fetch('/api/search/indexes');
        indexesMeta = (await res.json()).indexes || [];
      } catch (err) {
        indexesMeta = [];
      }
      renderSidebarIndexes();
    }

    function renderSidebarIndexes() {
      const container = document.getElementById('sidebarIndexesList');
      container.innerHTML = '';
      if (!indexesMeta.some(ix => !ix.name.startsWith('antopus-g-'))) {
        container.innerHTML = '<div class="empty-hint">No search indexes yet</div>';
        return;
      }
      indexesMeta.forEach(ix => {
        // The word indexes of graph properties are part of semantic search, not shown here
        if (ix.name.startsWith('antopus-g-')) return;
        const item = document.createElement('div');
        item.className = 'nav-item' + (currentIndex === ix.name ? ' active' : '');
        item.innerHTML = ICONS.search + '<span></span><span class="row-count"></span>';
        item.children[1].textContent = ix.name;
        item.children[2].textContent = ix.docCount.toLocaleString();
        item.title = ix.source ? 'Follows ' + (ix.source.table ? 'table ' + ix.source.table : 'collection ' + ix.source.collection) : 'Standalone index';
        item.onclick = () => selectIndex(ix.name);
        container.appendChild(item);
      });
    }

    function showSearchMode() {
      document.querySelector('.segmented-tabs-bar').style.display = 'none';
      document.getElementById('recordsToolbar').style.display = 'none';
      document.getElementById('insertRowBtn').style.display = 'none';
      ['records', 'schema', 'sql', 'rls', 'metrics', 'storage'].forEach(v => {
        document.getElementById('view-' + v).style.display = 'none';
      });
      leavePanel();
      document.getElementById('view-search').style.display = 'block';
      document.querySelector('.content-body').classList.remove('fill');
    }

    function selectIndex(name) {
      currentIndex = name;
      currentBucket = null;
      searchState.page = 0;
      searchState.filters = [];
      document.getElementById('viewTitle').innerText = name;
      document.getElementById('searchQueryInput').value = '';
      document.getElementById('dslPanel').style.display = 'none';
      document.getElementById('dslToggle').classList.remove('btn-primary');
      showSearchMode();
      renderSidebarTables();
      renderSidebarBuckets();
      renderSidebarIndexes();
      runIndexSearch(0);
      setTimeout(() => document.getElementById('searchQueryInput').focus(), 50);
    }

    function indexMeta() {
      return indexesMeta.find(i => i.name === currentIndex) || { mappings: {} };
    }

    function textFieldsOf(meta) {
      return Object.entries(meta.mappings).filter(([, m]) => m.type === 'text').map(([f]) => f);
    }

    // Fields worth faceting: keyword/boolean fields and the .keyword copy of text fields
    function facetFieldsOf(meta) {
      const out = [];
      for (const [f, m] of Object.entries(meta.mappings)) {
        if (m.type === 'keyword' || m.type === 'boolean') out.push(f);
        else if (m.type === 'text' && m.keyword) out.push(f + '.keyword');
      }
      return out.slice(0, 6);
    }

    function buildSearchRequest(page) {
      const meta = indexMeta();
      const q = document.getElementById('searchQueryInput').value.trim();
      const base = q ? { simple_query_string: { query: q } } : { match_all: {} };
      const query = searchState.filters.length
        ? { bool: { must: [base], filter: searchState.filters.map(f => ({ term: { [f.field]: f.value } })) } }
        : base;
      const aggs = {};
      for (const f of facetFieldsOf(meta)) aggs[f] = { terms: { field: f, size: 8 } };
      return {
        query,
        from: page * SEARCH_PAGE,
        size: SEARCH_PAGE,
        highlight: { fields: textFieldsOf(meta), pre_tags: [HL_PRE], post_tags: [HL_POST], fragment_size: 180, number_of_fragments: 2 },
        aggs
      };
    }

    function toggleDsl() {
      const panel = document.getElementById('dslPanel');
      const open = panel.style.display === 'none';
      panel.style.display = open ? 'block' : 'none';
      document.getElementById('dslToggle').classList.toggle('btn-primary', open);
      if (open) {
        const req = buildSearchRequest(0);
        delete req.highlight;
        document.getElementById('dslInput').value = JSON.stringify(req, null, 2);
        document.getElementById('dslInput').focus();
        // The facet filters are now part of the query text; edit them there
        searchState.filters = [];
        renderFilterChips();
      }
    }

    async function runIndexSearch(page) {
      if (!currentIndex) return;
      const errorBox = document.getElementById('searchError');
      errorBox.classList.remove('show');
      let req;
      if (document.getElementById('dslPanel').style.display !== 'none') {
        try {
          req = JSON.parse(document.getElementById('dslInput').value || '{}');
        } catch (err) {
          errorBox.textContent = 'The query is not valid JSON: ' + err.message;
          errorBox.classList.add('show');
          return;
        }
        req.from = page * (req.size ?? SEARCH_PAGE);
        if (!req.highlight) req.highlight = { fields: textFieldsOf(indexMeta()), pre_tags: [HL_PRE], post_tags: [HL_POST], fragment_size: 180, number_of_fragments: 2 };
        else req.highlight = { ...req.highlight, pre_tags: [HL_PRE], post_tags: [HL_POST] };
      } else {
        req = buildSearchRequest(page);
      }
      searchState.page = page;
      const index = currentIndex;
      const res = await fetch('/api/search/indexes/' + encodeURIComponent(index) + '/_search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req)
      });
      const data = await res.json();
      if (currentIndex !== index) return;
      if (data.error) {
        errorBox.textContent = data.error;
        errorBox.classList.add('show');
        return;
      }
      renderSearchResults(data, req);
    }

    // Highlighted text: escape the source, then turn the private markers into <mark>
    function markHtml(text) {
      return escapeHtml(text).split(HL_PRE).join('<mark>').split(HL_POST).join('</mark>');
    }

    function sourceText(value) {
      if (value === null || value === undefined) return '';
      return Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
    }

    function getField(doc, path) {
      if (!doc) return undefined;
      if (path in doc) return doc[path];
      return path.split('.').reduce((v, p) => (v == null ? undefined : v[p]), doc);
    }

    function renderSearchResults(data, req) {
      const meta = indexMeta();
      const textFields = textFieldsOf(meta);
      const titleField = ['title', 'name', 'subject', 'headline'].find(f => textFields.includes(f)) || textFields[0];
      const total = data.hits.total.value;
      const from = req.from || 0;
      document.getElementById('searchMeta').textContent = total.toLocaleString() + (total === 1 ? ' hit' : ' hits') + '  ·  ' + data.took + ' ms';

      const hitsBox = document.getElementById('searchHits');
      hitsBox.innerHTML = '';
      if (data.hits.hits.length === 0) {
        hitsBox.innerHTML = '<div class="cell-empty">No documents match.</div>';
      }
      for (const hit of data.hits.hits) {
        const src = hit._source || {};
        const hl = hit.highlight || {};
        const el = document.createElement('div');
        el.className = 'hit';
        const titleHtml = titleField && hl[titleField] ? markHtml(hl[titleField][0])
          : escapeHtml(titleField && getField(src, titleField) != null ? sourceText(getField(src, titleField)) : hit._id);
        const snippets = Object.entries(hl).filter(([f]) => f !== titleField).flatMap(([, frags]) => frags);
        let snippetHtml = snippets.map(markHtml).join(' <span style="color: var(--text-subtle);">…</span> ');
        if (!snippetHtml) {
          const other = textFields.find(f => f !== titleField && getField(src, f) != null);
          const text = other ? sourceText(getField(src, other)) : '';
          snippetHtml = escapeHtml(text.length > 200 ? text.slice(0, 200) + '…' : text);
        }
        const fields = Object.entries(meta.mappings)
          .filter(([f, m]) => m.type !== 'text' && getField(src, f) != null)
          .slice(0, 5)
          .map(([f]) => '<span><b>' + escapeHtml(f) + ':</b> ' + escapeHtml(sourceText(getField(src, f))) + '</span>')
          .join('');
        el.innerHTML =
          '<div class="hit-head"><span class="hit-title">' + titleHtml + '</span>' +
          '<span class="hit-score">' + (hit._score !== null ? 'score ' + hit._score.toFixed(2) + '  ·  ' : '') + 'id ' + escapeHtml(hit._id) +
          '<span class="hit-json-toggle">JSON</span></span></div>' +
          (snippetHtml ? '<div class="hit-snippet">' + snippetHtml + '</div>' : '') +
          (fields ? '<div class="hit-fields">' + fields + '</div>' : '');
        el.querySelector('.hit-json-toggle').onclick = () => {
          const existing = el.querySelector('pre');
          if (existing) return existing.remove();
          const pre = document.createElement('pre');
          pre.className = 'code-editor';
          pre.textContent = JSON.stringify(src, null, 2);
          el.appendChild(pre);
        };
        hitsBox.appendChild(el);
      }

      const pager = document.getElementById('searchPager');
      pager.innerHTML = '';
      const size = req.size ?? SEARCH_PAGE;
      if (total > size) {
        const label = document.createElement('span');
        label.textContent = (from + 1).toLocaleString() + '–' + Math.min(from + size, total).toLocaleString() + ' of ' + total.toLocaleString();
        const buttons = document.createElement('div');
        buttons.className = 'pager';
        const prev = document.createElement('button');
        prev.className = 'icon-btn';
        prev.innerHTML = ICONS.chevronLeft;
        prev.title = 'Previous page';
        prev.disabled = from === 0;
        prev.onclick = () => runIndexSearch(searchState.page - 1);
        const next = document.createElement('button');
        next.className = 'icon-btn';
        next.innerHTML = ICONS.chevronRight;
        next.title = 'Next page';
        next.disabled = from + size >= total;
        next.onclick = () => runIndexSearch(searchState.page + 1);
        buttons.append(prev, next);
        pager.append(label, buttons);
      }

      renderFacets(data.aggregations || {});
      renderFilterChips();
    }

    function renderFacets(aggs) {
      const box = document.getElementById('searchFacets');
      box.innerHTML = '';
      // Skip facets where every value is unique (e.g. titles): they do not help narrow results
      const entries = Object.entries(aggs).filter(([field, a]) =>
        a && Array.isArray(a.buckets) && a.buckets.length &&
        (searchState.filters.some(f => f.field === field) || a.buckets.length < 5 || a.buckets.some(b => b.doc_count > 1)));
      box.style.display = entries.length ? '' : 'none';
      for (const [field, agg] of entries) {
        const group = document.createElement('div');
        group.className = 'facet';
        const title = document.createElement('div');
        title.className = 'facet-title';
        title.textContent = field.replace(/\\.keyword$/, '');
        group.appendChild(title);
        for (const bucket of agg.buckets) {
          const active = searchState.filters.some(f => f.field === field && f.value === bucket.key);
          const row = document.createElement('div');
          row.className = 'facet-row' + (active ? ' active' : '');
          row.innerHTML = '<span class="facet-label"></span><span class="facet-count"></span>';
          row.children[0].textContent = String(bucket.key);
          row.children[0].title = String(bucket.key);
          row.children[1].textContent = bucket.doc_count.toLocaleString();
          row.onclick = () => toggleFilter(field, bucket.key);
          group.appendChild(row);
        }
        box.appendChild(group);
      }
    }

    function toggleFilter(field, value) {
      const i = searchState.filters.findIndex(f => f.field === field && f.value === value);
      if (i >= 0) searchState.filters.splice(i, 1);
      else searchState.filters.push({ field, value });
      runIndexSearch(0);
    }

    function renderFilterChips() {
      const box = document.getElementById('activeFilters');
      box.innerHTML = '';
      for (const f of searchState.filters) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.innerHTML = '<span></span><button class="icon-btn" title="Remove filter">' + ICONS.close + '</button>';
        chip.children[0].textContent = f.field.replace(/\\.keyword$/, '') + ': ' + f.value;
        chip.querySelector('button').onclick = () => toggleFilter(f.field, f.value);
        box.appendChild(chip);
      }
    }

    function showIndexInfo() {
      const meta = indexMeta();
      document.getElementById('fileDetailsTitle').textContent = 'Search index "' + meta.name + '"';
      const body = document.getElementById('fileDetailsBody');
      body.innerHTML = '';
      const rows = [
        ['Documents', (meta.docCount || 0).toLocaleString()],
        ['Keeps in sync with', meta.source ? (meta.source.table ? 'Table ' + meta.source.table : 'Collection ' + meta.source.collection) : 'Nothing (documents are added from code)'],
      ];
      rows.forEach(([label, value]) => {
        const row = document.createElement('div');
        row.className = 'stat-row';
        row.innerHTML = '<span></span><span></span>';
        row.children[0].textContent = label;
        row.children[1].textContent = value;
        body.appendChild(row);
      });
      const label = document.createElement('div');
      label.className = 'form-label';
      label.style.marginTop = '12px';
      label.textContent = 'Field mappings';
      const pre = document.createElement('pre');
      pre.className = 'code-editor';
      pre.style.height = 'auto';
      pre.style.maxHeight = '300px';
      pre.textContent = JSON.stringify(meta.mappings, null, 2);
      body.append(label, pre);
      document.getElementById('fileDetailsModal').style.display = 'flex';
    }

    async function reindexCurrent() {
      if (!currentIndex) return;
      const res = await fetch('/api/search/indexes/' + encodeURIComponent(currentIndex) + '/_reindex', { method: 'POST' });
      const data = await res.json();
      if (data.error) return toast.error('Rebuild failed: ' + data.error);
      toast.success('Index "' + currentIndex + '" rebuilt');
      await fetchIndexes();
      runIndexSearch(searchState.page);
    }

    async function deleteCurrentIndex() {
      if (!currentIndex) return;
      const name = currentIndex;
      const ok = await confirmDialog({
        title: 'Delete search index?',
        message: 'Search index {detail} will be deleted. The data it was built from is not affected.',
        detail: name,
        confirmText: 'Delete index',
        danger: true
      });
      if (!ok) return;
      const res = await fetch('/api/search/indexes/' + encodeURIComponent(name), { method: 'DELETE' });
      const data = await res.json();
      if (data.error) return toast.error('Could not delete index: ' + data.error);
      toast.success('Search index "' + name + '" deleted');
      currentIndex = null;
      await fetchIndexes();
      if (tablesMeta.length > 0) selectTable(currentTable || tablesMeta[0].name);
      else if (indexesMeta.length > 0) selectIndex(indexesMeta[0].name);
      else showTableMode();
    }

    function openCreateIndexModal() {
      const select = document.getElementById('newIndexSource');
      select.innerHTML = '<option value="">Nothing (add documents from code)</option>';
      for (const t of tablesMeta) {
        const opt = document.createElement('option');
        if (t.name.startsWith('_doc_')) {
          opt.value = 'collection:' + t.name.slice(5);
          opt.textContent = 'Collection ' + t.name.slice(5);
        } else {
          opt.value = 'table:' + t.name;
          opt.textContent = 'Table ' + t.name;
        }
        select.appendChild(opt);
      }
      if (currentTable) select.value = currentTable.startsWith('_doc_') ? 'collection:' + currentTable.slice(5) : 'table:' + currentTable;
      document.getElementById('newIndexName').value = currentTable ? currentTable.replace(/^_doc_/, '').toLowerCase() : '';
      document.getElementById('createIndexError').textContent = '';
      document.getElementById('createIndexModal').style.display = 'flex';
      setTimeout(() => document.getElementById('newIndexName').focus(), 50);
    }

    async function submitCreateIndex() {
      const name = document.getElementById('newIndexName').value.trim();
      const sourceValue = document.getElementById('newIndexSource').value;
      const errorBox = document.getElementById('createIndexError');
      let source;
      if (sourceValue.startsWith('table:')) source = { table: sourceValue.slice(6) };
      else if (sourceValue.startsWith('collection:')) source = { collection: sourceValue.slice(11) };
      const res = await fetch('/api/search/indexes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, source, analyzer: document.getElementById('newIndexAnalyzer').value })
      });
      const data = await res.json();
      if (data.error) {
        errorBox.textContent = data.error;
        return;
      }
      closeModal('createIndexModal');
      indexesMeta = data.indexes;
      const created = indexesMeta.find(i => i.name === name);
      toast.success('Search index "' + name + '" created' + (created && created.docCount ? ' with ' + created.docCount.toLocaleString() + ' documents' : ''));
      selectIndex(name);
    }

    document.getElementById('dslInput').addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runIndexSearch(0);
    });
    document.getElementById('newIndexName').addEventListener('keydown', e => {
      if (e.key === 'Enter') submitCreateIndex();
    });

    // Keyboard shortcut Ctrl+Enter to run query
    document.getElementById('sqlInput').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        runSql();
      }
    });

${studioExtraScript()}

    initStudio();
  </script>
</body>
</html>`;
  }
}
