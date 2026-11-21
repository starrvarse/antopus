// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, after } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-mcp-'));
process.env.ANTOPUS_HOME = path.join(tmp, 'home');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { antopus, Antopus } = await import('../index.js');
const { McpServer, serveHttp, checkProduction, MCP_PROTOCOL_VERSION } = await import('./mcp.js');
const { installMcpConfig, mergeServer, findProjectRoot, claudeDesktopConfigPath } = await import('./mcp-config.js');

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts');

/** A database file with a model, a secret, a graph */
async function makeDb(key?: string): Promise<string> {
  const file = path.join(tmp, `mcp-${Math.random().toString(36).slice(2)}.arifdb`);
  const db = antopus(file, { User: { email: 'string unique', password: 'password', tenant: 'int = 1' } }, key ? { encryptionKey: key } : {});
  await db.user.addMany([{ email: 'ada@x.io', password: 'pw-secret-1' }, { email: 'bob@x.io', password: 'pw-secret-2', tenant: 2 }]);
  await db.graph.push('Person', { name: 'Ada', company: { name: 'Acme' } });
  await db.close();
  return file;
}

/** The CLI's MCP server in a child process, spoken to over stdio */
class Client {
  private proc: ChildProcessWithoutNullStreams;
  private lines: string[] = [];
  private waiting: ((line: string) => void)[] = [];
  stderr = '';
  exit: Promise<number | null>;
  private nextId = 1;

