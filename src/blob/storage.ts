// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { Catalog, TableSchema } from '../engine/catalog.js';
import { ColumnDef } from '../parser/sql.js';
import { RecordCodec, Value } from '../storage/record.js';
import { MAX_KEY_BYTES } from '../btree/btree.js';
import { RLSEngine, SecurityAction, PolicyPredicate } from '../rls/rls.js';

export type StorageErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'NOT_EMPTY'
  | 'INVALID'
  | 'FORBIDDEN'
  | 'CHECKSUM_MISMATCH'
  | 'CORRUPT'
  | 'TOO_LARGE';

export class StorageError extends Error {
  constructor(public readonly code: StorageErrorCode, message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

export interface BucketInfo {
  name: string;
  createdAt: Date;
}

export interface BlobInfo {
  bucket: string;
  key: string;
  contentType: string;
  size: number;
  /** Hex SHA-256 of the content */
  etag: string;
  metadata: Record<string, string>;
  uploadedAt: Date;
}

export interface BlobFile extends BlobInfo {
  data: Uint8Array;
}

export interface BlobStream extends BlobInfo {
  stream: Readable;
  /** First byte included in the stream */
  start: number;
  /** Last byte included in the stream (start - 1 when empty) */
  end: number;
}

/**
 * An open file. The content stays readable (even if the file is replaced or
 * deleted meanwhile) until close() is called and every stream it created ends.
 */
export interface BlobReader extends BlobInfo {
  stream(range?: ByteRange): Readable;
  close(): void;
}

export type BlobData = Uint8Array | ArrayBuffer | string | Blob | AsyncIterable<Uint8Array | string>;

export interface UploadOptions {
  contentType?: string;
  metadata?: Record<string, string>;
  /** Expected hex SHA-256; the upload is rejected if the content does not match */
  sha256?: string;
}

export interface UpdateOptions {
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface ListOptions {
  /** Only keys starting with this */
  prefix?: string;
  /** Group keys by this separator (usually "/") into folders */
  delimiter?: string;
  /** Maximum files + folders returned (default 1000) */
  limit?: number;
  /** nextCursor from a previous page */
  cursor?: string;
}

export interface ListResult {
  files: BlobInfo[];
  /** Folder prefixes (each ends with the delimiter) */
  folders: string[];
  /** Pass as `cursor` to get the next page; null when there are no more results */
  nextCursor: string | null;
}

/** Inclusive byte range */
export interface ByteRange {
  start?: number;
  end?: number;
}

export interface StoragePolicy<C = any> {
  name?: string;
  for: SecurityAction[];
  using: PolicyPredicate<C, BlobInfo>;
}

/** RLS table name that storage policies are registered under */
export const STORAGE_POLICY_TABLE = 'storage.objects';
export const CHUNK_SIZE = 256 * 1024;

const BUCKETS_TABLE = '_storage_buckets';
const OBJECTS_TABLE = '_storage_objects';
const CHUNKS_TABLE = '_storage_chunks';
/** Whole-file data table used by the first storage version; migrated to chunks on open */
const LEGACY_DATA_TABLE = '_storage_data';

export const STORAGE_TABLE_PREFIX = '_storage_';

const BUCKET_NAME = /^[A-Za-z0-9._-]{1,63}$/;
const CONTENT_TYPE = /^[\x20-\x7e]{1,255}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_LIST_LIMIT = 1000;
const MAX_METADATA_BYTES = 8 * 1024;

const encoder = new TextEncoder();

const BUCKET_COLUMNS: ColumnDef[] = [
  { name: 'name', type: 'TEXT', isPrimaryKey: true },
  { name: 'created_at', type: 'INTEGER', isNotNull: true },
];

const OBJECT_COLUMNS: ColumnDef[] = [
  { name: 'id', type: 'TEXT', isPrimaryKey: true },
  { name: 'bucket', type: 'TEXT', isNotNull: true },
  { name: 'key', type: 'TEXT', isNotNull: true },
  { name: 'content_type', type: 'TEXT', isNotNull: true },
  { name: 'size', type: 'INTEGER', isNotNull: true },
  { name: 'uploaded_at', type: 'INTEGER', isNotNull: true },
  { name: 'etag', type: 'TEXT' },
  { name: 'metadata', type: 'JSON' },
  { name: 'blob_id', type: 'TEXT' },
  { name: 'chunk_size', type: 'INTEGER' },
];

const CHUNK_COLUMNS: ColumnDef[] = [
  { name: 'id', type: 'TEXT', isPrimaryKey: true },
  { name: 'data', type: 'BLOB', isNotNull: true },
];

interface ObjectRow {
  id: string;
  bucket: string;
  key: string;
  content_type: string;
  size: number;
  uploaded_at: number;
  etag: string | null;
  metadata: Record<string, string> | null;
  blob_id: string | null;
  chunk_size: number | null;
}

/** Object ids sort by bucket, then key, so a bucket's keys with a common prefix are contiguous */
function objectId(bucket: string, key: string): string {
  return `${bucket}\u0000${key}`;
}

/** Chunks of one stored file: "<blobId>:<index as 8 hex digits>" */
function chunkId(blobId: string, index: number): string {
  return `${blobId}:${index.toString(16).padStart(8, '0')}`;
}

/** Smallest string greater than every string starting with s (null if none exists) */
function prefixSuccessor(s: string): string | null {
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (c < 0xffff) return s.slice(0, i) + String.fromCharCode(c + 1);
  }
  return null;
}

function assertBucketName(name: string): void {
  if (typeof name !== 'string' || !BUCKET_NAME.test(name)) {
    throw new StorageError('INVALID', `Invalid bucket name "${name}": use 1-63 letters, digits, ".", "_" or "-"`);
  }
}

function assertKey(bucket: string, key: string): void {
  if (typeof key !== 'string' || key.length === 0) {
    throw new StorageError('INVALID', 'Blob key must be a non-empty string');
  }
  if (key.includes('\u0000')) {
    throw new StorageError('INVALID', 'Blob key cannot contain NUL characters');
  }
  if (encoder.encode(objectId(bucket, key)).byteLength > MAX_KEY_BYTES) {
    throw new StorageError('INVALID', `Blob key too long (bucket + key must fit in ${MAX_KEY_BYTES - 1} bytes)`);
  }
}

function checkContentType(contentType: string): string {
  if (typeof contentType !== 'string' || !CONTENT_TYPE.test(contentType)) {
    throw new StorageError('INVALID', 'Content type must be 1-255 printable ASCII characters');
  }
  return contentType;
}

function checkMetadata(metadata: unknown): Record<string, string> {
  if (metadata === undefined || metadata === null) return {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new StorageError('INVALID', 'Metadata must be an object of string values');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (k.length === 0 || typeof v !== 'string') {
      throw new StorageError('INVALID', `Metadata "${k}" must have a non-empty name and a string value`);
    }
    out[k] = v;
  }
  if (encoder.encode(JSON.stringify(out)).byteLength > MAX_METADATA_BYTES) {
    throw new StorageError('INVALID', `Metadata is larger than ${MAX_METADATA_BYTES} bytes`);
  }
  return out;
}

function checkText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.includes('\u0000')) {
    throw new StorageError('INVALID', `${what} must be a string without NUL characters`);
  }
  return value;
}

