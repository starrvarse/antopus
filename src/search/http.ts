// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AnalyzerSpec, CustomAnalyzer, FilterName } from './analyzer.js';
import type { CreateSearchIndexOptions, FieldMapping, SearchEngine, SearchIndex, SearchRequest } from './engine.js';

export interface SearchHandlerOptions {
  /** URL path the handler is mounted at, e.g. "/es" (default: root) */
  basePath?: string;
  /** Allow creating and deleting indexes over HTTP (default false) */
  allowIndexManagement?: boolean;
  /** Largest request body in bytes (default 50MB, for _bulk) */
  maxBodyBytes?: number;
}

export type SearchHandler = (req: IncomingMessage, res: ServerResponse, next?: (err?: unknown) => void) => Promise<void>;

/** An error in Elasticsearch's response format */
class EsError extends Error {
  constructor(public status: number, public type: string, message: string) {
    super(message);
  }
}

const SHARDS = { total: 1, successful: 1, skipped: 0, failed: 0 };
const NUMERIC = new Set(['long', 'integer', 'short', 'byte', 'double', 'float', 'half_float', 'scaled_float', 'unsigned_long']);
const FILTERS: Record<string, FilterName> = {
  lowercase: 'lowercase', asciifolding: 'asciifolding', stop: 'stop', porter_stem: 'porter_stem',
  stemmer: 'porter_stem', possessive_english: 'possessive', english_possessive_stemmer: 'possessive',
};

/**
 * Elasticsearch-compatible REST endpoints for Antopus search indexes, usable with node:http,
 * Express or Connect. Simple Elasticsearch clients and tools can talk to it.
 *
 *   GET    /                                   cluster info
 *   GET    /_cat/indices                       list indexes
 *   PUT    /:index {mappings, settings}        create index         (allowIndexManagement)
 *   DELETE /:index                             delete index         (allowIndexManagement)
 *   HEAD   /:index, GET /:index[/_mapping]
 *   PUT|POST /:index/_doc/:id, POST /:index/_doc, PUT /:index/_create/:id
 *   GET|HEAD|DELETE /:index/_doc/:id
 *   POST   /:index/_update/:id {doc, doc_as_upsert, upsert}
 *   POST   /_bulk, /:index/_bulk               NDJSON: index, create, update, delete
 *   GET|POST /:index/_search                   query DSL body, or ?q=
 *   GET|POST /:index/_count
 *   POST   /:index/_delete_by_query
 *   POST   /:index/_refresh                    (always up to date; accepted for compatibility)
 *
 * Scripts are never run from HTTP requests: script_score needs a JavaScript function.
 */
