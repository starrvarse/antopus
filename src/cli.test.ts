// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The command line, each command in a child process on temp files: help, about, check,
 * backup, restore, upgrade, encrypt, decrypt, compact, verify, and the studio refusals.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, inspectFile, VERSION } from './index.js';

const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const KEY = 'cli test passphrase, long enough';
const SIG = 'Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';

let dir: string;
const f = (name: string) => path.join(dir, name);

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', cli, ...args], { cwd: path.dirname(path.dirname(cli)), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ANTOPUS_KEY: '', ANTOPUS_HOME: path.join(dir, 'home'), ...env } });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    proc.on('error', reject);
    proc.on('exit', code => resolve({ code, out, err }));
    setTimeout(() => proc.kill('SIGKILL'), 60_000).unref();
  });
}

async function makeDb(file: string, key?: string, rows = 20): Promise<void> {
  const db = new Antopus({ path: file, sweepInterval: 0, ...(key ? { encryptionKey: key } : {}) });
  await db.exec('CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT, city TEXT)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_city ON customers (city)');
  for (let i = 0; i < rows; i++) await db.run('INSERT INTO customers (name, city) VALUES (?, ?)', [`Customer ${i}`, i % 2 ? 'Pune' : 'Kochi']);
  await db.close();
}

async function count(file: string, key?: string): Promise<number> {
  const db = new Antopus({ path: file, sweepInterval: 0, ...(key ? { encryptionKey: key } : {}) });
  try {
    return Number((await db.query('SELECT COUNT(*) AS n FROM customers')).rows[0].n);
  } finally {
    await db.close();
  }
}

