// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus } from '../index.js';

const child = fileURLToPath(new URL('./graph.child.ts', import.meta.url));

function runChild(file: string, mode: string, arg = ''): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => (stderr += d));
    proc.on('error', reject);
    proc.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child exited with ${code}: ${stderr}`))));
  });
}

/** Run the child until it prints `signal`, then kill it hard (no cleanup of any kind) */
function killChildAt(file: string, mode: string, arg: string, signal: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let stderr = '';
    proc.stdout.on('data', d => {
      out += d;
      if (out.includes(signal)) proc.kill('SIGKILL');
    });
    proc.stderr.on('data', d => (stderr += d));
    proc.on('error', reject);
    proc.on('exit', (code, sig) => (sig === 'SIGKILL' ? resolve() : reject(new Error(`child ended with ${code ?? sig} before "${signal}": ${stderr}`))));
  });
}

/** Counts kept by the graph agree with the records and relationships actually there */
async function assertConsistent(db: Antopus): Promise<void> {
  for (const { label, count } of await db.graph.labels()) {
    assert.strictEqual((await db.graph.find({ labels: label })).length, count, `label ${label}`);
  }
  const recs = await db.graph.find();
  assert.strictEqual(recs.length, (await db.graph.labels()).reduce((s, l) => s + l.count, 0));
  for (const p of await db.graph.properties()) {
    const having = await db.graph.find({ labels: p.label, where: { [p.name]: { not: null } } });
    assert.ok(having.length >= p.count, `property ${p.label}.${p.name}`);
  }
  const dump = await db.graph.export();
  const rel = new Map<string, number>();
  const labelOf = new Map(dump.records.map(r => [r.id, r.label]));
  for (const e of dump.edges) {
    const k = `${e.type}|${labelOf.get(e.from)}|${labelOf.get(e.to)}`;
    rel.set(k, (rel.get(k) ?? 0) + 1);
  }
  assert.deepStrictEqual(
    (await db.graph.relations()).map(r => `${r.type}|${r.from}|${r.to}:${r.count}`),
    [...rel].map(([k, n]) => `${k}:${n}`).sort()
  );
}

describe('graph: several processes and crashes', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-graph-mp-'));
    file = path.join(dir, 'g.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('two processes push and link into the same graph at the same time', async () => {
    const db = new Antopus(file);
    const tag = await db.graph.push('Tag', { name: 'shared' });
    const childDone = runChild(file, 'push', '150');
    for (let i = 0; i < 150; i++) {
      const p = (await db.graph.push('Person', { who: 'parent', i, company: { name: `c${i % 5}` } })) as any;
      await db.graph.link(p.$id, tag.$id, 'TAGGED');
    }
    await childDone;
    const byWho = await db.graph.find({ labels: 'Person', aggregate: { n: 'count' }, groupBy: 'who', orderBy: 'who' });
    assert.deepStrictEqual(byWho, [{ who: 'child', n: 150 }, { who: 'parent', n: 150 }]);
    const all = await db.graph.find({ labels: 'Person' });
    assert.strictEqual(new Set(all.map(r => r.$id)).size, 300, 'no id was handed out twice');
    assert.strictEqual((await db.graph.neighbours(tag.$id, { type: 'TAGGED' })).length, 300);
    assert.strictEqual((await db.graph.find({ labels: 'Person', where: { who: 'child', company: { name: 'c3' } } })).length, 30);
    assert.deepStrictEqual(await db.graph.properties('Person'), [
      { label: 'Person', name: 'i', type: 'number', count: 300 },
      { label: 'Person', name: 'who', type: 'string', count: 300 },
    ]);
    await assertConsistent(db);
    await db.close();
    const again = new Antopus(file);
    await assertConsistent(again);
    await again.close();
  });

  test('a process killed in the middle of a push leaves nothing of it', async () => {
    const db = new Antopus(file);
    await db.graph.push('Before', { x: 1, kid: { y: 2 } });
    await db.close();
    await killChildAt(file, 'crash-mid', '3000', 'mid');
    const again = new Antopus(file);
    assert.deepStrictEqual((await again.graph.labels()).map(l => l.label), ['Before', 'kid']);
    assert.deepStrictEqual(await again.graph.find({ where: { i: 1 } }), []);
    assert.deepStrictEqual((await again.graph.properties()).map(p => p.label), ['Before', 'kid']);
    await assertConsistent(again);
    // And the graph goes on from there
    const r = await again.graph.push('Crash', { i: 1 });
    assert.deepStrictEqual((await again.graph.find({ where: { i: 1 } })).map(x => x.$id), [r.$id]);
    await assertConsistent(again);
    await again.close();
  });

  test('a process killed after the push but before its commit leaves nothing of it', async () => {
    await killChildAt(file, 'crash-before-commit', '', 'pushed');
    const db = new Antopus(file);
    assert.deepStrictEqual(await db.graph.labels(), []);
    await db.graph.push('After', { ok: true });
    await assertConsistent(db);
    await db.close();
  });
});
