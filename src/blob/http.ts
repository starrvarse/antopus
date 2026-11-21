// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { BlobStorage, Bucket, StorageError, StorageErrorCode, UploadOptions } from './storage.js';

export interface StorageHandlerOptions {
  /** URL path the handler is mounted at, e.g. "/storage" (default: root) */
  basePath?: string;
  /** Derive the security context for storage policies from the request */
  context?: (req: IncomingMessage) => unknown | Promise<unknown>;
  /** Allow creating and deleting buckets over HTTP (default false) */
  allowBucketManagement?: boolean;
  /** Reject uploads larger than this many bytes */
  maxUploadBytes?: number;
}

export type StorageHandler = (req: IncomingMessage, res: ServerResponse, next?: (err?: unknown) => void) => Promise<void>;

const STATUS: Record<StorageErrorCode, number> = {
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  NOT_EMPTY: 409,
  INVALID: 400,
  FORBIDDEN: 403,
  CHECKSUM_MISMATCH: 400,
  CORRUPT: 500,
  TOO_LARGE: 413,
};

const MAX_JSON_BODY = 1024 * 1024;

type Route =
  | { kind: 'buckets' }
  | { kind: 'bucket'; bucket: string }
  | { kind: 'files'; bucket: string }
  | { kind: 'file'; bucket: string; key: string };

/**
 * HTTP endpoints for blob storage, usable with node:http, Express or Connect.
 *
 *   GET    /buckets                          list buckets
 *   POST   /buckets {"name"}                 create bucket        (allowBucketManagement)
 *   DELETE /buckets/:bucket[?force=true]     delete bucket        (allowBucketManagement)
 *   GET    /buckets/:bucket/files?prefix&delimiter&cursor&limit
 *   PUT    /buckets/:bucket/files/<key>      upload (streamed; Content-Type, X-Content-SHA256, X-Metadata)
 *   GET    /buckets/:bucket/files/<key>      download (Range, If-None-Match, ?download=1)
 *   HEAD   /buckets/:bucket/files/<key>
 *   PATCH  /buckets/:bucket/files/<key> {"contentType", "metadata"}
 *   DELETE /buckets/:bucket/files/<key>
 *
 * Custom metadata travels as a JSON object in the X-Metadata header.
 */
export function createStorageHandler(storage: BlobStorage, options: StorageHandlerOptions = {}): StorageHandler {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');

  return async (req, res, next) => {
    const rawUrl = req.url ?? '/';
    const queryAt = rawUrl.indexOf('?');
    let path = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
    const query = new URLSearchParams(queryAt === -1 ? '' : rawUrl.slice(queryAt + 1));

    if (basePath) {
      if (path !== basePath && !path.startsWith(basePath + '/')) return notFound(res, next);
      path = path.slice(basePath.length) || '/';
    }

    try {
      const route = parseRoute(path);
      if (!route) return notFound(res, next);

      const scoped = options.context ? storage.as(await options.context(req)) : storage;
      const method = req.method ?? 'GET';

      switch (route.kind) {
        case 'buckets':
          if (method === 'GET') {
            return sendJson(res, 200, { buckets: await scoped.listBuckets() });
          }
          if (method === 'POST') {
            requireBucketManagement(options);
            const body = await readJson(req);
            return sendJson(res, 201, await scoped.createBucket(body.name));
          }
          return methodNotAllowed(res, 'GET, POST');

        case 'bucket':
          if (method === 'DELETE') {
            requireBucketManagement(options);
            const force = query.get('force') === 'true' || query.get('force') === '1';
            if (!(await scoped.deleteBucket(route.bucket, { force }))) {
              throw new StorageError('NOT_FOUND', `Bucket "${route.bucket}" does not exist`);
            }
            res.writeHead(204).end();
            return;
          }
          return methodNotAllowed(res, 'DELETE');

        case 'files': {
          if (method !== 'GET') return methodNotAllowed(res, 'GET');
          const limit = query.get('limit');
          const result = await scoped.bucket(route.bucket).list({
            prefix: query.get('prefix') ?? undefined,
            delimiter: query.get('delimiter') ?? undefined,
            cursor: query.get('cursor') ?? undefined,
            limit: limit === null ? undefined : Number(limit),
          });
          return sendJson(res, 200, result);
        }

        case 'file': {
          const bucket = scoped.bucket(route.bucket);
          if (method === 'GET' || method === 'HEAD') {
            return await serveFile(req, res, bucket, route.key, method === 'HEAD', query.has('download'));
          }
          if (method === 'PUT') {
            const info = await bucket.upload(route.key, limitBody(req, options.maxUploadBytes), uploadOptions(req));
            return sendJson(res, 200, info);
          }
          if (method === 'PATCH') {
            const body = await readJson(req);
            const info = await bucket.update(route.key, { contentType: body.contentType, metadata: body.metadata });
            if (!info) throw new StorageError('NOT_FOUND', `File "${route.key}" not found`);
            return sendJson(res, 200, info);
          }
          if (method === 'DELETE') {
            if (!(await bucket.delete(route.key))) {
              throw new StorageError('NOT_FOUND', `File "${route.key}" not found`);
            }
            res.writeHead(204).end();
            return;
          }
          return methodNotAllowed(res, 'GET, HEAD, PUT, PATCH, DELETE');
        }
      }
    } catch (err) {
      sendError(res, err);
    }
  };
}

