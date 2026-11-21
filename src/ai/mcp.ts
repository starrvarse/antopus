// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * MCP server (Model Context Protocol): lets Claude Code, Cursor, VS Code, Claude Desktop and
 * other MCP clients use a database through the same tools as db.ask().
 *
 * JSON-RPC 2.0. Transports:
 * - stdio: one JSON message per line on stdin, answers on stdout. Stdout carries protocol
 *   messages only; anything else (warnings, logs) goes to stderr.
 * - HTTP (streamable-HTTP style): POST /mcp with a JSON-RPC message, JSON answer. Needs a token
 *   (Authorization: Bearer <token>, compared in constant time), bodies are capped, requests
 *   with a foreign Origin are refused, and it binds 127.0.0.1 unless told otherwise.
 *
 * Methods: initialize, notifications/initialized, ping, tools/list, tools/call,
 * resources/list, resources/read. Read-only unless started with write access.
 */
import * as http from 'node:http';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import type { Antopus } from '../index.js';
import { VERSION } from '../version.js';
import { createTools, type ToolSet } from './tools.js';
import { AiError } from './errors.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_MESSAGE_BYTES = 1024 * 1024;
/** Session ids kept by the HTTP transport (oldest dropped first) */
const MAX_SESSIONS = 1000;
const SCHEMA_URI = 'antopus://schema';

export interface McpOptions {
  /** Allow the write tools (default false: read-only) */
  write?: boolean;
  /** Graph labels the tools may use (default: all) */
  labels?: string[];
  /** Row-level security context every tool runs with */
  context?: unknown;
  /** Caps on each tool result */
  maxRows?: number;
  maxBytes?: number;
}

type JsonRpcId = string | number | null;
interface JsonRpcError {
  code: number;
  message: string;
}

/** The protocol, independent of the transport: one message in, one answer (or none) out */
export class McpServer {
  private tools: ToolSet;
  private initialized = false;

  constructor(private db: Antopus, private options: McpOptions = {}) {
    this.tools = createTools(db, { write: options.write === true, labels: options.labels ?? null, context: options.context, maxRows: options.maxRows, maxBytes: options.maxBytes });
  }

  /** Handle one parsed JSON-RPC message; null for notifications (no answer) */
  async handle(message: unknown): Promise<Record<string, unknown> | null> {
    if (Array.isArray(message)) return this.error(null, { code: -32600, message: 'Batches are not supported; send one message at a time' });
    if (!message || typeof message !== 'object') return this.error(null, { code: -32600, message: 'Invalid request' });
    const m = message as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(m, 'id');
    const id = hasId && (typeof m.id === 'string' || typeof m.id === 'number') ? (m.id as JsonRpcId) : null;
    if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      // An answer to something we never asked (responses from the client) is ignored
      if (!('method' in m) && ('result' in m || 'error' in m)) return null;
      return this.error(id, { code: -32600, message: 'Invalid request: expected jsonrpc "2.0" and a method' });
    }
    const method = m.method;
    const params = m.params === undefined ? {} : m.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return hasId ? this.error(id, { code: -32602, message: 'params must be an object' }) : null;
    const p = params as Record<string, unknown>;
    const notification = !hasId;
    try {
      const result = await this.dispatch(method, p);
      if (notification) return null;
      if (result === undefined) return this.error(id, { code: -32601, message: `Method not found: ${method.slice(0, 100)}` });
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (notification) return null;
      if (err instanceof AiError && err.code === 'VALIDATION') return this.error(id, { code: -32602, message: err.message });
      return this.error(id, { code: -32603, message: err instanceof Error ? err.message : 'Internal error' });
    }
  }

  private error(id: JsonRpcId, error: JsonRpcError): Record<string, unknown> {
    return { jsonrpc: '2.0', id, error };
  }

  private async dispatch(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : MCP_PROTOCOL_VERSION;
        this.initialized = true;
        return {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
          serverInfo: { name: 'antopus', title: 'Antopus database', version: VERSION },
          instructions: `Antopus database ${this.db.path === ':memory:' ? '(in memory)' : `"${this.db.path.split(/[\\/]/).pop()}"`}. Call describe_schema first. ${this.options.write ? 'Write tools are enabled.' : 'Read-only.'}`,
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {};
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: this.tools.specs().map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
      case 'tools/call': {
        if (typeof p.name !== 'string') throw new AiError('VALIDATION', 'tools/call needs a tool name');
        const names = this.tools.specs().map(t => t.name);
        if (!names.includes(p.name)) {
          const all = ['add', 'set', 'remove', 'graph_push', 'graph_link'];
          if (all.includes(p.name)) {
            return { content: [{ type: 'text', text: `${p.name} changes data, and this server is read-only (start it with --write to allow changes)` }], isError: true };
          }
          throw new AiError('VALIDATION', `Unknown tool: ${p.name.slice(0, 100)}`);
        }
        const res = await this.tools.call(p.name, p.arguments ?? {});
        if (!res.ok) return { content: [{ type: 'text', text: res.error }], isError: true };
        const structured = res.result && typeof res.result === 'object' && !Array.isArray(res.result) ? res.result : { result: res.result };
        return { content: [{ type: 'text', text: JSON.stringify(res.result, null, 2) }], structuredContent: structured, isError: false };
      }
      case 'resources/list':
        return { resources: [{ uri: SCHEMA_URI, name: 'schema', title: 'Database schema', description: 'Tables, columns, models, graph labels and indexes', mimeType: 'application/json' }] };
      case 'resources/templates/list':
        return { resourceTemplates: [] };
      case 'resources/read': {
        if (p.uri !== SCHEMA_URI) throw new AiError('VALIDATION', `Unknown resource: ${String(p.uri).slice(0, 200)}`);
        return { contents: [{ uri: SCHEMA_URI, mimeType: 'application/json', text: JSON.stringify(await this.tools.describe(), null, 2) }] };
      }
      default:
        return undefined;
    }
  }

  get isInitialized(): boolean {
    return this.initialized;
  }
}

