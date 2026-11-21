// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, GraphError, antopus } from '../index.js';
import type { GraphRecord } from '../index.js';

const strip = (r: GraphRecord | null) => {
  if (!r) return r;
  const { $createdAt, $updatedAt, ...rest } = r;
  assert.strictEqual(typeof $createdAt, 'number');
  assert.strictEqual(typeof $updatedAt, 'number');
  return rest;
};
const ids = (list: { $id: number }[]) => list.map(r => r.$id).sort((a, b) => a - b);

async function rejects(p: Promise<unknown>, code: string, text: string | RegExp) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof GraphError, `expected a GraphError, got ${err}`);
    assert.strictEqual(err.code, code, err.message);
    if (typeof text === 'string') assert.ok(err.message.includes(text), `"${err.message}" should mention "${text}"`);
    else assert.match(err.message, text);
    return true;
  });
}

describe('graph: push', () => {
  let db: Antopus;
  beforeEach(() => (db = new Antopus(':memory:')));
  afterEach(() => db.close());

  test('nested objects become related records; lists of objects become several; values stay values', async () => {
    const ada = (await db.graph.push('Person', {
      name: 'Ada',
      age: 36,
      active: true,
      nothing: null,
      skills: ['math', 'poetry'],
      company: { name: 'Acme', address: { city: 'London' } },
      workHistory: [{ role: 'analyst' }, { role: 'engineer' }],
      skipped: undefined,
    })) as any;
    assert.strictEqual(ada.$label, 'Person');
    assert.deepStrictEqual(Object.keys(ada), ['$id', '$label', 'name', 'age', 'active', 'nothing', 'skills', 'company', 'workHistory', '$createdAt', '$updatedAt']);
    assert.strictEqual(ada.company.$label, 'company');
    assert.strictEqual(ada.company.address.city, 'London');
    assert.strictEqual(ada.workHistory.length, 2);
    const all = [ada.$id, ada.company.$id, ada.company.address.$id, ada.workHistory[0].$id, ada.workHistory[1].$id];
    assert.strictEqual(new Set(all).size, 5);

    assert.deepStrictEqual(strip(await db.graph.get(ada.$id)), { $id: ada.$id, $label: 'Person', name: 'Ada', age: 36, active: true, nothing: null, skills: ['math', 'poetry'] });
    assert.deepStrictEqual(strip(await db.graph.get(ada.company.$id)), { $id: ada.company.$id, $label: 'company', name: 'Acme' });

    // Relationship types are the keys in upper snake case, from parent to child
    const rel = await db.graph.relations();
    assert.deepStrictEqual(rel, [
      { type: 'ADDRESS', from: 'company', to: 'address', count: 1 },
      { type: 'COMPANY', from: 'Person', to: 'company', count: 1 },
      { type: 'WORK_HISTORY', from: 'Person', to: 'workHistory', count: 2 },
    ]);
    const out = await db.graph.neighbours(ada.$id, { direction: 'out' });
    assert.deepStrictEqual(out.map(n => [n.edge.type, n.edge.from, n.edge.to]).sort(), [
      ['COMPANY', ada.$id, ada.company.$id],
      ['WORK_HISTORY', ada.$id, ada.workHistory[0].$id],
      ['WORK_HISTORY', ada.$id, ada.workHistory[1].$id],
    ]);
  });

  test('several pushes at once (also inside one transaction) do not mix up counts or properties', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.graph.push('C', { same: i, kid: { k: i } })));
    await db.transaction(() => Promise.all(Array.from({ length: 20 }, (_, i) => db.graph.push('C', { same: i, other: 'x', kid: { k: i } }))));
    assert.deepStrictEqual(await db.graph.properties(), [
      { label: 'C', name: 'other', type: 'string', count: 20 },
      { label: 'C', name: 'same', type: 'number', count: 40 },
      { label: 'kid', name: 'k', type: 'number', count: 40 },
    ]);
    assert.deepStrictEqual(await db.graph.labels(), [{ label: 'C', count: 40 }, { label: 'kid', count: 40 }]);
    assert.strictEqual((await db.graph.find({ labels: 'C', where: { kid: { k: 7 } } })).length, 2);
  });

  test('relationship types from keys: upper snake case, letters and digits only', async () => {
    const r = (await db.graph.push('K', { workHistory: { a: 1 }, 'home address': { a: 1 }, 'ǰob': { a: 1 }, v2Item: { a: 1 }, '--': { a: 1 } })) as any;
    const types = (await db.graph.neighbours(r.$id)).map(n => n.edge.type).sort();
    assert.deepStrictEqual(types, ['CHILD', 'HOME_ADDRESS', 'J_OB', 'V2_ITEM', 'WORK_HISTORY']);
    for (const t of types) assert.strictEqual((await db.graph.neighbours(r.$id, { type: t })).length, 1);
  });

  test('a list of documents makes several roots; returns a list', async () => {
    const list = await db.graph.push('City', [{ name: 'Pune' }, { name: 'Delhi', zones: [{ n: 1 }] }]);
    assert.ok(Array.isArray(list));
    assert.deepStrictEqual(list.map(c => c.name), ['Pune', 'Delhi']);
    assert.deepStrictEqual(await db.graph.labels(), [
      { label: 'City', count: 2 },
      { label: 'zones', count: 1 },
    ]);
  });

  test('types are inferred: string, number, boolean, datetime, null, lists by element, vectors only when asked', async () => {
    const vec = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
    await db.graph.push('T', {
      s: 'text',
      n: 1.5,
      b: false,
      d: '2026-11-21T10:00:00Z',
      day: '2026-11-21',
      when: new Date(Date.UTC(2020, 0, 2)),
      z: null,
      mixed: ['a', 2, true, null],
      notDate: '2026-13-45',
      nums: vec,
      empty: [],
    });
    await db.graph.push('V', { emb: vec, short: [1, 2, 3] }, { vectors: true });
    const props = await db.graph.properties();
    const types = (label: string) => props.filter(p => p.label === label).map(p => `${p.name}:${p.type}`);
    assert.deepStrictEqual(types('T'), [
      'b:boolean', 'd:datetime', 'day:datetime', 'empty:null', 'mixed:boolean', 'mixed:null', 'mixed:number', 'mixed:string',
      'n:number', 'notDate:string', 'nums:number', 's:string', 'when:datetime', 'z:null',
    ]);
    assert.deepStrictEqual(types('V'), ['emb:vector', 'short:number']);
    // Dates are stored as ISO text
    const t = (await db.graph.find({ labels: 'T' }))[0];
    assert.strictEqual(t.when, '2020-01-02T00:00:00.000Z');
    assert.deepStrictEqual((await db.graph.find({ labels: 'V' }))[0].emb, vec);
  });

  test('records get ids in push order, times are set, counts are kept', async () => {
    const before = Date.now();
    const r = (await db.graph.push('A', { x: 1, kids: [{ y: 1 }, { y: 2 }] })) as any;
    assert.ok(r.$createdAt >= before && r.$updatedAt === r.$createdAt);
    assert.deepStrictEqual([r.$id, r.kids[0].$id, r.kids[1].$id], [r.$id, r.$id + 1, r.$id + 2]);
    assert.deepStrictEqual(await db.graph.properties('kids'), [{ label: 'kids', name: 'y', type: 'number', count: 2 }]);
  });

  test('a failure part-way stores nothing (one transaction)', async () => {
    await db.graph.push('Keep', { k: 1 });
    // The second element is refused after the first has been planned: nothing at all is written
    await rejects(db.graph.push('Bad', [{ ok: 1, child: { a: 1 } }, { bad: () => 1 }] as any), 'VALIDATION', 'function');
    assert.deepStrictEqual(await db.graph.labels(), [{ label: 'Keep', count: 1 }]);
    // A failure while writing (a policy refusing the third record) rolls back the first two
    db.graph.policy('Child', { for: ['INSERT'], using: (_ctx, rec) => rec.n !== 3 });
    await rejects(db.graph.push('Root', { Child: [{ n: 1 }, { n: 2 }, { n: 3 }] }), 'RLS', 'Root.Child[2]');
    assert.deepStrictEqual(await db.graph.labels(), [{ label: 'Keep', count: 1 }]);
    assert.deepStrictEqual(await db.graph.properties(), [{ label: 'Keep', name: 'k', type: 'number', count: 1 }]);
    assert.deepStrictEqual(await db.graph.relations(), []);
    // And the graph keeps working (property ids cached during the failed push are forgotten)
    const ok = (await db.graph.push('Root', { Child: [{ n: 1 }] })) as any;
    assert.deepStrictEqual((await db.graph.find({ labels: 'Child', where: { n: 1 } })).map(r => r.$id), [ok.Child[0].$id]);
  });

  test('inside db.transaction a graph push rolls back with everything else', async () => {
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    await assert.rejects(
      db.transaction(async () => {
        await db.run('INSERT INTO t (id, v) VALUES (1, ?)', ['x']);
        await db.graph.push('P', { name: 'gone', kid: { a: 1 } });
        throw new Error('stop');
      }),
      /stop/
    );
    assert.deepStrictEqual(await db.graph.labels(), []);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM t')).rows[0].n, 0);
    await db.transaction(async () => {
      await db.graph.push('P', { name: 'kept' });
      await db.run('INSERT INTO t (id, v) VALUES (1, ?)', ['x']);
    });
    assert.deepStrictEqual((await db.graph.find({ labels: 'P' })).map(r => r.name), ['kept']);
  });
});