describe('npx antopus (CLI)', () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-cli-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('--help lists every command; each command has its own help; --version', async () => {
    const main = await run(['--help']);
    assert.equal(main.code, 0);
    for (const c of ['studio', 'mcp', 'check', 'backup', 'restore', 'upgrade', 'encrypt', 'decrypt', 'compact', 'verify', 'about']) assert.match(main.out, new RegExp(`^  ${c}\\b`, 'm'), c);
    assert.ok(main.out.includes(SIG));
    assert.match(main.out, /ANTOPUS_KEY/);
    for (const c of ['check', 'backup', 'restore', 'upgrade', 'encrypt', 'decrypt', 'verify', 'about', 'studio', 'compact']) {
      const h = await run([c, '--help']);
      assert.equal(h.code, 0, c);
      assert.match(h.out, new RegExp(`Usage: npx antopus ${c}`), c);
    }
    assert.match((await run(['help', 'encrypt'])).out, /--auto-key/);
    const v = await run(['--version']);
    assert.equal(v.out.trim(), VERSION);
  });

  test('wrong usage: unknown options and missing arguments are refused with exit 1 and no stack trace', async () => {
    for (const args of [['check'], ['check', 'a', 'b'], ['check', f('x.arifdb'), '--bogus'], ['backup', f('x.arifdb')], ['about', '--json=1'], ['studio', '--port', 'abc'], ['studio', '--port', '70000'], ['restore', 'only-one']]) {
      const r = await run(args);
      assert.equal(r.code, 1, args.join(' ') + r.out);
      assert.match(r.err, /^Antopus: /, args.join(' '));
      assert.ok(!r.err.includes('    at '), 'no stack trace: ' + r.err);
    }
    const missing = await run(['check', f('nope.arifdb')]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /does not exist/);
  });

  test('about: the build, and a file read from its header without opening it', async () => {
    await makeDb(f('about.arifdb'));
    const plain = await run(['about']);
    assert.equal(plain.code, 0);
    assert.ok(plain.out.includes(SIG));
    assert.match(plain.out, new RegExp(`Antopus ${VERSION.replace(/\./g, '\\.')} \\(writes file format 2`));
    const json = JSON.parse((await run(['about', f('about.arifdb'), '--json'])).out);
    assert.equal(json.signature, SIG);
    assert.equal(json.file.format, 2);
    assert.equal(json.file.encrypted, false);
    fs.writeFileSync(f('notes.txt'), 'hello, not a database');
    assert.match((await run(['about', f('notes.txt')])).out, /not an Antopus database/);
    fs.copyFileSync(fixture('v1-basic.fixture'), f('old.db'));
    assert.match((await run(['about', f('old.db')])).out, /format 1 \(npx antopus upgrade\)/);
    assert.equal(inspectFile(f('old.db')).state, 'v1', 'about did not upgrade the file');
  });

  test('check: healthy (exit 0), damaged (exit 2), encrypted needs the right key', async () => {
    await makeDb(f('check.arifdb'), undefined, 200);
    const ok = await run(['check', f('check.arifdb')]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /OK: no problems found/);
    const json = JSON.parse((await run(['check', f('check.arifdb'), '--json'])).out);
    assert.equal(json.ok, true);
    assert.equal(json.stats.rows >= 200, true);
    // Damage a page in the middle of the file
    const bytes = fs.readFileSync(f('check.arifdb'));
    // The start of pages 2 to 4 (page headers of the trees)
    for (let page = 2; page <= 4; page++) for (let i = 0; i < 32; i++) bytes[page * 4096 + i] ^= 0xff;
    fs.writeFileSync(f('damaged.arifdb'), bytes);
    const bad = await run(['check', f('damaged.arifdb')]);
    assert.equal(bad.code, 2, bad.out + bad.err);
    assert.match(bad.out, /problem\(s\)/);

    await makeDb(f('enc-check.arifdb'), KEY);
    const none = await run(['check', f('enc-check.arifdb')]);
    assert.equal(none.code, 1);
    assert.match(none.err, /\[KEY_REQUIRED\]/);
    const wrong = await run(['check', f('enc-check.arifdb'), '--key', 'nope']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /\[WRONG_KEY\]/);
    assert.ok(!wrong.err.includes('nope'), 'the key is not printed');
    const right = await run(['check', f('enc-check.arifdb')], { ANTOPUS_KEY: KEY });
    assert.equal(right.code, 0, right.err);
    assert.match(right.out, /encrypted/);
  });

  test('backup and restore (plain and encrypted), restore refuses to replace without --force', async () => {
    await makeDb(f('live.arifdb'), undefined, 30);
    const b = await run(['backup', f('live.arifdb'), f('backups/live-1.arifdb')]);
    assert.equal(b.code, 0, b.err);
    assert.match(b.out, /Backup written/);
    assert.equal(await count(f('backups/live-1.arifdb')), 30);

    const r = await run(['restore', f('backups/live-1.arifdb'), f('restored.arifdb')]);
    assert.equal(r.code, 0, r.err);
    assert.equal(await count(f('restored.arifdb')), 30);
    const again = await run(['restore', f('backups/live-1.arifdb'), f('restored.arifdb')]);
    assert.equal(again.code, 1);
    assert.match(again.err, /--force/);
    assert.equal((await run(['restore', f('backups/live-1.arifdb'), f('restored.arifdb'), '--force'])).code, 0);
    fs.writeFileSync(f('junk.bin'), Buffer.alloc(8192, 7));
    const junk = await run(['restore', f('junk.bin'), f('restored2.arifdb')]);
    assert.equal(junk.code, 1);
    assert.match(junk.err, /Antopus/);

    await makeDb(f('enc-live.arifdb'), KEY, 10);
    const noKey = await run(['backup', f('enc-live.arifdb'), f('backups/enc.arifdb')]);
    assert.equal(noKey.code, 1);
    assert.match(noKey.err, /\[KEY_REQUIRED\]/);
    const eb = await run(['backup', f('enc-live.arifdb'), f('backups/enc.arifdb'), '--key', KEY]);
    assert.equal(eb.code, 0, eb.err);
    assert.match(eb.out, /encrypted: the same key opens it/);
    assert.equal(inspectFile(f('backups/enc.arifdb')).encrypted, true);
    assert.equal(await count(f('backups/enc.arifdb'), KEY), 10);
  });

  test('upgrade: a 0.2.x file goes to format 2 with a .v1.bak; a v2 file is left alone; other files are refused', async () => {
    fs.copyFileSync(fixture('v1-basic.fixture'), f('legacy.db'));
    const up = await run(['upgrade', f('legacy.db')]);
    assert.equal(up.code, 0, up.err);
    assert.match(up.out, /Upgraded .* from format 1 to format 2/);
    assert.match(up.out, /\.v1\.bak/);
    assert.equal(inspectFile(f('legacy.db')).state, 'v2');
    assert.ok(fs.existsSync(f('legacy.db.v1.bak')));
    const twice = await run(['upgrade', f('legacy.db')]);
    assert.equal(twice.code, 0);
    assert.match(twice.out, /already format 2/);
    const other = await run(['upgrade', f('notes.txt')]);
    assert.equal(other.code, 1);
    assert.match(other.err, /not an Antopus database/);
  });

  test('encrypt and decrypt: key needed, wrong key refused, data kept; --auto-key uses a key file', async () => {
    await makeDb(f('conv.arifdb'), undefined, 12);
    const noKey = await run(['encrypt', f('conv.arifdb')]);
    assert.equal(noKey.code, 1);
    assert.match(noKey.err, /encrypt needs the new key/);
    const both = await run(['encrypt', f('conv.arifdb'), '--auto-key', '--key', KEY]);
    assert.equal(both.code, 1);
    const enc = await run(['encrypt', f('conv.arifdb'), '--key', KEY]);
    assert.equal(enc.code, 0, enc.err);
    assert.equal(inspectFile(f('conv.arifdb')).encrypted, true);
    assert.ok(!fs.readFileSync(f('conv.arifdb')).includes(Buffer.from('Customer 3')), 'no plaintext left in the file');
    assert.equal(await count(f('conv.arifdb'), KEY), 12);
    const twice = await run(['encrypt', f('conv.arifdb'), '--key', KEY]);
    assert.equal(twice.code, 1);
    assert.match(twice.err, /\[ALREADY_ENCRYPTED\]/);

    const decNone = await run(['decrypt', f('conv.arifdb')]);
    assert.equal(decNone.code, 1);
    assert.match(decNone.err, /\[KEY_REQUIRED\]/);
    const decWrong = await run(['decrypt', f('conv.arifdb'), '--key=wrong one']);
    assert.equal(decWrong.code, 1);
    assert.match(decWrong.err, /\[WRONG_KEY\]/);
    assert.equal(inspectFile(f('conv.arifdb')).encrypted, true, 'still encrypted after the wrong key');
    const dec = await run(['decrypt', f('conv.arifdb')], { ANTOPUS_KEY: KEY });
    assert.equal(dec.code, 0, dec.err);
    assert.equal(inspectFile(f('conv.arifdb')).encrypted, false);
    assert.equal(await count(f('conv.arifdb')), 12);
    const plain = await run(['decrypt', f('conv.arifdb')]);
    assert.equal(plain.code, 1);
    assert.match(plain.err, /\[NOT_ENCRYPTED\]/);

    const auto = await run(['encrypt', f('conv.arifdb'), '--auto-key']);
    assert.equal(auto.code, 0, auto.err);
    assert.match(auto.out, /key file/);
    assert.equal(inspectFile(f('conv.arifdb')).encrypted, true);
    // The key file opens it with no key given
    const check = await run(['check', f('conv.arifdb')]);
    assert.equal(check.code, 0, check.err);
  });

  test('compact with a key', async () => {
    await makeDb(f('compact.arifdb'), KEY, 300);
    const none = await run(['compact', f('compact.arifdb')]);
    assert.equal(none.code, 1);
    assert.match(none.err, /\[KEY_REQUIRED\]/);
    const done = await run(['compact', f('compact.arifdb'), '--key', KEY]);
    assert.equal(done.code, 0, done.err);
    assert.match(done.out, /Done: /);
  });

  test('verify: an unsigned build says so (exit 2); a broken signature file is invalid (exit 1)', async () => {
    fs.mkdirSync(f('pkg'), { recursive: true });
    fs.writeFileSync(f('pkg/index.js'), 'export {}');
    const unsigned = await run(['verify', '--dist', f('pkg')]);
    assert.equal(unsigned.code, 2);
    assert.match(unsigned.out, /This build is not signed/);
    const own = await run(['verify']);
    assert.equal(own.code, 2, 'the source tree is not signed');
    assert.match(own.out, /not signed/);
    fs.writeFileSync(f('pkg/SIGNATURE.json'), '{"format":"antopus-release-signature","version":1');
    const broken = await run(['verify', '--dist', f('pkg')]);
    assert.equal(broken.code, 1);
    assert.match(broken.out, /NOT verified/);
    const json = JSON.parse((await run(['verify', '--dist', f('pkg'), '--json'])).out);
    assert.equal(json.status, 'invalid');
  });

  test('studio: refuses a file that is not a database and a wrong key, without starting', async () => {
    const notDb = await run(['studio', f('notes.txt'), '--port', '0']);
    assert.equal(notDb.code, 1);
    assert.match(notDb.err, /not an Antopus database/);
    await makeDb(f('studio-enc.arifdb'), KEY, 1);
    const wrong = await run(['studio', f('studio-enc.arifdb'), '--port', '0', '--key', 'nope']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /\[WRONG_KEY\]/);
  });
});