function isAsyncIterable(x: any): x is AsyncIterable<unknown> {
  return x != null && typeof x[Symbol.asyncIterator] === 'function';
}

async function* toSource(data: BlobData): AsyncGenerator<Uint8Array> {
  if (typeof data === 'string') {
    yield encoder.encode(data);
    return;
  }
  if (data instanceof Uint8Array) {
    yield data;
    return;
  }
  if (data instanceof ArrayBuffer) {
    yield new Uint8Array(data);
    return;
  }
  let source: unknown = data;
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    source = data.stream();
  }
  if (isAsyncIterable(source)) {
    for await (const piece of source) {
      if (typeof piece === 'string') yield encoder.encode(piece);
      else if (piece instanceof Uint8Array) yield piece;
      else throw new StorageError('INVALID', 'Upload streams must yield Uint8Array, Buffer or string chunks');
    }
    return;
  }
  throw new StorageError('INVALID', 'Blob data must be a Uint8Array, Buffer, ArrayBuffer, string, Blob or async iterable');
}

function infoOf(info: BlobInfo): BlobInfo {
  return {
    bucket: info.bucket,
    key: info.key,
    contentType: info.contentType,
    size: info.size,
    etag: info.etag,
    metadata: { ...info.metadata },
    uploadedAt: info.uploadedAt,
  };
}

function encodeCursor(key: string, isFolder: boolean): string {
  return Buffer.from(JSON.stringify([key, isFolder ? 1 : 0])).toString('base64url');
}

function decodeCursor(cursor: string): { key: string; isFolder: boolean } {
  try {
    const [key, isFolder] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof key === 'string') return { key, isFolder: isFolder === 1 };
  } catch {
    // fall through
  }
  throw new StorageError('INVALID', 'Invalid list cursor');
}

/**
 * Shared storage implementation. Use it through BlobStorage / Bucket.
 *
 * Files are stored as CHUNK_SIZE pieces keyed by a per-upload blob id, so a
 * replacement upload is written next to the old content and switched over in
 * one metadata write. Old chunks are freed once no reader is using them.
 */