describe('graph: get, set, remove, link, unlink', () => {
  let db: Antopus;
  beforeEach(() => (db = new Antopus(':memory:')));
  afterEach(() => db.close());

  test('get returns null for a missing id; ids are checked', async () => {
    assert.strictEqual(await db.graph.get(99), null);
    await rejects(db.graph.get('1' as any), 'VALIDATION', 'record id');
    await rejects(db.graph.get(0), 'VALIDATION', 'record id');
  });

  test('set changes properties, removes undefined keys, keeps the value index right', async () => {
    const r = await db.graph.push('U', { name: 'Ann', age: 30, tags: ['a', 'b'] });
    const changed = await db.graph.set(r.$id, { age: 31, tags: ['b', 'c'], name: undefined, city: 'Pune' });
    assert.deepStrictEqual(strip(changed), { $id: r.$id, $label: 'U', age: 31, tags: ['b', 'c'], city: 'Pune' });
    assert.ok(changed.$updatedAt >= r.$updatedAt);
    assert.deepStrictEqual(ids(await db.graph.find({ where: { age: 31 } })), [r.$id]);
    assert.deepStrictEqual(await db.graph.find({ where: { age: 30 } }), []);
    assert.deepStrictEqual(await db.graph.find({ where: { tags: 'a' } }), []);
    assert.deepStrictEqual(ids(await db.graph.find({ where: { tags: 'c' } })), [r.$id]);
    assert.deepStrictEqual(await db.graph.find({ where: { name: 'Ann' } }), []);
    assert.deepStrictEqual(
      (await db.graph.properties('U')).map(p => `${p.name}:${p.count}`),
      ['age:1', 'city:1', 'tags:1']
    );
    const replaced = await db.graph.set(r.$id, { only: true }, { replace: true });
    assert.deepStrictEqual(strip(replaced), { $id: r.$id, $label: 'U', only: true });
    assert.deepStrictEqual((await db.graph.properties('U')).map(p => p.name), ['only']);
    await rejects(db.graph.set(r.$id, { kid: { a: 1 } }), 'VALIDATION', 'use push() or link()');
    await rejects(db.graph.set(12345, { a: 1 }), 'NOT_FOUND', 'no record with id 12345');
  });

  test('remove takes the record and all its relationships; cascade takes what is below, but not shared records', async () => {
    const a = (await db.graph.push('Order', { no: 1, lines: [{ sku: 'x' }, { sku: 'y', part: { p: 1 } }], customer: { name: 'C' } })) as any;
    const other = await db.graph.push('Order', { no: 2 });
    // The customer is shared with another order: cascade keeps it
    await db.graph.link(other.$id, a.customer.$id, 'CUSTOMER');
    const plain = await db.graph.remove(other.$id);
    assert.deepStrictEqual(plain, { records: 1, edges: 1 });
    await db.graph.link((await db.graph.push('Order', { no: 3 })).$id, a.customer.$id, 'CUSTOMER');

    const result = await db.graph.remove(a.$id, { cascade: true });
    // order + 2 lines + part; the customer stays (order 3 still points at it)
    assert.deepStrictEqual(result, { records: 4, edges: 4 });
    assert.strictEqual(await db.graph.get(a.$id), null);
    assert.strictEqual(await db.graph.get(a.lines[1].part.$id), null);
    assert.ok(await db.graph.get(a.customer.$id));
    assert.deepStrictEqual((await db.graph.labels()).map(l => `${l.label}:${l.count}`), ['Order:1', 'customer:1']);
    assert.deepStrictEqual(await db.graph.relations(), [{ type: 'CUSTOMER', from: 'Order', to: 'customer', count: 1 }]);
    assert.deepStrictEqual(await db.graph.find({ where: { sku: 'x' } }), []);
    assert.deepStrictEqual((await db.graph.properties()).map(p => p.name).sort(), ['name', 'no']);
  });

  test('cascade over a cycle ends', async () => {
    const r = (await db.graph.push('N', { i: 0, next: { i: 1, next: { i: 2 } } })) as any;
    await db.graph.link(r.next.next.$id, r.$id, 'NEXT');
    // Every record below has an incoming link from inside the removed set only
    assert.deepStrictEqual(await db.graph.remove(r.$id, { cascade: true }), { records: 3, edges: 3 });
    assert.deepStrictEqual(await db.graph.labels(), []);
  });

  test('link is idempotent per (from, to, type) and carries data; unlink by type and direction', async () => {
    const [x, y] = await db.graph.push('P', [{ n: 'x' }, { n: 'y' }]);
    const e1 = await db.graph.link(x.$id, y.$id, 'KNOWS', { since: 2020 });
    assert.deepStrictEqual({ ...e1, id: 0 }, { id: 0, type: 'KNOWS', from: x.$id, to: y.$id, data: { since: 2020 } });
    const e2 = await db.graph.link(x.$id, y.$id, 'KNOWS', { since: 2021 });
    assert.strictEqual(e2.id, e1.id);
    assert.deepStrictEqual(e2.data, { since: 2021 });
    assert.deepStrictEqual((await db.graph.link(x.$id, y.$id, 'KNOWS')).data, { since: 2021 });
    await db.graph.link(y.$id, x.$id, 'KNOWS');
    await db.graph.link(x.$id, y.$id, 'LIKES');
    assert.deepStrictEqual(await db.graph.relations(), [
      { type: 'KNOWS', from: 'P', to: 'P', count: 2 },
      { type: 'LIKES', from: 'P', to: 'P', count: 1 },
    ]);
    assert.strictEqual(await db.graph.unlink(x.$id, y.$id, 'KNOWS', { direction: 'out' }), 1);
    assert.strictEqual(await db.graph.unlink(x.$id, y.$id), 2);
    assert.strictEqual(await db.graph.unlink(x.$id, y.$id), 0);
    assert.deepStrictEqual(await db.graph.relations(), []);
    await rejects(db.graph.link(x.$id, 999, 'KNOWS'), 'NOT_FOUND', 'no record with id 999');
    await rejects(db.graph.link(x.$id, y.$id, 'BAD TYPE'), 'VALIDATION', 'relationship type');
    await rejects(db.graph.link(x.$id, y.$id, 'T', { nested: { a: 1 } }), 'VALIDATION', 'nested objects');
    await rejects(db.graph.link(x.$id, y.$id, 'T', JSON.parse('{"__proto__": 1}')), 'VALIDATION', '__proto__');
  });
});