export function createSearchHandler(search: SearchEngine, options: SearchHandlerOptions = {}): SearchHandler {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const maxBody = options.maxBodyBytes ?? 50 * 1024 * 1024;

  const requireManagement = () => {
    if (!options.allowIndexManagement) throw new EsError(403, 'security_exception', 'Index management is not enabled for this endpoint');
  };
  const requireIndex = async (name: string): Promise<SearchIndex> => {
    const index = await search.getIndex(name);
    if (!index) throw new EsError(404, 'index_not_found_exception', `no such index [${name}]`);
    return index;
  };

  return async (req, res, next) => {
    const rawUrl = req.url ?? '/';
    const queryAt = rawUrl.indexOf('?');
    let path = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
    const query = new URLSearchParams(queryAt === -1 ? '' : rawUrl.slice(queryAt + 1));
    if (basePath) {
      if (path !== basePath && !path.startsWith(basePath + '/')) return next ? next() : send(res, 404, esError(new EsError(404, 'not_found', 'Not found')));
      path = path.slice(basePath.length) || '/';
    }
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      // Cluster-level
      if (parts.length === 0) {
        if (method === 'HEAD') return send(res, 200);
        return send(res, 200, { name: 'antopus', cluster_name: 'antopus', version: { number: '8.0.0-antopus', distribution: 'antopus' }, tagline: 'You Know, for Search' });
      }
      if (parts[0] === '_cat' && parts[1] === 'indices') {
        const list = await search.listIndexes();
        return send(res, 200, list.map(i => ({ health: 'green', status: 'open', index: i.name, 'docs.count': String(i.docCount) })));
      }
      if (parts[0] === '_bulk' && parts.length === 1) return send(res, 200, await bulk(search, await readBody(req, maxBody), null));

      const [name, action, id] = parts;
      if (name.startsWith('_')) throw new EsError(400, 'illegal_argument_exception', `Unsupported endpoint [${path}]`);

      if (!action) {
        switch (method) {
          case 'HEAD':
            return send(res, (await search.getIndex(name)) ? 200 : 404);
          case 'GET': {
            const index = await requireIndex(name);
            return send(res, 200, { [name]: { aliases: {}, mappings: toEsMappings(index.mappings), settings: { index: { number_of_shards: '1', number_of_replicas: '0' } } } });
          }
          case 'PUT': {
            requireManagement();
            const body = parseJson(await readBody(req, maxBody)) ?? {};
            if (await search.getIndex(name)) throw new EsError(400, 'resource_already_exists_exception', `index [${name}] already exists`);
            await search.createIndex(name, fromEsIndexBody(body));
            return send(res, 200, { acknowledged: true, shards_acknowledged: true, index: name });
          }
          case 'DELETE':
            requireManagement();
            if (!(await search.dropIndex(name))) throw new EsError(404, 'index_not_found_exception', `no such index [${name}]`);
            return send(res, 200, { acknowledged: true });
        }
        throw new EsError(405, 'method_not_allowed', `Incorrect HTTP method [${method}]`);
      }

      const index = await requireIndex(name);
      switch (action) {
        case '_mapping':
          return send(res, 200, { [name]: { mappings: toEsMappings(index.mappings) } });
        case '_refresh':
        case '_flush':
          return send(res, 200, { _shards: SHARDS });
        case '_search': {
          const body = parseJson(await readBody(req, maxBody)) ?? {};
          const request: SearchRequest = { ...body };
          if (query.has('q')) request.query = { simple_query_string: { query: query.get('q') } };
          if (query.has('size')) request.size = Number(query.get('size'));
          if (query.has('from')) request.from = Number(query.get('from'));
          const result = await index.search(request);
          return send(res, 200, { took: result.took, timed_out: false, _shards: SHARDS, hits: result.hits, ...(result.aggregations ? { aggregations: result.aggregations } : {}) });
        }
        case '_count': {
          const body = parseJson(await readBody(req, maxBody)) ?? {};
          const q = query.has('q') ? { simple_query_string: { query: query.get('q') } } : body.query;
          return send(res, 200, { count: await index.count(q), _shards: SHARDS });
        }
        case '_delete_by_query': {
          const body = parseJson(await readBody(req, maxBody)) ?? {};
          if (!body.query) throw new EsError(400, 'action_request_validation_exception', 'query is missing');
          const started = Date.now();
          const ids = await allMatchingIds(index, body.query);
          await search.transact(async () => {
            for (const docId of ids) await index.delete(docId);
          });
          return send(res, 200, { took: Date.now() - started, timed_out: false, total: ids.length, deleted: ids.length, failures: [] });
        }
        case '_bulk':
          return send(res, 200, await bulk(search, await readBody(req, maxBody), name));
        case '_doc':
        case '_create':
        case '_source': {
          if (action === '_doc' && !id && method === 'POST') {
            const doc = requireDoc(parseJson(await readBody(req, maxBody)));
            const newId = await index.add(doc);
            return send(res, 201, writeResult(name, newId, 'created'));
          }
          if (!id) throw new EsError(400, 'illegal_argument_exception', 'A document id is required');
          if (method === 'GET' || method === 'HEAD') {
            const doc = await index.get(id);
            if (method === 'HEAD') return send(res, doc ? 200 : 404);
            if (action === '_source') return doc ? send(res, 200, doc) : send(res, 404, esError(new EsError(404, 'resource_not_found_exception', `Document not found [${name}]/[${id}]`)));
            return send(res, doc ? 200 : 404, { _index: name, _id: id, found: !!doc, ...(doc ? { _version: 1, _seq_no: 0, _primary_term: 1, _source: doc } : {}) });
          }
          if (method === 'DELETE') {
            const deleted = await index.delete(id);
            return send(res, deleted ? 200 : 404, writeResult(name, id, deleted ? 'deleted' : 'not_found'));
          }
          if (method === 'PUT' || method === 'POST') {
            const doc = requireDoc(parseJson(await readBody(req, maxBody)));
            const existed = (await index.get(id)) !== null;
            if (existed && (action === '_create' || query.get('op_type') === 'create')) {
              throw new EsError(409, 'version_conflict_engine_exception', `[${id}]: version conflict, document already exists`);
            }
            await index.put(id, doc);
            return send(res, existed ? 200 : 201, writeResult(name, id, existed ? 'updated' : 'created'));
          }
          throw new EsError(405, 'method_not_allowed', `Incorrect HTTP method [${method}]`);
        }
        case '_update': {
          if (!id) throw new EsError(400, 'illegal_argument_exception', 'A document id is required');
          const body = parseJson(await readBody(req, maxBody)) ?? {};
          const result = await search.transact(() => updateDoc(index, id, body));
          return send(res, result === 'created' ? 201 : 200, writeResult(name, id, result));
        }
      }
      throw new EsError(400, 'illegal_argument_exception', `Unsupported endpoint [${path}]`);
    } catch (err) {
      const e = toEsError(err);
      return send(res, e.status, esError(e));
    }
  };
}