export class StorageEngine {
  // Metadata transitions touch several B+ Trees; serialize so readers never see them half done
  private queue: Promise<unknown> = Promise.resolve();
  private activeReads = new Map<string, number>();
  private pendingFree = new Map<string, number>();
  private background = new Set<Promise<void>>();

  /**
   * @param ready resolves once the database is open
   * @param transact runs a write all-or-nothing (joining the caller's transaction, if any)
   */
  constructor(
    private catalog: Catalog,
    private rls: RLSEngine,
    private ready: () => Promise<void>,
    private transact: <T>(fn: () => Promise<T>) => Promise<T> = fn => fn()
  ) {}

  definePolicy(policy: StoragePolicy): void {
    this.rls.definePolicy(
      STORAGE_POLICY_TABLE,
      policy.name ?? `storage_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      policy.for,
      policy.using
    );
  }

  /** Wait for queued operations and deferred cleanups to finish */
  async idle(): Promise<void> {
    await this.queue;
    while (this.background.size > 0) {
      await Promise.all([...this.background]);
    }
  }

  // ---------- Buckets ----------

  async createBucket(name: string): Promise<BucketInfo> {
    assertBucketName(name);
    return this.write(async () => {
      const buckets = this.table(BUCKETS_TABLE);
      if ((await buckets.btree.get(name)) !== null) {
        throw new StorageError('ALREADY_EXISTS', `Bucket "${name}" already exists`);
      }
      const createdAt = Date.now();
      await buckets.btree.insert(name, RecordCodec.encode([name, createdAt]));
      return { name, createdAt: new Date(createdAt) };
    });
  }

  async listBuckets(): Promise<BucketInfo[]> {
    return this.read(async () => {
      const out: BucketInfo[] = [];
      for await (const entry of this.table(BUCKETS_TABLE).btree.scan()) {
        const [name, createdAt] = RecordCodec.decode(entry.value) as [string, number];
        out.push({ name, createdAt: new Date(createdAt) });
      }
      return out;
    }, () => []);
  }

  async deleteBucket(ctx: unknown, name: string, force: boolean): Promise<boolean> {
    assertBucketName(name);
    return this.write(async () => {
      const buckets = this.table(BUCKETS_TABLE);
      if ((await buckets.btree.get(name)) === null) return false;

      const rows = await this.allRows(name);
      if (rows.length > 0 && !force) {
        throw new StorageError('NOT_EMPTY', `Bucket "${name}" is not empty (${rows.length} files); pass { force: true } to delete it`);
      }
      for (const row of rows) {
        const info = this.toInfo(row);
        if (!this.allowed(ctx, 'SELECT', info) || !this.allowed(ctx, 'DELETE', info)) {
          throw new StorageError('FORBIDDEN', `Bucket "${name}" contains files you are not allowed to delete`);
        }
      }
      for (const row of rows) {
        await this.removeRow(row);
      }
      await buckets.btree.delete(name);
      return true;
    });
  }

  // ---------- Files ----------

  async upload(ctx: unknown, bucket: string, key: string, data: BlobData, options: UploadOptions = {}): Promise<BlobInfo> {
    assertKey(bucket, key);
    const contentType = checkContentType(
      options.contentType ??
        (typeof data === 'string'
          ? TEXT_CONTENT_TYPE
          : typeof Blob !== 'undefined' && data instanceof Blob && data.type
            ? data.type
            : DEFAULT_CONTENT_TYPE)
    );
    const metadata = checkMetadata(options.metadata);
    if (options.sha256 !== undefined && !SHA256_HEX.test(options.sha256)) {
      throw new StorageError('INVALID', 'sha256 must be 64 hex characters');
    }

    // Fail fast before streaming a body into a bucket that does not exist
    await this.read(
      () => this.assertBucketExists(bucket),
      () => {
        throw new StorageError('NOT_FOUND', `Bucket "${bucket}" does not exist`);
      }
    );

    const blobId = crypto.randomUUID();
    let committed = false;
    try {
      const written = await this.writeChunks(blobId, data);
      if (options.sha256 && written.etag !== options.sha256.toLowerCase()) {
        throw new StorageError('CHECKSUM_MISMATCH', `Content SHA-256 ${written.etag} does not match expected ${options.sha256}`);
      }

      const result = await this.write(async () => {
        await this.assertBucketExists(bucket);
        const existing = await this.getRow(bucket, key);
        const row: ObjectRow = {
          id: objectId(bucket, key),
          bucket,
          key,
          content_type: contentType,
          size: written.size,
          uploaded_at: Date.now(),
          etag: written.etag,
          metadata,
          blob_id: blobId,
          chunk_size: CHUNK_SIZE,
        };
        const info = this.toInfo(row);

        if (existing) {
          const old = this.toInfo(existing);
          if (!this.allowed(ctx, 'UPDATE', old) || !this.allowed(ctx, 'UPDATE', info)) {
            throw new StorageError('FORBIDDEN', `Not allowed to replace "${bucket}/${key}"`);
          }
        } else if (!this.allowed(ctx, 'INSERT', info)) {
          throw new StorageError('FORBIDDEN', `Not allowed to upload "${bucket}/${key}"`);
        }

        await this.writeRow(row);
        if (existing) await this.releaseBlob(existing);
        return info;
      });
      committed = true;
      return result;
    } finally {
      // Chunks written in their own transactions must go again (inside a caller's
      // transaction they disappear with its rollback)
      if (!committed) await this.write(() => this.freeChunks(blobId)).catch(() => {});
    }
  }

  async open(ctx: unknown, bucket: string, key: string): Promise<BlobReader | null> {
    assertKey(bucket, key);
    return this.read(async () => {
      const row = await this.getRow(bucket, key);
      if (!row || !row.blob_id) return null;
      const info = this.toInfo(row);
      if (!this.allowed(ctx, 'SELECT', info)) return null;
      return this.createReader(info, row.blob_id, row.chunk_size ?? CHUNK_SIZE);
    }, () => null);
  }

  async download(ctx: unknown, bucket: string, key: string): Promise<BlobFile | null> {
    const reader = await this.open(ctx, bucket, key);
    if (!reader) return null;
    try {
      const data = new Uint8Array(reader.size);
      let offset = 0;
      for await (const piece of reader.stream()) {
        data.set(piece, offset);
        offset += piece.byteLength;
      }
      return { ...infoOf(reader), data };
    } finally {
      reader.close();
    }
  }

  async downloadStream(ctx: unknown, bucket: string, key: string, range?: ByteRange): Promise<BlobStream | null> {
    const reader = await this.open(ctx, bucket, key);
    if (!reader) return null;
    try {
      const { start, end } = this.resolveRange(reader.size, range);
      const stream = reader.stream({ start, end });
      return { ...infoOf(reader), stream, start, end };
    } finally {
      reader.close();
    }
  }

  async stat(ctx: unknown, bucket: string, key: string): Promise<BlobInfo | null> {
    assertKey(bucket, key);
    return this.read(async () => {
      const row = await this.getRow(bucket, key);
      if (!row) return null;
      const info = this.toInfo(row);
      return this.allowed(ctx, 'SELECT', info) ? info : null;
    }, () => null);
  }

  async update(ctx: unknown, bucket: string, key: string, changes: UpdateOptions): Promise<BlobInfo | null> {
    assertKey(bucket, key);
    const contentType = changes.contentType === undefined ? undefined : checkContentType(changes.contentType);
    const metadata = changes.metadata === undefined ? undefined : checkMetadata(changes.metadata);
    return this.write(async () => {
      const row = await this.getRow(bucket, key);
      if (!row) return null;
      const old = this.toInfo(row);
      if (!this.allowed(ctx, 'SELECT', old)) return null;

      const next: ObjectRow = {
        ...row,
        content_type: contentType ?? row.content_type,
        metadata: metadata ?? row.metadata ?? {},
      };
      const info = this.toInfo(next);
      if (!this.allowed(ctx, 'UPDATE', old) || !this.allowed(ctx, 'UPDATE', info)) {
        throw new StorageError('FORBIDDEN', `Not allowed to update "${bucket}/${key}"`);
      }
      await this.writeRow(next);
      return info;
    });
  }

  async delete(ctx: unknown, bucket: string, key: string): Promise<boolean> {
    assertKey(bucket, key);
    return this.write(async () => {
      const row = await this.getRow(bucket, key);
      if (!row) return false;
      const info = this.toInfo(row);
      if (!this.allowed(ctx, 'SELECT', info)) return false;
      if (!this.allowed(ctx, 'DELETE', info)) {
        throw new StorageError('FORBIDDEN', `Not allowed to delete "${bucket}/${key}"`);
      }
      await this.removeRow(row);
      return true;
    });
  }

  async list(ctx: unknown, bucket: string, options: ListOptions = {}): Promise<ListResult> {
    assertBucketName(bucket);
    const prefix = checkText(options.prefix ?? '', 'prefix');
    const delimiter = checkText(options.delimiter ?? '', 'delimiter');
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new StorageError('INVALID', 'limit must be a positive integer');
    }

    return this.read(async () => {
      await this.assertBucketExists(bucket);
      const objects = this.table(OBJECTS_TABLE);
      const bucketBase = objectId(bucket, '');
      const listBase = bucketBase + prefix;

      let from: string | null = listBase;
      if (options.cursor) {
        const cursor = decodeCursor(options.cursor);
        if (!cursor.key.startsWith(prefix)) {
          throw new StorageError('INVALID', 'Cursor does not belong to this prefix');
        }
        // Resume right after the last item returned (past the whole folder for folders)
        from = cursor.isFolder ? prefixSuccessor(bucketBase + cursor.key) : bucketBase + cursor.key + '\u0000';
      }

      const files: BlobInfo[] = [];
      const folders: string[] = [];
      let last: { key: string; isFolder: boolean } | null = null;
      let more = false;

      scanning: while (from !== null) {
        let restartAt: string | null = null;
        for await (const entry of objects.btree.scan(from)) {
          const id = entry.key;
          if (typeof id !== 'string' || !id.startsWith(listBase)) break scanning;

          const info = this.toInfo(this.decodeObject(entry.value));
          if (!this.allowed(ctx, 'SELECT', info)) continue;

          if (files.length + folders.length === limit) {
            more = true;
            break scanning;
          }

          const rest = info.key.slice(prefix.length);
          const cut = delimiter ? rest.indexOf(delimiter) : -1;
          if (cut >= 0) {
            const folder = prefix + rest.slice(0, cut + delimiter.length);
            folders.push(folder);
            last = { key: folder, isFolder: true };
            // Skip the rest of this folder in one jump
            restartAt = prefixSuccessor(bucketBase + folder);
            break;
          }
          files.push(info);
          last = { key: info.key, isFolder: false };
        }
        from = restartAt;
      }

      return { files, folders, nextCursor: more && last ? encodeCursor(last.key, last.isFolder) : null };
    }, () => {
      throw new StorageError('NOT_FOUND', `Bucket "${bucket}" does not exist`);
    });
  }

  // ---------- Internals ----------

  private resolveRange(size: number, range?: ByteRange): { start: number; end: number } {
    const start = range?.start ?? 0;
    const end = Math.min(range?.end ?? size - 1, size - 1);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0) {
      throw new StorageError('INVALID', 'Byte range must use non-negative integers');
    }
    if (size > 0 && start >= size) {
      throw new StorageError('INVALID', `Range start ${start} is beyond the file size ${size}`);
    }
    return { start, end: Math.max(end, start - 1) };
  }

  private createReader(info: BlobInfo, blobId: string, chunkSize: number): BlobReader {
    this.acquire(blobId);
    let closed = false;
    const engine = this;
    return {
      ...info,
      metadata: { ...info.metadata },
      stream(range?: ByteRange): Readable {
        if (closed) throw new StorageError('INVALID', 'Reader is closed');
        const { start, end } = engine.resolveRange(info.size, range);
        engine.acquire(blobId);
        let released = false;
        const release = () => {
          if (!released) {
            released = true;
            engine.release(blobId);
          }
        };
        const verify = start === 0 && end === info.size - 1 ? info.etag : null;
        const stream = Readable.from(engine.readRange(blobId, chunkSize, start, end, verify), { objectMode: false });
        stream.once('close', release);
        return stream;
      },
      close(): void {
        if (!closed) {
          closed = true;
          engine.release(blobId);
        }
      },
    };
  }

  private async *readRange(
    blobId: string,
    chunkSize: number,
    start: number,
    end: number,
    verifyEtag: string | null
  ): AsyncGenerator<Uint8Array> {
    if (end < start) return;
    const hash = verifyEtag ? crypto.createHash('sha256') : null;
    const chunks = this.table(CHUNKS_TABLE);
    const first = Math.floor(start / chunkSize);
    const last = Math.floor(end / chunkSize);

    for (let i = first; i <= last; i++) {
      const raw = await chunks.btree.get(chunkId(blobId, i));
      if (!raw) throw new StorageError('CORRUPT', `File data is missing (chunk ${i})`);
      const data = RecordCodec.decode(raw)[1] as Uint8Array;
      hash?.update(data);
      const from = i === first ? start - i * chunkSize : 0;
      const to = i === last ? end - i * chunkSize + 1 : data.byteLength;
      yield data.subarray(from, to);
    }

    if (hash && hash.digest('hex') !== verifyEtag) {
      throw new StorageError('CORRUPT', 'File data does not match its checksum');
    }
  }

  /**
   * Each chunk is committed on its own, so a long upload never holds up other writers (inside
   * a caller's transaction they all join it). Chunks of an upload that never finishes are
   * freed on failure, or at the next open after a crash.
   */
  private async writeChunks(blobId: string, data: BlobData): Promise<{ size: number; etag: string }> {
    const hash = crypto.createHash('sha256');
    const buffer = new Uint8Array(CHUNK_SIZE);
    let fill = 0;
    let size = 0;
    let index = 0;

    const flush = async (chunk: Uint8Array) => {
      hash.update(chunk);
      size += chunk.byteLength;
      const id = chunkId(blobId, index++);
      // RecordCodec copies the bytes, so the buffer can be reused right away
      const record = RecordCodec.encode([id, chunk]);
      // (No waiting for the database to open: this also runs while it opens, to migrate old files)
      await this.transact(async () => {
        await this.createTables();
        await this.table(CHUNKS_TABLE).btree.insert(id, record);
      });
    };

    for await (const piece of toSource(data)) {
      let offset = 0;
      while (offset < piece.byteLength) {
        const n = Math.min(CHUNK_SIZE - fill, piece.byteLength - offset);
        buffer.set(piece.subarray(offset, offset + n), fill);
        fill += n;
        offset += n;
        if (fill === CHUNK_SIZE) {
          await flush(buffer);
          fill = 0;
        }
      }
    }
    if (fill > 0) await flush(buffer.subarray(0, fill));
    return { size, etag: hash.digest('hex') };
  }

  /** Delete a blob's chunks (count unknown: stop at the first missing chunk) */
  private async freeChunks(blobId: string, count?: number): Promise<void> {
    const chunks = this.table(CHUNKS_TABLE);
    for (let i = 0; count === undefined || i < count; i++) {
      const deleted = await chunks.btree.delete(chunkId(blobId, i));
      if (!deleted && count === undefined) break;
    }
  }

  private chunkCount(row: ObjectRow): number {
    return Math.ceil(row.size / (row.chunk_size ?? CHUNK_SIZE));
  }

  /** Free a replaced/deleted file's chunks now, or once its last reader finishes */
  private async releaseBlob(row: ObjectRow): Promise<void> {
    if (!row.blob_id) return;
    if ((this.activeReads.get(row.blob_id) ?? 0) > 0) {
      this.pendingFree.set(row.blob_id, this.chunkCount(row));
      return;
    }
    await this.freeChunks(row.blob_id, this.chunkCount(row));
  }

  private acquire(blobId: string): void {
    this.activeReads.set(blobId, (this.activeReads.get(blobId) ?? 0) + 1);
  }

  private release(blobId: string): void {
    const n = (this.activeReads.get(blobId) ?? 1) - 1;
    if (n > 0) {
      this.activeReads.set(blobId, n);
      return;
    }
    this.activeReads.delete(blobId);
    const count = this.pendingFree.get(blobId);
    if (count !== undefined) {
      this.pendingFree.delete(blobId);
      const task = this.write(() => this.freeChunks(blobId, count))
        .catch(err => console.error(`Failed to free storage chunks for ${blobId}:`, err))
        .finally(() => this.background.delete(task));
      this.background.add(task);
    }
  }

  private async removeRow(row: ObjectRow): Promise<void> {
    await this.table(OBJECTS_TABLE).btree.delete(row.id);
    await this.releaseBlob(row);
  }

  private async writeRow(row: ObjectRow): Promise<void> {
    await this.table(OBJECTS_TABLE).btree.insert(row.id, this.encodeObject(row), true);
  }

  private async getRow(bucket: string, key: string): Promise<ObjectRow | null> {
    const raw = await this.table(OBJECTS_TABLE).btree.get(objectId(bucket, key));
    return raw ? this.decodeObject(raw) : null;
  }

  private async allRows(bucket: string): Promise<ObjectRow[]> {
    const base = objectId(bucket, '');
    const rows: ObjectRow[] = [];
    for await (const entry of this.table(OBJECTS_TABLE).btree.scan(base)) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(base)) break;
      rows.push(this.decodeObject(entry.value));
    }
    return rows;
  }

  private decodeObject(raw: Uint8Array): ObjectRow {
    const columns = this.table(OBJECTS_TABLE).columns;
    const values = RecordCodec.decode(raw);
    const row: Record<string, Value> = {};
    columns.forEach((c, i) => {
      row[c.name] = values[i] ?? null;
    });
    return row as unknown as ObjectRow;
  }

  private encodeObject(row: ObjectRow): Uint8Array {
    const columns = this.table(OBJECTS_TABLE).columns;
    return RecordCodec.encode(columns.map(c => ((row as unknown as Record<string, Value>)[c.name] ?? null)));
  }

  private toInfo(row: ObjectRow): BlobInfo {
    return {
      bucket: row.bucket,
      key: row.key,
      contentType: row.content_type,
      size: row.size,
      etag: row.etag ?? '',
      metadata: { ...(row.metadata ?? {}) },
      uploadedAt: new Date(row.uploaded_at),
    };
  }

  private allowed(ctx: unknown, action: SecurityAction, info: BlobInfo): boolean {
    return this.rls.authorize(STORAGE_POLICY_TABLE, action, ctx, info);
  }

  private async assertBucketExists(bucket: string): Promise<void> {
    assertBucketName(bucket);
    if ((await this.table(BUCKETS_TABLE).btree.get(bucket)) === null) {
      throw new StorageError('NOT_FOUND', `Bucket "${bucket}" does not exist`);
    }
  }

  private table(name: string): TableSchema {
    const table = this.catalog.getTable(name);
    if (!table) throw new Error(`Storage table "${name}" is missing`);
    return table;
  }

  private hasTables(): boolean {
    return !!(this.catalog.getTable(BUCKETS_TABLE) && this.catalog.getTable(OBJECTS_TABLE) && this.catalog.getTable(CHUNKS_TABLE));
  }

  private async createTables(): Promise<void> {
    await this.createTable(BUCKETS_TABLE, BUCKET_COLUMNS);
    await this.createTable(OBJECTS_TABLE, OBJECT_COLUMNS);
    await this.createTable(CHUNKS_TABLE, CHUNK_COLUMNS);
  }

  /**
   * @internal Run once while the database opens (inside a transaction): upgrade tables from
   * older versions and free what interrupted uploads left behind. Databases that never used
   * storage are left untouched.
   */
  async maintain(): Promise<void> {
    if (!this.catalog.getTable(BUCKETS_TABLE) && !this.catalog.getTable(OBJECTS_TABLE)) return;
    await this.createTables();
    await this.migrateLegacyData();
    await this.removeOrphanChunks();
  }

  /** Create a storage table, or add columns introduced since it was created */
  private async createTable(name: string, columns: ColumnDef[]): Promise<void> {
    const table = this.catalog.getTable(name);
    if (!table) {
      await this.catalog.createTable(name, columns.map(c => ({ ...c })));
      return;
    }
    const missing = columns.filter(c => !table.columns.some(existing => existing.name === c.name));
    if (missing.length > 0) {
      table.columns.push(...missing.map(c => ({ ...c, isNotNull: false })));
      await this.catalog.saveTableState(table);
    }
  }

  /** Move files written by the first storage version (one row per file) into chunks */
  private async migrateLegacyData(): Promise<void> {
    const legacy = this.catalog.getTable(LEGACY_DATA_TABLE);
    if (!legacy) return;

    const rows: ObjectRow[] = [];
    for await (const entry of this.table(OBJECTS_TABLE).btree.scan()) {
      const row = this.decodeObject(entry.value);
      if (!row.blob_id) rows.push(row);
    }

    for (const row of rows) {
      const raw = await legacy.btree.get(row.id);
      if (!raw) {
        await this.table(OBJECTS_TABLE).btree.delete(row.id);
        continue;
      }
      const data = RecordCodec.decode(raw)[1] as Uint8Array;
      const blobId = crypto.randomUUID();
      const written = await this.writeChunks(blobId, data);
      await this.writeRow({
        ...row,
        size: written.size,
        etag: written.etag,
        metadata: row.metadata ?? {},
        blob_id: blobId,
        chunk_size: CHUNK_SIZE,
      });
    }
    await this.catalog.saveTableState(this.table(OBJECTS_TABLE));
    await this.catalog.dropTable(LEGACY_DATA_TABLE);
  }

  /**
   * Free chunks left behind by uploads interrupted by a crash. If the chunk index itself
   * was damaged by an unclean shutdown, rebuild it from the entries that can still be read.
   */
  private async removeOrphanChunks(): Promise<void> {
    const rows: ObjectRow[] = [];
    for await (const entry of this.table(OBJECTS_TABLE).btree.scan()) {
      rows.push(this.decodeObject(entry.value));
    }
    const referenced = new Set(rows.map(r => r.blob_id).filter((id): id is string => !!id));
    const blobOf = (id: string) => id.slice(0, id.lastIndexOf(':'));

    let chunks = this.table(CHUNKS_TABLE);
    const orphans: string[] = [];
    for await (const entry of chunks.btree.scan(undefined, undefined, { keysOnly: true })) {
      const id = String(entry.key);
      if (!referenced.has(blobOf(id))) orphans.push(id);
    }

    let damaged = false;
    for (const id of orphans) {
      // A key that a scan can see but a lookup cannot find means the index is inconsistent
      if (!(await chunks.btree.delete(id))) damaged = true;
    }

    if (damaged) {
      console.warn('Antopus storage: the file chunk index was damaged (probably by an unclean shutdown) and is being rebuilt.');
      const keep: { key: string; value: Uint8Array }[] = [];
      for await (const entry of chunks.btree.scan()) {
        const id = String(entry.key);
        if (referenced.has(blobOf(id))) keep.push({ key: id, value: entry.value });
      }
      chunks = await this.catalog.resetTableTree(CHUNKS_TABLE);
      for (const entry of keep) {
        await chunks.btree.insert(entry.key, entry.value, true);
      }
    }

    // Report files whose content did not survive (their details exist but data is missing)
    const broken: string[] = [];
    for (const row of rows) {
      if (!row.blob_id || row.size === 0) continue;
      const last = this.chunkCount(row) - 1;
      if (!(await chunks.btree.get(chunkId(row.blob_id, 0))) || !(await chunks.btree.get(chunkId(row.blob_id, last)))) {
        broken.push(`${row.bucket}/${row.key}`);
      }
    }
    if (broken.length > 0) {
      console.warn(`Antopus storage: ${broken.length} file(s) have missing data and cannot be downloaded: ${broken.join(', ')}`);
    }
  }

  /** A read; `missing` answers when storage has never been used (its tables do not exist yet) */
  private async read<T>(fn: () => Promise<T>, missing: () => T): Promise<T> {
    await this.ready();
    return this.queued(() => (this.hasTables() ? fn() : Promise.resolve().then(missing)));
  }

  /**
   * A write, all-or-nothing. The writer lock is taken before the storage queue (always in that
   * order, so the two can never wait on each other).
   */
  private async write<T>(fn: () => Promise<T>): Promise<T> {
    await this.ready();
    return this.transact(async () => {
      await this.createTables();
      return this.queued(fn);
    });
  }

  private queued<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }
}

/**
 * Blob storage: named buckets holding files with a content type, size,
 * checksum and custom metadata, stored inside the database file.
 */
export class BlobStorage {
  constructor(private readonly engine: StorageEngine, private readonly context?: unknown) {}

  /** A view of storage that checks storage policies against this security context */
  as(context: unknown): BlobStorage {
    return new BlobStorage(this.engine, context);
  }

  /**
   * Restrict file access. `using` receives the security context and the file
   * (for uploads: the new file; replacing a file needs UPDATE on old and new).
   */
  policy<C = any>(policy: StoragePolicy<C>): void {
    this.engine.definePolicy(policy);
  }

  async createBucket(name: string): Promise<BucketInfo> {
    return this.engine.createBucket(name);
  }

  async listBuckets(): Promise<BucketInfo[]> {
    return this.engine.listBuckets();
  }

  /** Delete a bucket. Fails if it still holds files unless `force` is set. */
  deleteBucket(name: string, options?: { force?: boolean }): Promise<boolean> {
    return this.engine.deleteBucket(this.context, name, !!options?.force);
  }

  bucket(name: string): Bucket {
    assertBucketName(name);
    return new Bucket(this.engine, name, this.context);
  }

  /** Wait for in-flight operations and background cleanup to finish */
  idle(): Promise<void> {
    return this.engine.idle();
  }
}

/**
 * Handle for the files in one bucket
 */
export class Bucket {
  constructor(
    private readonly engine: StorageEngine,
    public readonly name: string,
    private readonly context?: unknown
  ) {}

  /**
   * Upload a file, replacing any existing file with the same key.
   * `data` may be bytes, a string, a Blob, or a stream / async iterable of chunks.
   */
  upload(key: string, data: BlobData, options?: UploadOptions): Promise<BlobInfo> {
    return this.engine.upload(this.context, this.name, key, data, options);
  }

  /** Download a whole file into memory, or null if it does not exist */
  download(key: string): Promise<BlobFile | null> {
    return this.engine.download(this.context, this.name, key);
  }

  /** Stream a file (or an inclusive byte range of it) without loading it all into memory */
  downloadStream(key: string, range?: ByteRange): Promise<BlobStream | null> {
    return this.engine.downloadStream(this.context, this.name, key, range);
  }

  /** Open a file to stream one or more ranges of the same version. Call close() when done. */
  open(key: string): Promise<BlobReader | null> {
    return this.engine.open(this.context, this.name, key);
  }

  /** Metadata only (content type, size, checksum, custom metadata), without reading the data */
  stat(key: string): Promise<BlobInfo | null> {
    return this.engine.stat(this.context, this.name, key);
  }

  /** Change content type and/or replace custom metadata without re-uploading */
  update(key: string, changes: UpdateOptions): Promise<BlobInfo | null> {
    return this.engine.update(this.context, this.name, key, changes);
  }

  /**
   * List files in key order. With a delimiter, keys below the next delimiter
   * are grouped into `folders`. Results are paged: pass `nextCursor` back as `cursor`.
   */
  list(options?: ListOptions): Promise<ListResult> {
    return this.engine.list(this.context, this.name, options);
  }

  delete(key: string): Promise<boolean> {
    return this.engine.delete(this.context, this.name, key);
  }
}