describe('graph: find', () => {
  let db: Antopus;
  let acme: any;
  let globex: any;
  beforeEach(async () => {
    db = new Antopus(':memory:');
    acme = await db.graph.push('Company', {
      name: 'Acme',
      city: 'Pune',
      Person: [
        { name: 'Ann', role: 'CTO', age: 41, joined: '2019-03-01', tags: ['lead', 'ml'] },
        { name: 'Bob', role: 'Dev', age: 25, joined: '2021-07-15T09:00:00+05:30', tags: ['ml'] },
        { name: 'Cid', role: 'Dev', age: 33, joined: '2023-01-01', tags: [] },
      ],
    });
    globex = await db.graph.push('Company', { name: 'Globex', city: 'Delhi', Person: [{ name: 'Dee', role: 'CTO', age: 50 }, { name: 'Eve', role: 'Dev' }] });
  });
  afterEach(() => db.close());
  const names = (list: GraphRecord[]) => list.map(r => r.name);

  test('plain values, lists (in), null and every operator', async () => {
    const q = async (where: object) => names(await db.graph.find({ labels: 'Person', where: where as any, orderBy: 'name' }));
    assert.deepStrictEqual(await q({ role: 'CTO' }), ['Ann', 'Dee']);
    assert.deepStrictEqual(await q({ role: ['CTO', 'Nope'] }), ['Ann', 'Dee']);
    assert.deepStrictEqual(await q({ age: null }), ['Eve']);
    assert.deepStrictEqual(await q({ age: { equals: 25 } }), ['Bob']);
    assert.deepStrictEqual(await q({ age: { not: 25 } }), ['Ann', 'Cid', 'Dee', 'Eve']);
    assert.deepStrictEqual(await q({ age: { not: null } }), ['Ann', 'Bob', 'Cid', 'Dee']);
    assert.deepStrictEqual(await q({ age: { in: [25, 50] } }), ['Bob', 'Dee']);
    assert.deepStrictEqual(await q({ age: { notIn: [25, 50] } }), ['Ann', 'Cid', 'Eve']);
    assert.deepStrictEqual(await q({ age: { gt: 33 } }), ['Ann', 'Dee']);
    assert.deepStrictEqual(await q({ age: { gte: 33 } }), ['Ann', 'Cid', 'Dee']);
    assert.deepStrictEqual(await q({ age: { lt: 33 } }), ['Bob']);
    assert.deepStrictEqual(await q({ age: { lte: 33, gt: 25 } }), ['Cid']);
    assert.deepStrictEqual(await q({ name: { startsWith: 'D' } }), ['Dee']);
    assert.deepStrictEqual(await q({ name: { endsWith: 'e' } }), ['Dee', 'Eve']);
    assert.deepStrictEqual(await q({ name: { contains: 'i' } }), ['Cid']);
    assert.deepStrictEqual(await q({ tags: { has: 'lead' } }), ['Ann']);
    // A list matches when one element does
    assert.deepStrictEqual(await q({ tags: 'ml' }), ['Ann', 'Bob']);
    assert.deepStrictEqual(await q({ tags: null }), ['Cid', 'Dee', 'Eve']);
    assert.deepStrictEqual(await q({ name: { not: { in: ['Ann', 'Bob'] } } }), ['Cid', 'Dee', 'Eve']);
    assert.deepStrictEqual(await q({ $id: acme.Person[1].$id }), ['Bob']);
    assert.deepStrictEqual(await q({ $id: { in: [acme.Person[0].$id, globex.Person[1].$id] } }), ['Ann', 'Eve']);
  });

  test('dates compare as instants, whatever the zone or form', async () => {
    const q = async (where: object) => names(await db.graph.find({ labels: 'Person', where: where as any, orderBy: 'name' }));
    assert.deepStrictEqual(await q({ joined: { gte: '2021-01-01' } }), ['Bob', 'Cid']);
    assert.deepStrictEqual(await q({ joined: { lt: new Date(Date.UTC(2021, 6, 15, 3, 30)) } }), ['Ann']);
    assert.deepStrictEqual(await q({ joined: '2021-07-15T03:30:00Z' }), ['Bob']);
    assert.deepStrictEqual(await q({ joined: new Date('2019-03-01T00:00:00Z') }), ['Ann']);
    // A date never equals plain text
    assert.deepStrictEqual(await q({ joined: 'soon' }), []);
    assert.deepStrictEqual(await q({ $createdAt: { lte: new Date(Date.now() + 1000) } }), ['Ann', 'Bob', 'Cid', 'Dee', 'Eve']);
    assert.deepStrictEqual(await q({ $createdAt: { gt: '2999-01-01' } }), []);
  });

  test('$and, $or, $not', async () => {
    const q = async (where: object) => names(await db.graph.find({ labels: 'Person', where: where as any, orderBy: 'name' }));
    assert.deepStrictEqual(await q({ $or: [{ role: 'CTO' }, { age: { lt: 30 } }] }), ['Ann', 'Bob', 'Dee']);
    assert.deepStrictEqual(await q({ $and: [{ role: 'Dev' }, { age: { gt: 20 } }] }), ['Bob', 'Cid']);
    assert.deepStrictEqual(await q({ $not: { role: 'Dev' } }), ['Ann', 'Dee']);
    assert.deepStrictEqual(await q({ $not: [{ role: 'Dev' }, { name: 'Ann' }] }), ['Dee']);
    assert.deepStrictEqual(await q({ role: 'Dev', $or: [{ name: 'Eve' }, { $not: { age: { gte: 30 } } }] }), ['Bob', 'Eve']);
  });

  test('conditions on related records, with $relation type and direction', async () => {
    const q = async (where: object, labels: string | undefined = 'Person') => names(await db.graph.find({ labels, where: where as any, orderBy: 'name' }));
    assert.deepStrictEqual(await q({ role: 'CTO', Company: { name: 'Acme' } }), ['Ann']);
    assert.deepStrictEqual(await q({ Company: { city: { in: ['Delhi'] } } }), ['Dee', 'Eve']);
    assert.deepStrictEqual(await q({ Company: {} }), ['Ann', 'Bob', 'Cid', 'Dee', 'Eve']);
    // Push linked Company -> Person with type PERSON
    assert.deepStrictEqual(await q({ Company: { $relation: { type: 'PERSON', direction: 'in' }, name: 'Globex' } }), ['Dee', 'Eve']);
    assert.deepStrictEqual(await q({ Company: { $relation: { type: 'PERSON', direction: 'out' } } }), []);
    assert.deepStrictEqual(await q({ Company: { $relation: { type: 'OTHER' } } }), []);
    // And the other way round: companies with a CTO over 45
    assert.deepStrictEqual(await q({ Person: { role: 'CTO', age: { gt: 45 } } }, 'Company'), ['Globex']);
    assert.deepStrictEqual(await q({ $not: { Person: { age: { lt: 30 } } } }, 'Company'), ['Globex']);
    assert.deepStrictEqual(await q({ $or: [{ Person: { name: 'Eve' } }, { city: 'Pune' }] }, 'Company'), ['Acme', 'Globex']);
  });

  test('traversal at depths 1 to 5, through a cycle', async () => {
    // A chain L0 -> L1 -> L2 -> L3 -> L4 -> L5, closed into a cycle L5 -> L0
    let doc: any = { v: 5 };
    for (let i = 4; i >= 0; i--) doc = { v: i, [`L${i + 1}`]: doc };
    const root = (await db.graph.push('L0', doc)) as any;
    let last = root;
    for (let i = 1; i <= 5; i++) last = last[`L${i}`];
    await db.graph.link(last.$id, root.$id, 'BACK');
    // { L1: { L2: { ... { Lk: { v: k } } } } }
    for (let depth = 1; depth <= 5; depth++) {
      let where: any = { v: depth };
      for (let i = depth; i >= 1; i--) where = i === depth ? { [`L${i}`]: where } : { [`L${i}`]: where };
      const found = await db.graph.find({ labels: 'L0', where });
      assert.deepStrictEqual(ids(found), [root.$id], `depth ${depth}`);
      let miss: any = { v: 99 };
      for (let i = depth; i >= 1; i--) miss = { [`L${i}`]: miss };
      assert.deepStrictEqual(await db.graph.find({ labels: 'L0', where: miss }), [], `depth ${depth} (no match)`);
    }
    // Around the cycle: L0's L5 neighbour (through BACK) relates back to L0 again
    const around = await db.graph.find({ labels: 'L0', where: { L5: { L0: { L1: { L5: { v: 5 } } } } } });
    assert.deepStrictEqual(ids(around), []);
    const loop = await db.graph.find({ labels: 'L0', where: { L5: { $relation: { type: 'BACK' }, L0: { L1: { v: 1 } } } } });
    assert.deepStrictEqual(ids(loop), [root.$id]);
  });

  test('orderBy, limit, skip', async () => {
    const people = await db.graph.find({ labels: 'Person', orderBy: ['-age', 'name'] });
    assert.deepStrictEqual(names(people), ['Dee', 'Ann', 'Cid', 'Bob', 'Eve'], 'missing values last');
    assert.deepStrictEqual(names(await db.graph.find({ labels: 'Person', orderBy: { age: 'asc' }, skip: 1, limit: 2 })), ['Cid', 'Ann']);
    assert.deepStrictEqual(names(await db.graph.find({ labels: 'Person', limit: 2 })), ['Ann', 'Bob']);
    assert.deepStrictEqual(await db.graph.find({ labels: 'Person', limit: 0 }), []);
    assert.deepStrictEqual(names(await db.graph.find({ labels: ['Person', 'Company'], orderBy: '-$id', limit: 1 })), ['Eve']);
    assert.strictEqual((await db.graph.find()).length, 7);
  });

  test('aggregates: count, sum, avg, min, max, collect, grouped, over related records', async () => {
    const [all] = await db.graph.find({
      labels: 'Person',
      aggregate: { n: 'count', withAge: { count: 'age' }, total: { sum: 'age' }, mean: { avg: 'age' }, young: { min: 'age' }, old: { max: 'age' }, first: { min: 'joined' }, names: { collect: 'name' } },
    });
    assert.deepStrictEqual(all, { n: 5, withAge: 4, total: 149, mean: 37.25, young: 25, old: 50, first: '2019-03-01', names: ['Ann', 'Bob', 'Cid', 'Dee', 'Eve'] });
    const byRole = await db.graph.find({ labels: 'Person', aggregate: { n: 'count', tags: { collect: 'tags', unique: true } }, groupBy: 'role', orderBy: 'role' });
    assert.deepStrictEqual(byRole, [
      { role: 'CTO', n: 2, tags: ['lead', 'ml'] },
      { role: 'Dev', n: 3, tags: ['ml'] },
    ]);
    const perCompany = await db.graph.find({
      labels: 'Company',
      where: { Person: { role: 'Dev' } },
      aggregate: { devs: { count: true, label: 'Person' }, devNames: { collect: 'name', label: 'Person' } },
      groupBy: 'name',
      orderBy: '-devs',
    });
    assert.deepStrictEqual(perCompany, [
      { name: 'Acme', devs: 2, devNames: ['Bob', 'Cid'] },
      { name: 'Globex', devs: 1, devNames: ['Eve'] },
    ]);
    assert.deepStrictEqual(await db.graph.find({ labels: 'Nobody', aggregate: { n: 'count', s: { sum: 'x' }, a: { avg: 'x' } } }), [{ n: 0, s: 0, a: null }]);
    const whole = await db.graph.find({ labels: 'Company', where: { name: 'Globex' }, aggregate: { recs: { collect: '*' } } });
    assert.strictEqual((whole[0].recs as any[])[0].$id, globex.$id);
    await rejects(db.graph.find({ aggregate: { n: { sum: 'a', avg: 'b' } as any } }), 'VALIDATION', 'exactly one');
    await rejects(db.graph.find({ aggregate: { __proto__: 'count' } as any }), 'VALIDATION', 'aggregate');
    await rejects(db.graph.find({ groupBy: 'x' }), 'VALIDATION', 'groupBy needs aggregate');
    await rejects(db.graph.find({ aggregate: { n: 'count' }, orderBy: 'zzz' }), 'VALIDATION', 'groupBy property or an aggregate');
  });

  test('bad filters are clear errors', async () => {
    await rejects(db.graph.find({ where: { age: { gt: 1, between: [1, 2] } } as any }), 'VALIDATION', 'unknown operator "between"');
    await rejects(db.graph.find({ where: { $where: 'x' } }), 'VALIDATION', 'unknown key "$where"');
    await rejects(db.graph.find({ where: { $relation: { type: 'X' } } }), 'VALIDATION', '$relation belongs inside');
    await rejects(db.graph.find({ where: { A: { $relation: { type: 'X', how: 1 } } } }), 'VALIDATION', 'unknown key "how"');
    await rejects(db.graph.find({ where: { A: { $relation: { direction: 'up' } } } }), 'VALIDATION', "direction must be 'out', 'in' or 'both'");
    await rejects(db.graph.find({ where: { age: { gt: { x: 1 } } } as any }), 'VALIDATION', 'cannot be compared');
    await rejects(db.graph.find({ where: { age: { gt: [1] } } as any }), 'VALIDATION', 'cannot be compared');
    await rejects(db.graph.find({ where: { name: { startsWith: 5 } } as any }), 'VALIDATION', 'expected text');
    await rejects(db.graph.find({ where: { age: NaN } }), 'VALIDATION', 'NaN');
    await rejects(db.graph.find({ limit: -1 }), 'VALIDATION', 'limit');
    await rejects(db.graph.find({ labels: 'a|b' }), 'VALIDATION', 'label');
    await rejects(db.graph.find({ sort: 'x' } as any), 'VALIDATION', 'unknown option "sort"');
    await rejects(db.graph.find({ orderBy: '$secret' }), 'VALIDATION', 'only $id');
  });

  test('finds by label and value are index reads (a large other label does not slow them)', async () => {
    await db.graph.push('Noise', Array.from({ length: 3000 }, (_, i) => ({ name: `n${i}`, role: 'CTO' })));
    const executor = (db as any).executor;
    const store = db.graph.$store;
    let decoded = 0;
    const real = executor.deserializeRow.bind(executor);
    executor.deserializeRow = (t: any, b: any) => {
      decoded++;
      return real(t, b);
    };
    try {
      assert.deepStrictEqual(names(await db.graph.find({ labels: 'Person', where: { role: 'CTO' }, orderBy: 'name' })), ['Ann', 'Dee']);
      assert.ok(decoded <= 4, `only matching rows are read (read ${decoded})`);
      decoded = 0;
      assert.deepStrictEqual(names(await db.graph.find({ where: { name: { startsWith: 'n299' } }, orderBy: 'name' })).length, 11);
      assert.ok(decoded <= 12, `startsWith reads only matches (read ${decoded})`);
      decoded = 0;
      assert.deepStrictEqual(names(await db.graph.find({ labels: 'Person', where: { Company: { name: 'Globex' } }, orderBy: 'name' })), ['Dee', 'Eve']);
      assert.ok(decoded <= 6, `a related-record condition is answered from the far end (read ${decoded})`);
      decoded = 0;
      assert.strictEqual((await db.graph.properties('Person')).length, 6);
      assert.ok(decoded <= 6, `properties(label) reads the label's property rows only (read ${decoded})`);
    } finally {
      executor.deserializeRow = real;
    }
    void store;
  });

  test('long texts are indexed by their start and still matched exactly', async () => {
    const long = 'x'.repeat(500);
    await db.graph.push('Doc', [{ body: long + 'a' }, { body: long + 'b' }, { body: long }, { body: 'y\u0000z' }, { body: 'y' }, { body: 'y\u0001' }]);
    assert.strictEqual((await db.graph.find({ where: { body: long + 'b' } })).length, 1);
    assert.strictEqual((await db.graph.find({ where: { body: long } })).length, 1);
    assert.strictEqual((await db.graph.find({ where: { body: { gt: long } } })).length, 5);
    assert.strictEqual((await db.graph.find({ where: { body: { startsWith: long } } })).length, 3);
    assert.deepStrictEqual((await db.graph.find({ where: { body: 'y' } })).map(r => r.body), ['y']);
    assert.deepStrictEqual((await db.graph.find({ where: { body: { gt: 'y' } }, orderBy: 'body' })).map(r => r.body), ['y\u0000z', 'y\u0001', ...[long, long + 'a', long + 'b'].filter(s => s > 'y')]);
    assert.strictEqual((await db.graph.find({ where: { body: { startsWith: 'y' } } })).length, 3);
  });
});

