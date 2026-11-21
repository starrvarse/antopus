// Runs the suite RUNS times; every engine runs in its own process each time (order rotated per run).
// Prints the medians as a markdown table and writes results/results.json.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { cpus, totalmem, release, platform, availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const RUNS = Number(process.env.RUNS ?? 3);
const engines = ['antopus', 'prisma', 'drizzle'];
const resDir = join(here, 'results');
mkdirSync(resDir, { recursive: true });

const ver = (p) => JSON.parse(readFileSync(join(here, 'node_modules', p, 'package.json'), 'utf8')).version;
const osName = (() => { try { return /PRETTY_NAME="(.*)"/.exec(readFileSync('/etc/os-release', 'utf8'))[1]; } catch { return platform(); } })();
const machine = {
  cpu: cpus()[0]?.model, nproc: availableParallelism(), ramMB: Math.round(totalmem() / 1048576),
  os: `${osName} (${platform()} ${release()})`, node: process.version,
  versions: {
    '@bigsur/antopus': ver('@bigsur/antopus'), prisma: ver('prisma'), '@prisma/client': ver('@prisma/client'),
    '@prisma/adapter-better-sqlite3': ver('@prisma/adapter-better-sqlite3'),
    'better-sqlite3 (Prisma adapter)': ver('@prisma/adapter-better-sqlite3/node_modules/better-sqlite3'),
    'drizzle-orm': ver('drizzle-orm'), 'better-sqlite3 (Drizzle)': ver('better-sqlite3'),
  },
};

const runs = { antopus: [], prisma: [], drizzle: [] };
for (let r = 0; r < RUNS; r++) {
  const order = engines.map((_, i) => engines[(i + r) % engines.length]);
  for (const engine of order) {
    console.error(`run ${r + 1}/${RUNS}: ${engine}`);
    const out = join(resDir, `run${r + 1}-${engine}.json`);
    const p = spawnSync(join(here, 'node_modules/.bin/tsx'), [join(here, 'bench.mjs'), engine, out], { stdio: ['ignore', 'inherit', 'inherit'], cwd: here });
    if (p.status !== 0) { console.error(`${engine} failed (exit ${p.status})`); process.exit(1); }
    runs[engine].push(JSON.parse(readFileSync(out, 'utf8')));
  }
}
rmSync(join(here, 'data'), { recursive: true, force: true });

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const ops = Object.keys(runs.antopus[0].results);
const med = {};
for (const e of engines) {
  med[e] = {};
  for (const op of ops) {
    const ms = median(runs[e].map((x) => x.results[op].ms));
    const n = runs[e][0].results[op].n;
    med[e][op] = { n, ms, opsPerSec: n / (ms / 1000) };
  }
}
const info = Object.fromEntries(engines.map((e) => [e, runs[e][0].info]));
writeFileSync(join(resDir, 'results.json'), JSON.stringify({ date: new Date().toISOString(), machine, info, runs: RUNS, median: med, raw: runs }, null, 2));

const fmt = (x) => x >= 100 ? Math.round(x).toLocaleString('en-US') : x.toFixed(1);
console.log(JSON.stringify(machine, null, 2));
console.log(JSON.stringify(info, null, 2));
console.log(`\n| Operation | n | ${engines.join(' | ')} |\n| :--- | ---: | ---: | ---: | ---: |`);
for (const op of ops) {
  console.log(`| ${op} | ${med.antopus[op].n} | ${engines.map((e) => `${fmt(med[e][op].opsPerSec)} ops/s (${fmt(med[e][op].ms)} ms)`).join(' | ')} |`);
}
