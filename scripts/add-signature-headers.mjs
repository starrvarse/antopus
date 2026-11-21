// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Puts the signature line at the top of every source file under src/ (.ts, .mts, .mjs, .js)
 * that does not start with it yet. Nothing else in the file changes: the line is added above
 * the first line (below a "#!" line, which the operating system needs to stay first).
 *
 *   node scripts/add-signature-headers.mjs           add where missing
 *   node scripts/add-signature-headers.mjs --check   only list the files without it (exit 1)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HEADER = '// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = /\.(ts|mts|cts|mjs|cjs|js)$/;

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && SOURCE.test(entry.name)) yield full;
  }
}

/** The text with the header added, or null when it already has it */
export function withHeader(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const first = lines[0]?.startsWith('#!') ? 1 : 0;
  if (lines[first] === HEADER) return null;
  lines.splice(first, 0, HEADER);
  return lines.join(eol);
}

function main() {
  const check = process.argv.includes('--check');
  let missing = 0;
  for (const file of walk(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    const next = withHeader(text);
    if (next === null) continue;
    missing++;
    const rel = path.relative(root, file);
    if (check) console.log(`missing: ${rel}`);
    else {
      fs.writeFileSync(file, next);
      console.log(`added: ${rel}`);
    }
  }
  console.log(check ? `${missing} file(s) without the signature line` : `${missing} file(s) changed`);
  if (check && missing > 0) process.exitCode = 1;
}

// Run only as a command, not when a test imports withHeader
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
