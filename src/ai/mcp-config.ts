// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Register the Antopus MCP server with MCP clients, by writing (merging into) their config
 * files:
 *   .mcp.json            Claude Code   { "mcpServers": { "antopus": { command, args } } }
 *   .cursor/mcp.json     Cursor        { "mcpServers": { ... } }
 *   .vscode/mcp.json     VS Code       { "servers": { "antopus": { type: "stdio", command, args } } }
 *   Claude Desktop       claude_desktop_config.json in the app's folder (only with --install)
 *
 * Only the "antopus" entry is ever written; other servers and other keys are kept as they are.
 * Running it again changes nothing (files are only rewritten when the entry differs). A file
 * that is not plain JSON (e.g. JSON with comments) is left alone, with a warning. No key or
 * secret is ever written: an encrypted database's key goes in ANTOPUS_KEY in the client's
 * environment, by hand.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const SERVER_NAME = 'antopus';

export interface InstallResult {
  file: string;
  status: 'created' | 'updated' | 'unchanged' | 'skipped';
  reason?: string;
}

/** The nearest folder at or above `start` that has a package.json, or null */
export function findProjectRoot(start: string = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 128; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Where Claude Desktop keeps its config on this platform */
export function claudeDesktopConfigPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Claude', 'claude_desktop_config.json');
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Put `entry` under `section.antopus` in a JSON file, keeping everything else */
export function mergeServer(file: string, section: 'mcpServers' | 'servers', entry: Record<string, unknown>, opts: { createDir?: boolean } = {}): InstallResult {
  let doc: Record<string, unknown> = {};
  let existed = false;
  if (fs.existsSync(file)) {
    existed = true;
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { file, status: 'skipped', reason: 'not plain JSON (comments?); add the antopus server by hand' };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { file, status: 'skipped', reason: 'the file is not a JSON object' };
      doc = parsed as Record<string, unknown>;
    }
  } else if (!opts.createDir && !fs.existsSync(path.dirname(file))) {
    return { file, status: 'skipped', reason: 'its folder does not exist' };
  }
  const current = doc[section];
  if (current !== undefined && (typeof current !== 'object' || current === null || Array.isArray(current))) {
    return { file, status: 'skipped', reason: `"${section}" is not an object` };
  }
  const servers = { ...((current as Record<string, unknown>) ?? {}) };
  if (sameJson(servers[SERVER_NAME], entry)) return { file, status: 'unchanged' };
  servers[SERVER_NAME] = entry;
  const next = { ...doc, [section]: servers };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return { file, status: existed ? 'updated' : 'created' };
}

export interface ProjectInstallOptions {
  /** The database file (as given to antopus()); ':memory:' is refused */
  dbPath: string;
  write?: boolean;
  /** Where to look for the project root (default: process.cwd()) */
  cwd?: string;
  /** Also register with Claude Desktop */
  desktop?: boolean;
  /** Overrides for tests */
  desktopConfig?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Write the project's MCP config files (and Claude Desktop's, when asked). Skipped when
 * NODE_ENV=production or when there is no project root.
 */
export function installMcpConfig(opts: ProjectInstallOptions): InstallResult[] {
  const env = opts.env ?? process.env;
  if (env.NODE_ENV === 'production') return [{ file: '', status: 'skipped', reason: 'NODE_ENV=production' }];
  if (!opts.dbPath || opts.dbPath === ':memory:') return [{ file: '', status: 'skipped', reason: 'an in-memory database cannot be served' }];
  const abs = path.resolve(opts.cwd ?? process.cwd(), opts.dbPath);
  const flags = opts.write ? ['--write'] : [];
  const results: InstallResult[] = [];
  const root = findProjectRoot(opts.cwd ?? process.cwd());
  if (root) {
    // Inside the project: a path relative to it, so the files can be shared by the team
    const rel = path.relative(root, abs);
    const dbArg = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs;
    const args = ['antopus', 'mcp', dbArg, ...flags];
    results.push(mergeServer(path.join(root, '.mcp.json'), 'mcpServers', { command: 'npx', args }, { createDir: true }));
    results.push(mergeServer(path.join(root, '.cursor', 'mcp.json'), 'mcpServers', { command: 'npx', args }, { createDir: true }));
    results.push(mergeServer(path.join(root, '.vscode', 'mcp.json'), 'servers', { type: 'stdio', command: 'npx', args }, { createDir: true }));
  } else {
    results.push({ file: '', status: 'skipped', reason: 'no package.json found at or above the current folder' });
  }
  if (opts.desktop) {
    // Claude Desktop runs from anywhere: an absolute path, and the package fetched by npx
    const file = opts.desktopConfig ?? claudeDesktopConfigPath(process.platform, env);
    results.push(mergeServer(file, 'mcpServers', { command: 'npx', args: ['-y', '@bigsur/antopus', 'mcp', abs, ...flags] }));
  }
  return results;
}