  constructor(args: string[], env: NodeJS.ProcessEnv = {}) {
    this.proc = spawn(process.execPath, ['--import', 'tsx', CLI, 'mcp', ...args], { env: { ...process.env, NODE_ENV: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const w = this.waiting.shift();
        if (w) w(line);
        else this.lines.push(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (c: string) => (this.stderr += c));
    this.exit = new Promise(resolve => this.proc.on('exit', code => resolve(code)));
  }

  /** The next line on stdout, parsed (every line must be a JSON-RPC message) */
  next(ms = 20_000): Promise<any> {
    const line = this.lines.shift();
    const parse = (l: string) => {
      const msg = JSON.parse(l);
      assert.strictEqual(msg.jsonrpc, '2.0', `not a protocol message on stdout: ${l}`);
      return msg;
    };
    if (line !== undefined) return Promise.resolve(parse(line));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer; stderr: ${this.stderr}`)), ms);
      this.waiting.push(l => {
        clearTimeout(timer);
        try {
          resolve(parse(l));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  send(msg: unknown): void {
    this.proc.stdin.write(typeof msg === 'string' ? msg + '\n' : JSON.stringify(msg) + '\n');
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    this.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    const answer = await this.next();
    assert.strictEqual(answer.id, id);
    return answer;
  }

  async close(): Promise<number | null> {
    this.proc.stdin.end();
    return this.exit;
  }
}

describe('MCP over stdio (child process)', () => {
  test('full handshake, tools, resources; stdout carries protocol messages only; read-only', async () => {
    const file = await makeDb();
    const c = new Client([file]);
    try {
      const init = await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      assert.strictEqual(init.result.protocolVersion, '2024-11-05', 'an older client version is accepted');
      assert.strictEqual(init.result.serverInfo.name, 'antopus');
      assert.ok(init.result.capabilities.tools && init.result.capabilities.resources);
      c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const ping = await c.request('ping');
      assert.deepStrictEqual(ping.result, {});
      const list = await c.request('tools/list');
      const names = list.result.tools.map((t: any) => t.name);
      assert.deepStrictEqual(names, ['describe_schema', 'find', 'get', 'search', 'sql_query', 'graph_find', 'graph_neighbours']);
      assert.ok(list.result.tools.every((t: any) => t.inputSchema?.type === 'object' && typeof t.description === 'string'));
      const found = await c.request('tools/call', { name: 'find', arguments: { table: 'User' } });
      assert.strictEqual(found.result.isError, false);
      assert.strictEqual(found.result.structuredContent.rows.length, 2);
      assert.ok(!found.result.content[0].text.includes('$scrypt$'), 'a password hash went out');
      assert.ok(!found.result.content[0].text.includes('pw-secret'));
      const write = await c.request('tools/call', { name: 'add', arguments: { table: 'User', data: { email: 'x@x' } } });
      assert.strictEqual(write.result.isError, true);
      assert.match(write.result.content[0].text, /read-only/);
      const sql = await c.request('tools/call', { name: 'sql_query', arguments: { sql: 'DELETE FROM User' } });
      assert.strictEqual(sql.result.isError, true);
      const resources = await c.request('resources/list');
      assert.strictEqual(resources.result.resources[0].uri, 'antopus://schema');
      const schema = await c.request('resources/read', { uri: 'antopus://schema' });
      assert.ok(JSON.parse(schema.result.contents[0].text).tables.some((t: any) => t.name === 'User'));
      const unknown = await c.request('no/such/method');
      assert.strictEqual(unknown.error.code, -32601);
      const badTool = await c.request('tools/call', { name: 'nope', arguments: {} });
      assert.strictEqual(badTool.error.code, -32602);
      c.send('this is not json');
      assert.strictEqual((await c.next()).error.code, -32700);
      c.send([{ jsonrpc: '2.0', id: 99, method: 'ping' }]);
      assert.strictEqual((await c.next()).error.code, -32600);
      // A newer protocol version than we know gets ours
      const again = await c.request('initialize', { protocolVersion: '2099-01-01' });
      assert.strictEqual(again.result.protocolVersion, MCP_PROTOCOL_VERSION);
    } finally {
      assert.strictEqual(await c.close(), 0, c.stderr);
    }
  });

  test('--write enables the write tools; --labels limits the graph', async () => {
    const file = await makeDb();
    const c = new Client([file, '--write', '--labels', 'Person']);
    try {
      await c.request('initialize', { protocolVersion: MCP_PROTOCOL_VERSION });
      const names = (await c.request('tools/list')).result.tools.map((t: any) => t.name);
      assert.ok(names.includes('add') && names.includes('graph_push'));
      const added = await c.request('tools/call', { name: 'graph_push', arguments: { label: 'Person', data: { name: 'Cy' } } });
      assert.strictEqual(added.result.isError, false, JSON.stringify(added));
      const refused = await c.request('tools/call', { name: 'graph_push', arguments: { label: 'company', data: { name: 'X' } } });
      assert.strictEqual(refused.result.isError, true);
      const graph = await c.request('tools/call', { name: 'graph_find', arguments: {} });
      assert.deepStrictEqual(graph.result.structuredContent.rows.map((r: any) => r.$label), ['Person', 'Person']);
    } finally {
      await c.close();
    }
    const db = new Antopus(file);
    assert.deepStrictEqual((await db.graph.find({ labels: 'Person' })).map(r => r.name), ['Ada', 'Cy']);
    await db.close();
  });

  test('refuses to start with NODE_ENV=production unless --allow-production', async () => {
    const file = await makeDb();
    const c = new Client([file], { NODE_ENV: 'production' });
    assert.strictEqual(await c.exit, 1);
    assert.match(c.stderr, /NODE_ENV=production/);
    const ok = new Client([file, '--allow-production'], { NODE_ENV: 'production' });
    try {
      assert.ok((await ok.request('ping')).result);
    } finally {
      await ok.close();
    }
    assert.throws(() => checkProduction(false, { NODE_ENV: 'production' }), /--allow-production/);
    checkProduction(true, { NODE_ENV: 'production' });
  });

  test('an encrypted database needs the key: --key or ANTOPUS_KEY', async () => {
    const key = 'mcp test passphrase';
    const file = await makeDb(key);
    const none = new Client([file]);
    assert.strictEqual(await none.exit, 1);
    assert.match(none.stderr, /encrypted/);
    const withEnv = new Client([file], { ANTOPUS_KEY: key });
    try {
      const res = await withEnv.request('tools/call', { name: 'find', arguments: { table: 'User' } });
      assert.strictEqual(res.result.structuredContent.rows.length, 2);
    } finally {
      await withEnv.close();
    }
  });
});

describe('MCP over HTTP', () => {
  const TOKEN = 'a-long-enough-test-token-123';

  test('token required (constant-time compare), body cap, origin check, localhost bind', async () => {
    const db = new Antopus(':memory:');
    await assert.rejects(serveHttp(db, { token: 'short' }), /at least 16/);
    const srv = await serveHttp(db, { token: TOKEN });
    try {
      assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const post = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
      const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
      assert.strictEqual(init.status, 200);
      assert.ok(init.headers.get('mcp-session-id'));
      assert.strictEqual((await init.json()).result.protocolVersion, '2025-03-26');
      assert.strictEqual((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
      const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
      assert.ok(list.result.tools.length >= 7);
      assert.strictEqual((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { authorization: 'Bearer wrong-token-wrong-token' })).status, 401);
      assert.strictEqual((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { authorization: '' })).status, 401);
      assert.strictEqual((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { origin: 'https://evil.example' })).status, 403);
      assert.strictEqual((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { origin: 'http://localhost:3000' })).status, 200);
      assert.strictEqual((await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { 'content-type': 'text/plain' })).status, 415);
      assert.strictEqual((await post('{broken')).status, 400);
      const big = await post({ jsonrpc: '2.0', id: 4, method: 'ping', params: { pad: 'x'.repeat(2 * 1024 * 1024) } }).catch(() => null);
      assert.ok(big === null || big.status === 413);
      assert.strictEqual((await fetch(srv.url, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
      const write = await (await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'graph_push', arguments: { label: 'X', data: { a: 1 } } } })).json();
      assert.strictEqual(write.result.isError, true);
    } finally {
      await srv.close();
      await db.close();
    }
  });

  test('the protocol object: notifications get no answer, responses from the client are ignored', async () => {
    const db = new Antopus(':memory:');
    const s = new McpServer(db);
    assert.strictEqual(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.strictEqual(await s.handle({ jsonrpc: '2.0', id: 7, result: {} }), null);
    assert.strictEqual(((await s.handle({ jsonrpc: '1.0', id: 1, method: 'ping' })) as any).error.code, -32600);
    assert.strictEqual(((await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: [] })) as any).error.code, -32602);
    await db.close();
  });
});

describe('MCP config files', () => {
  function project(): string {
    const dir = fs.mkdtempSync(path.join(tmp, 'proj-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p"}');
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
    return dir;
  }

  test('writes .mcp.json, .cursor/mcp.json and .vscode/mcp.json in the project root, keeping other servers; idempotent', () => {
    const root = project();
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other-server' } }, extra: true }, null, 2));
    fs.mkdirSync(path.join(root, '.vscode'));
    fs.writeFileSync(path.join(root, '.vscode', 'mcp.json'), JSON.stringify({ servers: { github: { type: 'http', url: 'https://x' } }, inputs: [] }));
    const cwd = path.join(root, 'src', 'deep');
    assert.strictEqual(findProjectRoot(cwd), root);
    const first = installMcpConfig({ dbPath: 'data/app.arifdb', cwd, env: {} });
    assert.deepStrictEqual(first.map(r => r.status), ['updated', 'created', 'updated']);
    const claude = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'));
    assert.deepStrictEqual(claude.mcpServers.other, { command: 'other-server' });
    assert.strictEqual(claude.extra, true);
    assert.deepStrictEqual(claude.mcpServers.antopus, { command: 'npx', args: ['antopus', 'mcp', 'src/deep/data/app.arifdb'] });
    const vscode = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8'));
    assert.deepStrictEqual(vscode.servers.github, { type: 'http', url: 'https://x' });
    assert.deepStrictEqual(vscode.servers.antopus, { type: 'stdio', command: 'npx', args: ['antopus', 'mcp', 'src/deep/data/app.arifdb'] });
    const cursor = JSON.parse(fs.readFileSync(path.join(root, '.cursor', 'mcp.json'), 'utf8'));
    assert.ok(cursor.mcpServers.antopus);
    const mtime = fs.statSync(path.join(root, '.mcp.json')).mtimeMs;
    const second = installMcpConfig({ dbPath: 'data/app.arifdb', cwd, env: {} });
    assert.deepStrictEqual(second.map(r => r.status), ['unchanged', 'unchanged', 'unchanged']);
    assert.strictEqual(fs.statSync(path.join(root, '.mcp.json')).mtimeMs, mtime);
    // 'write' updates only our entry
    const third = installMcpConfig({ dbPath: 'data/app.arifdb', cwd, env: {}, write: true });
    assert.deepStrictEqual(third.map(r => r.status), ['updated', 'updated', 'updated']);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers.antopus.args, ['antopus', 'mcp', 'src/deep/data/app.arifdb', '--write']);
    // Never a key in these files
    for (const f of ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json']) assert.ok(!/key/i.test(fs.readFileSync(path.join(root, f), 'utf8').replace(/"antopus"/g, '')));
  });

  test('files that are not plain JSON are left alone; production and memory databases are skipped; no project root', () => {
    const root = project();
    fs.mkdirSync(path.join(root, '.vscode'));
    const jsonc = '{\n  // my servers\n  "servers": {}\n}\n';
    fs.writeFileSync(path.join(root, '.vscode', 'mcp.json'), jsonc);
    const res = installMcpConfig({ dbPath: 'a.arifdb', cwd: root, env: {} });
    assert.strictEqual(res[2].status, 'skipped');
    assert.match(res[2].reason!, /not plain JSON/);
    assert.strictEqual(fs.readFileSync(path.join(root, '.vscode', 'mcp.json'), 'utf8'), jsonc);
    assert.deepStrictEqual(installMcpConfig({ dbPath: 'a.arifdb', cwd: root, env: { NODE_ENV: 'production' } }).map(r => r.status), ['skipped']);
    assert.deepStrictEqual(installMcpConfig({ dbPath: ':memory:', cwd: root, env: {} }).map(r => r.status), ['skipped']);
    const lonely = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-noproj-'));
    try {
      if (findProjectRoot(lonely) === null) assert.match(installMcpConfig({ dbPath: 'a.arifdb', cwd: lonely, env: {} })[0].reason!, /no package.json/);
    } finally {
      fs.rmSync(lonely, { recursive: true, force: true });
    }
    fs.writeFileSync(path.join(root, 'bad.json'), '{"mcpServers": []}');
    assert.strictEqual(mergeServer(path.join(root, 'bad.json'), 'mcpServers', {}).status, 'skipped');
  });

  test('Claude Desktop: the config path per platform; written only where the app keeps its folder', () => {
    assert.strictEqual(claudeDesktopConfigPath('darwin', {}, '/Users/a'), path.join('/Users/a', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
    assert.strictEqual(claudeDesktopConfigPath('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a'), path.join('C:\\Users\\a\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));
    assert.strictEqual(claudeDesktopConfigPath('linux', {}, '/home/a'), path.join('/home/a', '.config', 'Claude', 'claude_desktop_config.json'));
    const root = project();
    const desktop = path.join(root, 'desktop', 'Claude', 'claude_desktop_config.json');
    let res = installMcpConfig({ dbPath: 'x.arifdb', cwd: root, env: {}, desktop: true, desktopConfig: desktop });
    assert.strictEqual(res[3].status, 'skipped');
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    fs.writeFileSync(desktop, JSON.stringify({ mcpServers: { fs: { command: 'fs-server' } }, globalShortcut: 'x' }));
    res = installMcpConfig({ dbPath: 'x.arifdb', cwd: root, env: {}, desktop: true, desktopConfig: desktop });
    assert.strictEqual(res[3].status, 'updated');
    const cfg = JSON.parse(fs.readFileSync(desktop, 'utf8'));
    assert.deepStrictEqual(cfg.mcpServers.fs, { command: 'fs-server' });
    assert.strictEqual(cfg.globalShortcut, 'x');
    assert.deepStrictEqual(cfg.mcpServers.antopus, { command: 'npx', args: ['-y', '@bigsur/antopus', 'mcp', path.join(root, 'x.arifdb')] });
  });

  test("antopus(file, schema, { mcp: true }) writes the project's config files", async () => {
    const root = project();
    const before = process.cwd();
    const env = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    process.chdir(root);
    try {
      const db = antopus(path.join(root, 'app.arifdb'), {}, { mcp: 'write' });
      await db.ready;
      const file = path.join(root, '.mcp.json');
      for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 20));
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.antopus.args, ['antopus', 'mcp', 'app.arifdb', '--write']);
      await db.close();
      assert.throws(() => antopus(':memory:', {}, { mcp: 'yes' as any }), /mcp option/);
    } finally {
      process.chdir(before);
      if (env !== undefined) process.env.NODE_ENV = env;
    }
  });
});