describe('graph: neighbours and path', () => {
  let db: Antopus;
  beforeEach(() => (db = new Antopus(':memory:')));
  afterEach(() => db.close());

  test('neighbours by depth, type, direction and label; each record once, nearest first', async () => {
    const [a, b, c, d, e] = await db.graph.push('N', [{ n: 'a' }, { n: 'b' }, { n: 'c' }, { n: 'd' }, { n: 'e' }]);
    await db.graph.link(a.$id, b.$id, 'R');
    await db.graph.link(b.$id, c.$id, 'R');
    await db.graph.link(c.$id, a.$id, 'R');
    await db.graph.link(c.$id, d.$id, 'S');
    await db.graph.link(e.$id, a.$id, 'S');
    const list = async (o: object) => (await db.graph.neighbours(a.$id, o as any)).map(n => `${n.record.n}${n.depth}`);
    assert.deepStrictEqual(await list({}), ['b1', 'c1', 'e1']);
    assert.deepStrictEqual(await list({ direction: 'out' }), ['b1']);
    assert.deepStrictEqual(await list({ direction: 'in' }), ['c1', 'e1']);
    assert.deepStrictEqual(await list({ depth: 3, direction: 'out' }), ['b1', 'c2', 'd3']);
    assert.deepStrictEqual(await list({ depth: 3, type: 'R' }), ['b1', 'c1']);
    assert.deepStrictEqual(await list({ depth: 2, type: ['R', 'S'] }), ['b1', 'c1', 'e1', 'd2']);
    assert.deepStrictEqual(await list({ depth: 5, limit: 2 }), ['b1', 'c1']);
    const viaS = (await db.graph.neighbours(d.$id, { depth: 2 })).find(n => n.record.n === 'a')!;
    assert.deepStrictEqual({ ...viaS.edge, id: 0 }, { id: 0, type: 'R', from: c.$id, to: a.$id, data: null });
    await rejects(db.graph.neighbours(a.$id, { depth: 33 }), 'VALIDATION', 'depth');
    await rejects(db.graph.neighbours(424242), 'NOT_FOUND', 'no record');
  });

  test('neighbours and path stop with a clear error past maxVisited', async () => {
    const hub = await db.graph.push('Hub', { spokes: Array.from({ length: 50 }, (_, i) => ({ i })) });
    await rejects(db.graph.neighbours(hub.$id, { maxVisited: 10 }), 'LIMIT', 'visited more than 10 records');
    const far = await db.graph.push('Far', { x: 1 });
    await rejects(db.graph.path(hub.$id, far.$id, { maxVisited: 10 }), 'LIMIT', 'visited more than 10 records');
  });

  test('path: shortest, by type and direction, null when none, cycles are fine', async () => {
    const n = await db.graph.push('N', Array.from({ length: 6 }, (_, i) => ({ i })));
    const id = (i: number) => n[i].$id;
    // 0 -> 1 -> 2 -> 3 -> 4, a shortcut 0 -> 3 of another type, and a cycle 4 -> 0
    for (let i = 0; i < 4; i++) await db.graph.link(id(i), id(i + 1), 'NEXT');
    await db.graph.link(id(0), id(3), 'JUMP');
    await db.graph.link(id(4), id(0), 'NEXT');
    const p = await db.graph.path(id(0), id(4));
    assert.deepStrictEqual(p!.records.map(r => r.i), [0, 4]);
    assert.strictEqual(p!.length, 1);
    assert.deepStrictEqual(p!.edges.map(e => [e.type, e.from, e.to]), [['NEXT', id(4), id(0)]]);
    const out = await db.graph.path(id(0), id(4), { direction: 'out' });
    assert.deepStrictEqual(out!.records.map(r => r.i), [0, 3, 4]);
    const typed = await db.graph.path(id(0), id(4), { direction: 'out', type: 'NEXT' });
    assert.deepStrictEqual(typed!.records.map(r => r.i), [0, 1, 2, 3, 4]);
    assert.strictEqual(await db.graph.path(id(0), id(4), { direction: 'out', type: 'NEXT', maxDepth: 3 }), null);
    assert.strictEqual(await db.graph.path(id(0), id(5)), null, 'not connected');
    assert.deepStrictEqual((await db.graph.path(id(2), id(2)))!.length, 0);
  });

  test('path agrees with a plain breadth-first search on random graphs', async () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const nodes = await db.graph.push('G', Array.from({ length: 120 }, (_, i) => ({ i })));
    const adj = new Map<number, { to: number; type: string }[]>();
    await db.transaction(async () => {
      for (let k = 0; k < 220; k++) {
        const a = Math.floor(rand() * 120);
        const b = Math.floor(rand() * 120);
        const type = rand() < 0.5 ? 'A' : 'B';
        await db.graph.link(nodes[a].$id, nodes[b].$id, type);
        if (!adj.has(a)) adj.set(a, []);
        if (!adj.get(a)!.some(x => x.to === b && x.type === type)) adj.get(a)!.push({ to: b, type });
      }
    });
    const bfs = (from: number, to: number, dir: 'out' | 'both', type?: string): number | null => {
      const dist = new Map([[from, 0]]);
      let front = [from];
      while (front.length) {
        const next: number[] = [];
        for (const x of front) {
          const ns: number[] = [];
          for (const e of adj.get(x) ?? []) if (!type || e.type === type) ns.push(e.to);
          if (dir === 'both') for (const [y, es] of adj) for (const e of es) if (e.to === x && (!type || e.type === type)) ns.push(y);
          for (const y of ns) {
            if (dist.has(y)) continue;
            dist.set(y, dist.get(x)! + 1);
            if (y === to) return dist.get(y)!;
            next.push(y);
          }
        }
        front = next;
      }
      return from === to ? 0 : null;
    };
    for (let k = 0; k < 40; k++) {
      const a = Math.floor(rand() * 120);
      const b = Math.floor(rand() * 120);
      const dir = k % 2 ? 'out' : 'both';
      const type = k % 3 === 0 ? 'A' : undefined;
      const want = bfs(a, b, dir, type);
      const got = await db.graph.path(nodes[a].$id, nodes[b].$id, { direction: dir, type, maxDepth: 64 });
      assert.strictEqual(got?.length ?? null, want, `path ${a} -> ${b} (${dir}, ${type})`);
      if (got) {
        // The path is a real chain of relationships
        for (let i = 0; i < got.edges.length; i++) {
          const e = got.edges[i];
          const ends = [got.records[i].$id, got.records[i + 1].$id];
          assert.ok((e.from === ends[0] && e.to === ends[1]) || (dir === 'both' && e.from === ends[1] && e.to === ends[0]));
        }
      }
    }
  });
});