// ---------- Documents ----------

function requireDoc(doc: unknown): Record<string, any> {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new EsError(400, 'mapper_parsing_exception', 'The document must be a JSON object');
  return doc as Record<string, any>;
}

function writeResult(index: string, id: string, result: string) {
  return { _index: index, _id: id, _version: 1, result, _shards: { total: 1, successful: result === 'not_found' || result === 'noop' ? 0 : 1, failed: 0 }, _seq_no: 0, _primary_term: 1 };
}

function deepMerge(target: any, patch: any): any {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !target || typeof target !== 'object' || Array.isArray(target)) return patch;
  const out = { ...target };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(target[k], v);
  return out;
}

async function updateDoc(index: SearchIndex, id: string, body: Record<string, any>): Promise<'updated' | 'created' | 'noop'> {
  if (body.script) throw new EsError(400, 'illegal_argument_exception', 'Scripted updates are not supported; send a partial "doc"');
  const existing = await index.get(id);
  if (!existing) {
    const fresh = body.doc_as_upsert ? body.doc : body.upsert;
    if (!fresh) throw new EsError(404, 'document_missing_exception', `[${id}]: document missing`);
    await index.put(id, requireDoc(fresh));
    return 'created';
  }
  const merged = deepMerge(existing, requireDoc(body.doc));
  if (JSON.stringify(merged) === JSON.stringify(existing)) return 'noop';
  await index.put(id, merged);
  return 'updated';
}

async function allMatchingIds(index: SearchIndex, query: unknown): Promise<string[]> {
  const total = await index.count(query as any);
  const res = await index.search({ query: query as any, size: total, _source: false, sort: ['_id'] });
  return res.hits.hits.map(h => h._id);
}

/**
 * NDJSON bulk: each item succeeds or fails on its own; all successful items are committed
 * together in one transaction
 */
async function bulk(search: SearchEngine, body: string, defaultIndex: string | null) {
  const started = Date.now();
  const lines = body.split('\n').filter(l => l.trim() !== '');
  const items: Record<string, any>[] = [];
  let errors = false;
  await search.transact(async () => {
    for (let i = 0; i < lines.length; i++) {
      const action = parseJson(lines[i]);
      const op = action && typeof action === 'object' ? Object.keys(action)[0] : undefined;
      if (!op || !['index', 'create', 'update', 'delete'].includes(op)) {
        throw new EsError(400, 'illegal_argument_exception', `Malformed action/metadata line [${i + 1}]`);
      }
      const meta = action[op] ?? {};
      const source = op === 'delete' ? undefined : parseJson(lines[++i]);
      const indexName: string = meta._index ?? defaultIndex;
      const id = meta._id === undefined ? undefined : String(meta._id);
      try {
        if (!indexName) throw new EsError(400, 'action_request_validation_exception', 'index is missing');
        const index = await search.getIndex(indexName);
        if (!index) throw new EsError(404, 'index_not_found_exception', `no such index [${indexName}]`);
        let result: string;
        let status = 200;
        if (op === 'delete') {
          if (!id) throw new EsError(400, 'action_request_validation_exception', 'id is missing');
          result = (await index.delete(id)) ? 'deleted' : 'not_found';
          if (result === 'not_found') status = 404;
          items.push({ [op]: { ...writeResult(indexName, id, result), status } });
          continue;
        }
        if (op === 'update') {
          if (!id) throw new EsError(400, 'action_request_validation_exception', 'id is missing');
          result = await updateDoc(index, id, source ?? {});
          status = result === 'created' ? 201 : 200;
          items.push({ [op]: { ...writeResult(indexName, id, result), status } });
          continue;
        }
        const doc = requireDoc(source);
        const existed = id !== undefined && (await index.get(id)) !== null;
        if (op === 'create' && existed) throw new EsError(409, 'version_conflict_engine_exception', `[${id}]: version conflict, document already exists`);
        const finalId = id === undefined ? await index.add(doc) : (await index.put(id, doc), id);
        result = existed ? 'updated' : 'created';
        items.push({ [op]: { ...writeResult(indexName, finalId, result), status: existed ? 200 : 201 } });
      } catch (err) {
        errors = true;
        const e = toEsError(err);
        items.push({ [op]: { _index: indexName, _id: id ?? null, status: e.status, error: { type: e.type, reason: e.message } } });
      }
    }
  });
  return { took: Date.now() - started, errors, items };
}

// ---------- Mappings ----------

