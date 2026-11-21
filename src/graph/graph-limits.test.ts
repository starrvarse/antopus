// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { Antopus, GraphError } from '../index.js';
import { parseIsoDate } from './values.js';

async function rejects(p: Promise<unknown>, code: string, text: string) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof GraphError, `expected a GraphError, got ${err?.stack ?? err}`);
    assert.strictEqual(err.code, code, err.message);
    assert.ok(err.message.includes(text), `"${err.message}" should mention "${text}"`);
    return true;
  });
}

function nested(depth: number): Record<string, unknown> {
  let doc: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < depth - 1; i++) doc = { v: i, child: doc };
  return doc;
}

describe('graph: hostile input and limits', () => {
  let db: Antopus;
  beforeEach(() => (db = new Antopus(':memory:')));
  afterEach(async () => {
    // Whatever was refused, nothing of it was stored
    assert.strictEqual(({} as any).polluted, undefined, 'Object.prototype was not changed');
    await db.close();
  });
  const empty = async () => assert.deepStrictEqual(await db.graph.labels(), []);

  test('depth: 64 levels by default, configurable, never a stack overflow', async () => {
    await db.graph.push('D', nested(64));
    await rejects(db.graph.push('E', nested(65)), 'LIMIT', 'deeper than 64 levels');
    await rejects(db.graph.push('E', nested(10), { maxDepth: 5 }), 'LIMIT', 'deeper than 5 levels');
    await rejects(db.graph.push('E', nested(200_000), { maxDepth: 1000 }), 'LIMIT', 'deeper than 1000 levels');
    await rejects(db.graph.push('E', nested(3), { maxDepth: 5000 }), 'VALIDATION', 'maxDepth must be at most 1000');
    assert.deepStrictEqual((await db.graph.labels()).map(l => l.label), ['D', 'child']);
  });

  test('records per push: 100 000 by default, configurable', async () => {
    await rejects(db.graph.push('R', Array.from({ length: 100_001 }, () => ({}))), 'LIMIT', 'more than the limit (100000)');
    await rejects(db.graph.push('R', { kids: Array.from({ length: 20 }, (_, i) => ({ i })) }, { maxRecords: 10 }), 'LIMIT', 'more than 10 records');
    await empty();
  });

  test('__proto__, constructor and prototype keys are refused anywhere', async () => {
    for (const json of ['{"__proto__": {"polluted": true}}', '{"a": {"__proto__": {"polluted": true}}}', '{"list": [{"constructor": 1}]}', '{"prototype": "x"}']) {
      await rejects(db.graph.push('P', JSON.parse(json)), 'VALIDATION', 'is not allowed');
    }
    await rejects(db.graph.push('__proto__', { a: 1 }), 'VALIDATION', 'not allowed');
    await rejects(db.graph.push('constructor', { a: 1 }), 'VALIDATION', 'not allowed');
    await rejects(db.graph.find({ where: JSON.parse('{"__proto__": {"polluted": true}}') }), 'VALIDATION', 'is not allowed');
    await rejects(db.graph.find({ where: JSON.parse('{"a": {"$or": [{"constructor": 1}]}}') }), 'VALIDATION', 'is not allowed');
    await rejects(db.graph.find({ aggregate: JSON.parse('{"__proto__": "count"}') }), 'VALIDATION', 'aggregate');
    await rejects(db.graph.find({ aggregate: { n: 'count' }, groupBy: '__proto__' }), 'VALIDATION', 'is not allowed');
    await empty();
  });

  test('cycles in objects are found (not a stack overflow); a shared object becomes two records', async () => {
    const a: any = { name: 'a' };
    a.self = a;
    await rejects(db.graph.push('C', a), 'VALIDATION', 'C.self contains itself');
    const b: any = { name: 'b', list: [{ x: 1 }] };
    b.list[0].back = b;
    await rejects(db.graph.push('C', b), 'VALIDATION', 'C.list[0].back contains itself');
    await empty();
    const shared = { name: 'shared' };
    const r = (await db.graph.push('C', { one: shared, two: shared })) as any;
    assert.notStrictEqual(r.one.$id, r.two.$id);
  });

  test('big values: long text, long lists, many keys, many values', async () => {
    await rejects(db.graph.push('B', { s: 'x'.repeat(1_000_001) }), 'LIMIT', 'B.s: text of 1000001 characters');
    await rejects(db.graph.push('B', { s: 'x'.repeat(100) }, { maxStringLength: 10 }), 'LIMIT', 'longer than the limit (10)');
    await rejects(db.graph.push('B', { list: new Array(100_001).fill(1) }), 'LIMIT', 'B.list: a list of 100001 elements');
    await rejects(db.graph.push('B', { kids: Array.from({ length: 30 }, () => ({})) }, { maxArrayLength: 20 }), 'LIMIT', 'more than the limit (20)');
    const wide: Record<string, number> = {};
    for (let i = 0; i < 10_001; i++) wide[`k${i}`] = i;
    await rejects(db.graph.push('B', wide), 'LIMIT', 'has 10001 keys');
    await rejects(db.graph.push('B', { a: [1, 2, 3], b: [4, 5, 6] }, { maxValues: 5 }), 'LIMIT', 'more than 5 values');
    await rejects(db.graph.push('B', { ['k'.repeat(300)]: 1 }), 'VALIDATION', 'property names must be 1 to 256 characters');
    await empty();
    // Big but allowed values work, and a huge text is indexed by its start only
    const big = 'y'.repeat(200_000);
    const r = await db.graph.push('B', { big, list: new Array(5000).fill(0).map((_, i) => i) });
    assert.strictEqual((await db.graph.find({ where: { big } }))[0].$id, r.$id);
    assert.strictEqual((await db.graph.find({ where: { list: 4999 } }))[0].$id, r.$id);
  });

  test('values that are not JSON are refused with the path named', async () => {
    class Thing {
      x = 1;
    }
    const cases: [unknown, string][] = [
      [{ n: NaN }, 'P.n: NaN is not a finite number'],
      [{ n: Infinity }, 'P.n: Infinity is not a finite number'],
      [{ n: 10n }, 'P.n: bigint values are not supported'],
      [{ f: () => 1 }, 'P.f: a function is not a property value'],
      [{ s: Symbol('s') }, 'P.s: a symbol is not a property value'],
      [{ m: new Map() }, 'P.m: this object is not a property value'],
      [{ t: new Thing() }, 'P.t: this object is not a property value'],
      [{ b: Buffer.from('x') }, 'P.b: this object is not a property value'],
      [{ l: [[1, 2]] }, 'P.l[0]: a list inside a list is not a property value'],
      [{ l: [{ a: 1 }, 2] }, 'P.l[1]: a list mixes objects with other values'],
      [{ d: new Date(NaN) }, 'P.d: invalid Date'],
      [{ $id: 5 }, 'names starting with "$" are reserved'],
      [{ 'a\u0000b': 1 }, 'contains a control character'],
      [{ 'a|b': { x: 1 } }, 'is not allowed (no control characters or "|"'],
    ];
    for (const [doc, text] of cases) await rejects(db.graph.push('P', doc as any), 'VALIDATION', text);
    for (const root of ['text', 5, null, [1, 2], new Map()]) await rejects(db.graph.push('P', root as any), 'VALIDATION', 'plain object');
    await empty();
  });

  test('filters are bounded: depth, number of conditions, list sizes', async () => {
    let deep: any = { v: 1 };
    for (let i = 0; i < 40; i++) deep = { $not: deep };
    await rejects(db.graph.find({ where: deep }), 'LIMIT', 'nested deeper than 32 levels');
    let travs: any = { v: 1 };
    for (let i = 0; i < 40; i++) travs = { L: travs };
    await rejects(db.graph.find({ where: travs }), 'LIMIT', 'nested deeper than 32 levels');
    const many: Record<string, number> = {};
    for (let i = 0; i < 1001; i++) many[`p${i}`] = i;
    await rejects(db.graph.find({ where: many }), 'LIMIT', 'more than 1000 conditions');
    await rejects(db.graph.find({ where: { $or: Array.from({ length: 2000 }, () => ({ a: 1 })) } }), 'LIMIT', 'more than 1000');
    await rejects(db.graph.find({ where: { a: { in: new Array(10_001).fill(1) } } }), 'LIMIT', 'a list of 10001 values');
    await rejects(db.graph.find({ where: { $or: [] } }), 'VALIDATION', 'non-empty list');
    await rejects(db.graph.find({ where: 'x' as any }), 'VALIDATION', 'must be a plain object');
  });

  test('related-record filters stop past maxVisited', async () => {
    await db.graph.push('Hub', { Spoke: Array.from({ length: 300 }, (_, i) => ({ i })) });
    await rejects(db.graph.find({ labels: 'Hub', where: { Spoke: { name: { contains: 'none' } } }, maxVisited: 100 }), 'LIMIT', 'more than 100 related records');
    assert.strictEqual((await db.graph.find({ labels: 'Hub', where: { Spoke: { i: 299 } } })).length, 1);
  });

  test('date detection is linear in the input (no backtracking), and strict', () => {
    const start = performance.now();
    for (let i = 0; i < 100; i++) parseIsoDate('2026-11-21T10:00:00.' + '1'.repeat(10_000));
    parseIsoDate('2'.repeat(1_000_000));
    assert.ok(performance.now() - start < 500);
    assert.strictEqual(parseIsoDate('2026-02-30'), Date.UTC(2026, 2, 2), 'as Date.parse reads it');
    assert.strictEqual(parseIsoDate('2026-13-01'), null);
    assert.strictEqual(parseIsoDate('2026-11-21 10:00'), null);
    assert.strictEqual(parseIsoDate('2026-11-21T10:00'), Date.UTC(2026, 10, 21, 10), 'no zone means UTC');
    assert.strictEqual(parseIsoDate('2026-11-21T10:00+05:30'), Date.UTC(2026, 10, 21, 4, 30));
  });

  test('ids and options from outside are checked', async () => {
    for (const bad of [-1, 1.5, '1', NaN, 2 ** 60, null, {}]) {
      await rejects(db.graph.get(bad as any), 'VALIDATION', 'record id');
    }
    await rejects(db.graph.neighbours(1, { depth: 0 }), 'VALIDATION', 'depth');
    await rejects(db.graph.neighbours(1, { type: '' }), 'VALIDATION', 'relationship type');
    await rejects(db.graph.path(1, 2, { maxDepth: 65 }), 'VALIDATION', 'maxDepth must be at most 64');
    await rejects(db.graph.path(1, 2, { direction: 'sideways' as any }), 'VALIDATION', 'direction');
    await rejects(db.graph.set(1, [] as any), 'VALIDATION', 'plain object');
    await rejects(db.graph.import(JSON.parse('{"format":"antopus-graph","version":1,"records":[{"id":1,"label":"A","data":{"x":{"y":1}}}]}')), 'VALIDATION', 'nested objects');
    await rejects(db.graph.import({ format: 'antopus-graph', version: 1, records: new Array(11).fill({ id: 1, label: 'A' }), edges: [] }, { maxRecords: 10 }), 'LIMIT', '11 records');
  });

  test('fuzz: random documents and filters only ever succeed or fail with a GraphError', async () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
    const keys = ['a', 'b', 'name', 'Tag', '__proto__', 'constructor', '$id', '$or', '$not', '$relation', 'in', 'gt', 'not', 'x|y', '', 'k'.repeat(300), 'with space', '\u0000'];
    const scalars = () => pick<unknown>([1, -0, 2.5, 'text', '2026-11-21', '', null, true, NaN, Infinity, undefined, 10n, () => 1, Symbol('s'), new Date(0), new Date(NaN), [1, 2], [[1]], [], {}, 'x'.repeat(50)]);
    const value = (depth: number): unknown => {
      const r = rand();
      if (depth > 4 || r < 0.5) return scalars();
      if (r < 0.75) {
        const o: Record<string, unknown> = {};
        for (let i = 0, n = Math.floor(rand() * 4); i < n; i++) o[pick(keys)] = value(depth + 1);
        return o;
      }
      return Array.from({ length: Math.floor(rand() * 4) }, () => value(depth + 1));
    };
    let ok = 0;
    for (let i = 0; i < 400; i++) {
      for (const run of [() => db.graph.push(pick(['A', 'B', '$x', 'a|b']), value(0) as any), () => db.graph.find({ labels: pick([undefined, 'A', 'B']), where: value(0) as any })]) {
        try {
          await run();
          ok++;
        } catch (err) {
          assert.ok(err instanceof GraphError, `unexpected error: ${(err as Error)?.stack ?? err}`);
        }
      }
    }
    assert.ok(ok > 20, `some calls succeed (${ok})`);
  });
});