describe('graph: schema discovery, export and import', () => {
  test('labels, properties and relations with counts; export then import into another database', async () => {
    const db = new Antopus(':memory:');
    const p = (await db.graph.push('Person', { name: 'Ann', vec: [1, 2, 3, 4, 5, 6, 7, 8], works: { name: 'Acme' } }, { vectors: true })) as any;
    await db.graph.link(p.$id, p.works.$id, 'OWNS', { share: 0.5 });
    assert.deepStrictEqual(await db.graph.labels(), [
      { label: 'Person', count: 1 },
      { label: 'works', count: 1 },
    ]);
    assert.deepStrictEqual(await db.graph.properties('Person'), [
      { label: 'Person', name: 'name', type: 'string', count: 1 },
      { label: 'Person', name: 'vec', type: 'vector', count: 1 },
    ]);
    assert.deepStrictEqual(await db.graph.relations(), [
      { type: 'OWNS', from: 'Person', to: 'works', count: 1 },
      { type: 'WORKS', from: 'Person', to: 'works', count: 1 },
    ]);
    const dump = await db.graph.export();
    assert.strictEqual(dump.format, 'antopus-graph');
    assert.strictEqual(dump.records.length, 2);
    assert.deepStrictEqual(dump.records[0].vectors, ['vec']);
    const text = JSON.stringify(dump);

    const other = new Antopus(':memory:');
    await other.graph.push('Existing', { x: 1 });
    const result = await other.graph.import(JSON.parse(text));
    assert.strictEqual(result.records, 2);
    assert.strictEqual(result.edges, 2);
    const newId = result.ids.get(p.$id)!;
    assert.strictEqual((await other.graph.get(newId))!.name, 'Ann');
    assert.deepStrictEqual(await other.graph.properties('Person'), await db.graph.properties('Person'));
    const edge = (await other.graph.neighbours(newId, { type: 'OWNS' }))[0].edge;
    assert.deepStrictEqual(edge.data, { share: 0.5 });
    assert.strictEqual((await other.graph.get(newId))!.$createdAt, p.$createdAt, 'times come along');

    await rejects(other.graph.import({ format: 'x' }), 'VALIDATION', 'export()');
    await rejects(other.graph.import({ format: 'antopus-graph', version: 1, records: [{ id: 1, label: 'A', data: {} }, { id: 1, label: 'B', data: {} }], edges: [] }), 'VALIDATION', 'used by two records');
    await rejects(other.graph.import({ format: 'antopus-graph', version: 1, records: [{ id: 1, label: 'A', data: {} }], edges: [{ from: 1, to: 2, type: 'X' }] }), 'VALIDATION', 'not a record of the import');
    await rejects(other.graph.import({ format: 'antopus-graph', version: 1, records: [{ id: 1, label: 'A', data: { __proto__: { polluted: true } } }], edges: [] } as any), 'VALIDATION', '');
    await rejects(other.graph.import({ format: 'antopus-graph', version: 1, records: [{ id: 1, label: 'A', data: JSON.parse('{"__proto__": {"polluted": true}}') }], edges: [] }), 'VALIDATION', '__proto__');
    assert.strictEqual(({} as any).polluted, undefined);
    assert.deepStrictEqual((await other.graph.labels()).map(l => l.label), ['Existing', 'Person', 'works'], 'failed imports left nothing');
    await db.close();
    await other.close();
  });
});

