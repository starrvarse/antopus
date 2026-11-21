// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The CommonJS half of the build: every file tsup wrote (entry points and chunks, already split
 * and minified) is turned into CommonJS under dist/cjs/, keeping file names and folders. So
 * require() users get the same layout as import() users: one copy of each module, and the
 * Studio / AI engine / MCP chunks are only require()d the first time they are used (esbuild
 * turns each import() into a require() inside a promise). dist/cjs/package.json says
 * "type": "commonjs", so the files keep the .js extension and every relative path stays valid.
 * The type files are copied next to them (in that folder TypeScript reads them as CommonJS).
 *
 * Source maps: each file's map is passed in, so the CJS maps still point at src/.
 */
import { transform } from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The signature line on top of every built file (tsup puts it on the ESM files) */
const BANNER = '// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';

const dist = path.resolve(process.argv[2] ?? 'dist');
const out = path.join(dist, 'cjs');
fs.rmSync(out, { recursive: true, force: true });

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (p !== out) yield* walk(p);
    } else yield p;
  }
}

let files = 0;
for (const file of walk(dist)) {
  const rel = path.relative(dist, file);
  const target = path.join(out, rel);
  if (rel.endsWith('.d.ts')) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    continue;
  }
  if (!rel.endsWith('.js')) continue;
  let code = fs.readFileSync(file, 'utf8');
  const shebang = code.startsWith('#!') ? code.slice(0, code.indexOf('\n') + 1) : '';
  if (shebang) code = code.slice(shebang.length);
  const mapFile = `${file}.map`;
  // The ESM file's own map goes in inline, so esbuild maps the CJS output back to src/
  code = code.replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, '');
  if (fs.existsSync(mapFile)) code += `\n//# sourceMappingURL=data:application/json;base64,${fs.readFileSync(mapFile).toString('base64')}`;
  const result = await transform(code, {
    format: 'cjs',
    loader: 'js',
    platform: 'node',
    target: 'node20',
    minify: true,
    keepNames: true,
    sourcemap: 'external',
    sourcefile: path.basename(file),
    // import('./chunk.js') becomes Promise.resolve().then(() => require('./chunk.js'))
    supported: { 'dynamic-import': false },
    // Minifying drops the ESM file's banner comment; esbuild adds this one back afterwards
    // (and shifts the source map by its line)
    banner: BANNER,
  });
  // Every import() of the bundle loads a chunk by a literal path; none may be left
  if (/(?<![\w$.])import\(\s*["'`]\.{1,2}\//.test(result.code)) {
    throw new Error(`build-cjs: ${rel} still has an import() after the CommonJS conversion`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${shebang}${result.code}//# sourceMappingURL=${path.basename(target)}.map\n`, { mode: shebang ? 0o755 : 0o644 });
  const map = JSON.parse(result.map);
  map.file = path.basename(target);
  // Paths in the map are relative to the map's folder, one level deeper than the ESM file's
  map.sources = map.sources.map(s => (s.startsWith('.') ? path.posix.join('..', s) : s));
  fs.writeFileSync(`${target}.map`, JSON.stringify(map));
  files++;
}
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n');
console.log(`CJS  ${files} files in ${path.relative(process.cwd(), out)}/`);
