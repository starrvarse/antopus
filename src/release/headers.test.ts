// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Every source file carries the signature line as its first line (scripts/add-signature-headers.mjs
 * adds it), and the build puts the same line on top of every built file (tsup banner, kept by
 * the CommonJS conversion). This test fails when a file is added without it.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SIGNATURE } from '../identity.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEADER = '// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(full));
    else if (/\.(ts|mts|cts|mjs|cjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** The first line, or the second when the first is a "#!" line (which must stay first) */
function headerLine(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines[0].startsWith('#!') ? lines[1] : lines[0];
}

describe('signature headers', () => {
  test('the header is the signature', () => {
    assert.strictEqual(HEADER, `// ${SIGNATURE}`);
  });

  test('every file under src/ starts with the signature line', () => {
    const files = sources(path.join(root, 'src'));
    assert.ok(files.length > 100, `found only ${files.length} source files`);
    const missing = files.filter(f => headerLine(fs.readFileSync(f, 'utf8')) !== HEADER).map(f => path.relative(root, f));
    assert.deepStrictEqual(missing, [], `run node scripts/add-signature-headers.mjs; files without the signature line:\n${missing.join('\n')}`);
  });

  test('only the command line file has a "#!" line, and its header is right below it', () => {
    const withShebang = sources(path.join(root, 'src')).filter(f => fs.readFileSync(f, 'utf8').startsWith('#!'));
    assert.deepStrictEqual(withShebang.map(f => path.relative(root, f)), [path.join('src', 'cli.ts')]);
  });

  test('the build scripts carry it too', () => {
    for (const file of ['scripts/build-cjs.mjs', 'scripts/sign-release.mjs', 'scripts/add-signature-headers.mjs', 'tsup.config.ts']) {
      assert.strictEqual(headerLine(fs.readFileSync(path.join(root, file), 'utf8')), HEADER, file);
    }
  });

  test('the header script adds the line without touching any other line', async () => {
    const { withHeader } = (await import(pathToFileURL(path.join(root, 'scripts', 'add-signature-headers.mjs')).href)) as { withHeader: (t: string) => string | null };
    assert.strictEqual(withHeader(`${HEADER}\nconst a = 1;\n`), null);
    assert.strictEqual(withHeader('// a comment\nconst a = 1;\n'), `${HEADER}\n// a comment\nconst a = 1;\n`);
    assert.strictEqual(withHeader('#!/usr/bin/env node\nrun();\n'), `#!/usr/bin/env node\n${HEADER}\nrun();\n`);
    assert.strictEqual(withHeader('a();\r\nb();\r\n'), `${HEADER}\r\na();\r\nb();\r\n`);
  });

  test('every built file starts with the banner (when dist/ is built)', t => {
    const dist = path.join(root, 'dist');
    if (!fs.existsSync(path.join(dist, 'index.js'))) return t.skip('dist/ is not built');
    const built = sources(dist).filter(f => /\.(js|cjs|mjs)$/.test(f));
    assert.ok(built.length > 10);
    const missing = built.filter(f => headerLine(fs.readFileSync(f, 'utf8')) !== HEADER).map(f => path.relative(root, f));
    assert.deepStrictEqual(missing, [], `built files without the banner:\n${missing.join('\n')}`);
  });
});