function fromEsIndexBody(body: Record<string, any>): CreateSearchIndexOptions {
  const analyzers: Record<string, AnalyzerSpec> = {};
  for (const [name, def] of Object.entries<any>(body.settings?.analysis?.analyzer ?? body.settings?.index?.analysis?.analyzer ?? {})) {
    if (def.type && def.type !== 'custom') {
      analyzers[name] = def.type;
      continue;
    }
    const filter = (def.filter ?? []).map((f: string) => {
      const mapped = FILTERS[f];
      if (!mapped) throw new EsError(400, 'illegal_argument_exception', `Unsupported token filter [${f}]`);
      return mapped;
    });
    const custom: CustomAnalyzer = { tokenizer: def.tokenizer ?? 'standard', filter };
    analyzers[name] = custom;
  }
  const analyzer = (name: string | undefined): AnalyzerSpec | undefined => (name === undefined ? undefined : analyzers[name] ?? (name as AnalyzerSpec));

  const mappings: Record<string, FieldMapping> = {};
  const walk = (props: Record<string, any>, prefix: string) => {
    for (const [field, def] of Object.entries<any>(props)) {
      const path = prefix ? `${prefix}.${field}` : field;
      if (def.properties) {
        walk(def.properties, path);
        continue;
      }
      const type: string = def.type ?? 'object';
      if (type === 'text' || type === 'match_only_text') {
        const m: FieldMapping = { type: 'text' };
        if (def.analyzer) m.analyzer = analyzer(def.analyzer);
        if (def.search_analyzer) m.searchAnalyzer = analyzer(def.search_analyzer);
        if (Object.values<any>(def.fields ?? {}).some(f => f.type === 'keyword')) m.keyword = true;
        mappings[path] = m;
      } else if (type === 'keyword' || type === 'constant_keyword' || type === 'wildcard') mappings[path] = { type: 'keyword' };
      else if (NUMERIC.has(type)) mappings[path] = { type: 'number' };
      else if (type === 'date' || type === 'date_nanos') mappings[path] = { type: 'date' };
      else if (type === 'boolean') mappings[path] = { type: 'boolean' };
      else if (type === 'geo_point') mappings[path] = { type: 'geo_point' };
      else if (type === 'dense_vector') mappings[path] = { type: 'vector', dims: def.dims, similarity: def.similarity === 'max_inner_product' ? 'dot_product' : def.similarity ?? 'cosine' };
      else if (type !== 'object' && type !== 'nested') throw new EsError(400, 'mapper_parsing_exception', `No handler for type [${type}] declared on field [${path}]`);
    }
  };
  walk(body.mappings?.properties ?? {}, '');
  const dynamic = body.mappings?.dynamic;
  return {
    mappings,
    dynamic: !(dynamic === false || dynamic === 'false' || dynamic === 'strict'),
    analyzer: analyzer(body.settings?.analysis?.analyzer?.default ? 'default' : undefined),
  };
}

function toEsMappings(mappings: Record<string, FieldMapping>): { properties: Record<string, any> } {
  const properties: Record<string, any> = {};
  for (const [path, m] of Object.entries(mappings)) {
    let def: Record<string, any>;
    switch (m.type) {
      case 'text':
        def = { type: 'text' };
        if (typeof m.analyzer === 'string') def.analyzer = m.analyzer;
        if (m.keyword) def.fields = { keyword: { type: 'keyword', ignore_above: 256 } };
        break;
      case 'number': def = { type: 'double' }; break;
      case 'vector': def = { type: 'dense_vector', dims: m.dims, index: true, similarity: m.similarity }; break;
      default: def = { type: m.type };
    }
    const parts = path.split('.');
    let target = properties;
    for (const part of parts.slice(0, -1)) {
      target[part] ??= { properties: {} };
      target[part].properties ??= {};
      target = target[part].properties;
    }
    target[parts[parts.length - 1]] = def;
  }
  return { properties };
}

// ---------- HTTP helpers ----------

function toEsError(err: unknown): EsError {
  if (err instanceof EsError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/does not exist/.test(message)) return new EsError(404, 'index_not_found_exception', message);
  if (/already exists/.test(message)) return new EsError(400, 'resource_already_exists_exception', message);
  if (/must be a JSON object|dimensions|vector|latitude|geo/i.test(message)) return new EsError(400, 'document_parsing_exception', message);
  return new EsError(400, 'illegal_argument_exception', message);
}

function esError(e: EsError) {
  return { error: { root_cause: [{ type: e.type, reason: e.message }], type: e.type, reason: e.message }, status: e.status };
}

function parseJson(text: string): any {
  if (!text || !text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new EsError(400, 'parsing_exception', `Invalid JSON: ${(err as Error).message}`);
  }
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new EsError(413, 'content_too_long_exception', `Request body is larger than ${max} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status, { 'Content-Length': '0' });
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}