describe('graph: integration', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-graph-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a graph survives closing and reopening the file', async () => {
    const file = path.join(dir, 'g.arifdb');
    const db = new Antopus(file);
    const r = (await db.graph.push('Person', { name: 'Ann', company: { name: 'Acme' } })) as any;
    await db.close();
    const again = new Antopus(file);
    assert.deepStrictEqual(ids(await again.graph.find({ labels: 'Person', where: { company: { name: 'Acme' } } })), [r.$id]);
    // New properties after reopening get new ids (the cache reads the table)
    await again.graph.push('Person', { name: 'Bob', extra: 1 });
    assert.deepStrictEqual((await again.graph.properties('Person')).map(p => `${p.name}:${p.count}`), ['extra:1', 'name:2']);
    await again.close();
  });

  test('Antopus.compact keeps the graph and its indexes', async () => {
    const file = path.join(dir, 'c.arifdb');
    const db = new Antopus(file);
    const r = (await db.graph.push('P', { name: 'Ann', age: 30, company: { name: 'Acme' } })) as any;
    await db.graph.push('P', Array.from({ length: 200 }, (_, i) => ({ name: `n${i}`, age: i })));
    await db.close();
    await Antopus.compact(file);
    const again = new Antopus(file);
    assert.deepStrictEqual(ids(await again.graph.find({ labels: 'P', where: { company: { name: 'Acme' } } })), [r.$id]);
    assert.strictEqual((await again.graph.find({ labels: 'P', where: { age: { gte: 190 } } })).length, 10);
    assert.deepStrictEqual(await again.graph.labels(), [{ label: 'P', count: 201 }, { label: 'company', count: 1 }]);
    await again.close();
  });

  test('the simple client has db.graph and db.as(ctx).graph', async () => {
    const db = antopus(':memory:', { User: { email: 'string unique' } });
    await db.user.add({ email: 'a@x.io' });
    const r = await db.graph.push('Note', { text: 'hi', owner: 'a' });
    assert.strictEqual((await db.graph.get(r.$id))!.text, 'hi');
    db.graph.policy('Note', { for: ['SELECT'], using: (ctx: any, rec) => rec.owner === ctx?.user });
    assert.strictEqual((await db.as({ user: 'a' }).graph.find({ labels: 'Note' })).length, 1);
    assert.strictEqual((await db.as({ user: 'b' }).graph.find({ labels: 'Note' })).length, 0);
    assert.strictEqual(await db.as({ user: 'b' }).graph.get(r.$id), null);
    // The models' tables are untouched by the graph, and the graph's by the models
    assert.deepStrictEqual(await db.user.find(), [(await db.user.first())!]);
    await db.close();
  });

  test('graph tables are internal: protected from ALTER, closed to SQL once a policy exists, hidden in Studio', async () => {
    const db = new Antopus(':memory:');
    await db.graph.push('A', { secret: 'v' });
    await assert.rejects(db.exec('ALTER TABLE _antopus_graph_records ADD COLUMN x TEXT'), /internal|_antopus_/i);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM _antopus_graph_values')).rows[0].n, 1);
    db.graph.policy('A', { for: ['SELECT'], using: (ctx: any) => ctx?.admin === true });
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM _antopus_graph_values')).rows[0].n, 0);
    assert.strictEqual((await db.as({ admin: false }).query('SELECT * FROM _antopus_graph_records')).rows.length, 0);
    assert.strictEqual((await db.as({ admin: true }).query('SELECT * FROM _antopus_graph_records')).rows.length, 1);
    assert.strictEqual((await db.as({ admin: true }).query('SELECT * FROM _antopus_graph_edges')).rows.length, 0);
    // ...but the graph itself still works
    assert.strictEqual((await db.as({ admin: true }).graph.find({ where: { secret: 'v' } })).length, 1);
    await db.close();
  });

  test('an encrypted database holds graph data encrypted', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-graph-home-'));
    const saved = process.env.ANTOPUS_HOME;
    process.env.ANTOPUS_HOME = home;
    try {
      const file = path.join(dir, 'enc.arifdb');
      const MARKER = 'ZXQ_GRAPH_MARKER_9182';
      const db = new Antopus({ path: file, encryptionKey: 'graph passphrase for the test' });
      const r = (await db.graph.push('Secret', { note: MARKER, child: { note: MARKER + '_child' } })) as any;
      await db.graph.link(r.$id, r.child.$id, MARKER.replace(/_/g, ''));
      await db.checkpoint();
      const raw = Buffer.concat([fs.readFileSync(file), ...(fs.existsSync(file + '.wal') ? [fs.readFileSync(file + '.wal')] : [])]);
      assert.ok(!raw.includes(Buffer.from(MARKER)), 'the marker is not in the file or the log');
      assert.ok(!raw.includes(Buffer.from('Secret')), 'labels are not readable either');
      await db.close();
      assert.ok(!fs.readFileSync(file).includes(Buffer.from(MARKER)));
      const again = new Antopus({ path: file, encryptionKey: 'graph passphrase for the test' });
      assert.strictEqual((await again.graph.find({ where: { note: MARKER } })).length, 1);
      await again.close();
    } finally {
      if (saved === undefined) delete process.env.ANTOPUS_HOME;
      else process.env.ANTOPUS_HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('hooks: prepare runs before the transaction, changed inside it (and rolls back with it)', async () => {
    const db = new Antopus(':memory:');
    const seen: string[] = [];
    const pendingSeen = new Set<object>();
    const off = db.graph.addHook({
      prepare: async records => {
        assert.strictEqual(db.inTransaction, false, 'prepare runs outside the transaction');
        for (const r of records) pendingSeen.add(r);
        seen.push(`prepare ${records.map(r => r.label).join(',')}`);
      },
      changed: async change => {
        assert.strictEqual(db.inTransaction, true);
        assert.ok(!change.pending || pendingSeen.has(change.pending), 'the same object as in prepare');
        seen.push(`${change.kind} ${change.label} ${JSON.stringify(change.data)} ${JSON.stringify(change.old)}`);
      },
    });
    const r = await db.graph.push('A', { x: 1, B: { y: 2 } });
    await db.graph.set(r.$id, { x: 3 });
    await db.graph.remove(r.$id);
    assert.deepStrictEqual(seen, ['prepare A,B', 'add A {"x":1} null', 'add B {"y":2} null', 'prepare A', 'set A {"x":3} {"x":1}', 'remove A null {"x":3}']);
    const values = await db.graph.propertyValues('y', { label: 'B' });
    assert.deepStrictEqual(values.map(v => v.value), [2]);
    off();
    await db.graph.push('A', { x: 9 });
    assert.strictEqual(seen.length, 6);
    await db.close();
  });
});
