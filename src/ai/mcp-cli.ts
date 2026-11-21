// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * `npx antopus mcp <file> [--write] [--http --port N --host H --token T] [--labels a,b]
 *  [--context JSON] [--key K] [--allow-production]` and `npx antopus mcp --install [<file>] [--write]`.
 *
 * With stdio, stdout belongs to the protocol: everything else is written to stderr.
 */
import * as path from 'node:path';
import { checkProduction, serveHttp, serveStdio } from './mcp.js';
import { installMcpConfig } from './mcp-config.js';
import { AiError } from './errors.js';

const HELP = `Usage:
  npx antopus mcp <file> [options]      serve a database to MCP clients (stdio)
  npx antopus mcp --install [<file>]    register it with Claude Code, Cursor, VS Code and Claude Desktop

Options:
  --write               allow the tools that change data (default: read-only)
  --labels a,b          graph tools only see these labels
  --context <json>      row-level security context for every tool (e.g. '{"tenant":1}')
  --http                serve over HTTP (POST /mcp) instead of stdio
  --port <n>            HTTP port (default 7777)
  --host <h>            HTTP address (default 127.0.0.1)
  --token <t>           HTTP bearer token, at least 16 characters (or ANTOPUS_MCP_TOKEN)
  --key <key>           key of an encrypted database (better: ANTOPUS_KEY)
  --allow-production    start even when NODE_ENV=production
`;

function parse(args: string[]): Record<string, string | boolean> & { _: string[] } {
  const out: Record<string, string | boolean> & { _: string[] } = { _: [] } as any;
  const valued = new Set(['--port', '--host', '--token', '--labels', '--context']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (valued.has(name)) {
        const value = eq > 0 ? a.slice(eq + 1) : args[++i];
        if (value === undefined) throw new AiError('VALIDATION', `${name} needs a value`);
        out[name.slice(2)] = value;
      } else if (['--write', '--http', '--install', '--allow-production', '--help'].includes(name)) out[name.slice(2)] = true;
      else throw new AiError('VALIDATION', `Unknown option ${name} (see npx antopus mcp --help)`);
    } else if (a === '-h') out.help = true;
    else out._.push(a);
  }
  return out;
}

/** Run the mcp subcommand. `key` was already taken out of args by the CLI. Resolves when serving ends. */
export async function runMcpCli(args: string[], key: string | undefined): Promise<void> {
  // Nothing but protocol messages on stdout
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = (...a: unknown[]) => console.error(...a);
  const opts = parse(args);
  if (opts.help) {
    process.stderr.write(HELP);
    return;
  }
  const { Antopus, adoptDefaultDatabase } = await import('../index.js');
  const file = opts._[0];
  if (opts.install) {
    const dbPath = path.resolve(file ?? adoptDefaultDatabase());
    for (const r of installMcpConfig({ dbPath, write: opts.write === true, desktop: true })) {
      if (r.file || r.reason) process.stderr.write(`${r.status.padEnd(9)} ${r.file}${r.reason ? `  (${r.reason})` : ''}\n`);
    }
    if (key !== undefined || process.env.ANTOPUS_KEY) process.stderr.write('The key was not written to any file. Set ANTOPUS_KEY in the environment of the MCP client.\n');
    return;
  }
  checkProduction(opts['allow-production'] === true);
  if (!file) throw new AiError('VALIDATION', 'Give the database file: npx antopus mcp <file>');
  const labels = typeof opts.labels === 'string' ? opts.labels.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  let context: unknown;
  if (typeof opts.context === 'string') {
    try {
      context = JSON.parse(opts.context, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
    } catch {
      throw new AiError('VALIDATION', '--context must be JSON');
    }
  }
  const db = new Antopus({ path: path.resolve(file), ...(key !== undefined ? { encryptionKey: key } : {}) });
  await db.initPromise;
  const common = { write: opts.write === true, labels, context };
  const shutdown = async () => {
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (opts.http) {
    const token = typeof opts.token === 'string' ? opts.token : process.env.ANTOPUS_MCP_TOKEN;
    if (!token) throw new AiError('VALIDATION', 'The HTTP transport needs --token (or ANTOPUS_MCP_TOKEN)');
    const port = opts.port === undefined ? 7777 : Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AiError('VALIDATION', `--port must be a port number, got ${opts.port}`);
    const { url } = await serveHttp(db, { ...common, token, port, host: typeof opts.host === 'string' ? opts.host : '127.0.0.1' });
    process.stderr.write(`Antopus MCP server on ${url} (${common.write ? 'read and write' : 'read-only'})\n`);
    return new Promise<void>(() => {});
  }
  await serveStdio(db, common);
  await db.close();
}