function parseRoute(path: string): Route | null {
  const match = /^\/buckets(?:\/([^/]+)(?:\/files(?:\/(.*))?)?)?\/?$/s.exec(path);
  if (!match) return null;
  const [, rawBucket, rawKey] = match;
  if (rawBucket === undefined) return { kind: 'buckets' };

  const bucket = decode(rawBucket);
  const filesSegment = path.slice(`/buckets/${rawBucket}`.length);
  if (filesSegment === '' || filesSegment === '/') return { kind: 'bucket', bucket };
  if (rawKey === undefined || rawKey === '') return { kind: 'files', bucket };
  return { kind: 'file', bucket, key: decode(rawKey) };
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new StorageError('INVALID', 'Malformed URL encoding');
  }
}

async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  bucket: Bucket,
  key: string,
  headOnly: boolean,
  attachment: boolean
): Promise<void> {
  const reader = await bucket.open(key);
  if (!reader) throw new StorageError('NOT_FOUND', `File "${key}" not found`);

  try {
    const etag = `"${reader.etag}"`;
    const headers: Record<string, string | number> = {
      'Content-Type': reader.contentType,
      ETag: etag,
      'Last-Modified': reader.uploadedAt.toUTCString(),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'X-Metadata': asciiJson(reader.metadata),
      'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(reader.key.split('/').pop() || reader.key)}`,
      // Uploaded HTML/SVG must never run scripts on the serving origin
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
    };

    if (matchesEtag(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { ETag: etag, 'Last-Modified': headers['Last-Modified'] }).end();
      return;
    }

    let start = 0;
    let end = reader.size - 1;
    let status = 200;
    const rangeHeader = req.headers.range;
    const ifRange = req.headers['if-range'];
    if (rangeHeader && (!ifRange || ifRange === etag)) {
      const range = parseRange(rangeHeader, reader.size);
      if (range === 'unsatisfiable') {
        res.writeHead(416, { 'Content-Range': `bytes */${reader.size}` }).end();
        return;
      }
      if (range) {
        ({ start, end } = range);
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${reader.size}`;
      }
    }
    headers['Content-Length'] = end - start + 1;

    res.writeHead(status, headers);
    if (headOnly) {
      res.end();
      return;
    }
    await pipeline(reader.stream({ start, end }), res);
  } finally {
    reader.close();
  }
}

/** Parse a single "bytes=" range; null means ignore the header and send the whole file */
export function parseRange(header: string, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;

  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null;
  }
  if (start >= size) return 'unsatisfiable';
  return { start, end };
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag);
}

function uploadOptions(req: IncomingMessage): UploadOptions {
  const options: UploadOptions = {};
  const contentType = req.headers['content-type'];
  if (contentType) options.contentType = contentType;

  const metadata = req.headers['x-metadata'];
  if (typeof metadata === 'string' && metadata.length > 0) {
    try {
      options.metadata = JSON.parse(metadata);
    } catch {
      throw new StorageError('INVALID', 'X-Metadata must be a JSON object');
    }
  }

  const sha256 = req.headers['x-content-sha256'];
  if (typeof sha256 === 'string' && sha256.length > 0) {
    const hex = sha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hex)) throw new StorageError('INVALID', 'X-Content-SHA256 must be a hex SHA-256 digest');
    options.sha256 = hex;
  }
  return options;
}

async function* limitBody(req: IncomingMessage, max?: number): AsyncGenerator<Uint8Array> {
  if (max !== undefined && Number(req.headers['content-length'] ?? 0) > max) {
    throw new StorageError('TOO_LARGE', `Upload exceeds ${max} bytes`);
  }
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.byteLength;
    if (max !== undefined && total > max) {
      throw new StorageError('TOO_LARGE', `Upload exceeds ${max} bytes`);
    }
    yield chunk;
  }
}

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > MAX_JSON_BODY) throw new StorageError('TOO_LARGE', 'Request body too large');
    parts.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    if (body && typeof body === 'object') return body;
  } catch {
    // fall through
  }
  throw new StorageError('INVALID', 'Request body must be a JSON object');
}

function requireBucketManagement(options: StorageHandlerOptions): void {
  if (!options.allowBucketManagement) {
    throw new StorageError('FORBIDDEN', 'Bucket management is disabled for this endpoint');
  }
}

/** JSON that is safe to put in an HTTP header (non-ASCII escaped) */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

function sendError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.destroy(err instanceof Error ? err : undefined);
    return;
  }
  if (err instanceof StorageError) {
    sendJson(res, STATUS[err.code], { error: err.message, code: err.code });
  } else {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

function notFound(res: ServerResponse, next?: (err?: unknown) => void): void {
  if (next) return next();
  sendJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendJson(res, 405, { error: 'Method not allowed' });
}