/** Refuse to run in production unless asked (an MCP server opens the data to a model) */
export function checkProduction(allow: boolean, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production' && !allow) {
    throw new AiError('REFUSED', 'The Antopus MCP server does not start when NODE_ENV=production (it gives a model access to the data). Pass --allow-production if this is really wanted');
  }
}

/**
 * Serve MCP over stdio: newline-delimited JSON-RPC on `input`, answers on `output`. Resolves
 * when the input ends.
 */
export function serveStdio(db: Antopus, options: McpOptions & { input?: Readable; output?: Writable } = {}): Promise<void> {
  const server = new McpServer(db, options);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const send = (msg: unknown) => output.write(JSON.stringify(msg) + '\n');
  let buffer = '';
  let tooLong = false;
  const inflight = new Set<Promise<void>>();
  const onLine = (line: string) => {
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const job = server.handle(msg).then(
      answer => {
        if (answer) send(answer);
      },
      () => {}
    );
    inflight.add(job);
    job.finally(() => inflight.delete(job));
  };
  return new Promise(resolve => {
    input.setEncoding?.('utf8');
    input.on('data', (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (tooLong) {
          tooLong = false;
          continue;
        }
        onLine(line);
      }
      if (buffer.length > MAX_MESSAGE_BYTES) {
        // Drop the rest of this line: a message this large is refused, never buffered
        buffer = '';
        tooLong = true;
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Message larger than ${MAX_MESSAGE_BYTES} bytes` } });
      }
    });
    input.on('end', async () => {
      if (buffer.trim() && !tooLong) onLine(buffer);
      await Promise.all([...inflight]);
      resolve();
    });
  });
}

export interface HttpServeOptions extends McpOptions {
  /** Required: clients send it as Authorization: Bearer <token> */
  token: string;
  port?: number;
  /** Default 127.0.0.1 */
  host?: string;
  /** Origins allowed besides localhost ones (browsers send Origin; others usually do not) */
  allowOrigins?: string[];
}

function sameToken(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function localOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/** Serve MCP over HTTP (POST /mcp). Resolves with the server and its URL once listening. */
export async function serveHttp(db: Antopus, options: HttpServeOptions): Promise<{ server: http.Server; url: string; close(): Promise<void> }> {
  if (typeof options.token !== 'string' || options.token.length < 16) throw new AiError('VALIDATION', 'The MCP HTTP transport needs a token of at least 16 characters (--token or ANTOPUS_MCP_TOKEN)');
  const mcp = new McpServer(db, options);
  const host = options.host ?? '127.0.0.1';
  const sessions = new Set<string>();
  const server = http.createServer((req, res) => {
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const origin = req.headers.origin;
    if (origin && !localOrigin(origin) && !(options.allowOrigins ?? []).includes(origin)) return reply(403, { error: 'Origin not allowed' });
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/mcp' && path !== '/') return reply(404, { error: 'Not found (POST /mcp)' });
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!sameToken(token, options.token)) return reply(401, { error: 'A valid token is required (Authorization: Bearer <token>)' }, { 'www-authenticate': 'Bearer' });
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string') sessions.delete(sid);
      return reply(200);
    }
    if (req.method !== 'POST') return reply(405, { error: 'Use POST' }, { allow: 'POST, DELETE' });
    const type = String(req.headers['content-type'] ?? '');
    if (!type.toLowerCase().startsWith('application/json')) return reply(415, { error: 'Content-Type must be application/json' });
    let size = 0;
    const chunks: Buffer[] = [];
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES) {
        refused = true;
        // The rest of the body is not read: the connection cannot be used again
        reply(413, { error: `Body larger than ${MAX_MESSAGE_BYTES} bytes` }, { connection: 'close' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (refused) return;
      let msg: unknown;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const answer = await mcp.handle(msg);
      const headers: Record<string, string> = {};
      if (msg && typeof msg === 'object' && (msg as any).method === 'initialize') {
        const sid = randomUUID();
        // Session ids are handed out, not required; keep only the newest ones so a client that
        // initializes again and again cannot grow this set without end
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.values().next().value!);
        sessions.add(sid);
        headers['mcp-session-id'] = sid;
      }
      if (!answer) return reply(202, undefined, headers);
      reply(200, answer, headers);
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : options.port ?? 0;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/mcp`;
  return { server, url, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
