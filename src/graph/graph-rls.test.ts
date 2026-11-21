// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { Antopus, GraphError, antopus } from '../index.js';

async function rejects(p: Promise<unknown>, code: string, text: string) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof GraphError, `expected a GraphError, got ${err}`);
    assert.strictEqual(err.code, code, err.message);
    assert.ok(err.message.includes(text), `"${err.message}" should mention "${text}"`);
    return true;
  });
}

/**
 * Two tenants. People and companies carry a tenant; a tenant sees only its own. Tags are shared
 * (no policy). Alice (t1) works at Acme (t1), which is linked to Globex (t2), which employs Bob
 * (t2). Both are tagged "ml".
 */
describe('graph: row-level security per label', () => {
  let db: Antopus;
  let ids: Record<string, number>;
  const t1 = { tenant: 't1' };
  const t2 = { tenant: 't2' };

  beforeEach(async () => {
    db = new Antopus(':memory:');
    const acme = (await db.graph.push('Company', { name: 'Acme', tenant: 't1', Person: [{ name: 'Alice', tenant: 't1', salary: 100 }, { name: 'Ann', tenant: 't1', salary: 50 }] })) as any;
    const globex = (await db.graph.push('Company', { name: 'Globex', tenant: 't2', Person: [{ name: 'Bob', tenant: 't2', salary: 900 }] })) as any;
    const tag = await db.graph.push('Tag', { name: 'ml' });
    await db.graph.link(acme.$id, globex.$id, 'PARTNER');
    await db.graph.link(acme.Person[0].$id, tag.$id, 'TAGGED');
    await db.graph.link(globex.Person[0].$id, tag.$id, 'TAGGED');
    ids = { acme: acme.$id, globex: globex.$id, alice: acme.Person[0].$id, ann: acme.Person[1].$id, bob: globex.Person[0].$id, tag: tag.$id };
    for (const label of ['Company', 'Person']) {
      db.graph.policy(label, { for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], using: (ctx: any, rec) => ctx === undefined || rec.tenant === ctx.tenant });
    }
  });
  afterEach(() => db.close());

  test('reads: get, find, counts and schema discovery see only the tenant’s records', async () => {
    const g1 = db.as(t1).graph;
    assert.strictEqual(await g1.get(ids.bob), null);
    assert.strictEqual((await g1.get(ids.alice))!.name, 'Alice');
    assert.deepStrictEqual((await g1.find({ labels: 'Person', orderBy: 'name' })).map(r => r.name), ['Alice', 'Ann']);
    assert.deepStrictEqual((await g1.find({ where: { salary: { gt: 10 } }, orderBy: 'name' })).map(r => r.name), ['Alice', 'Ann']);
    assert.deepStrictEqual((await g1.find({ where: { name: 'Bob' } })), []);
    assert.deepStrictEqual(await g1.labels(), [
      { label: 'Company', count: 1 },
      { label: 'Person', count: 2 },
      { label: 'Tag', count: 1 },
    ]);
    assert.deepStrictEqual(
      (await g1.properties('Person')).map(p => `${p.name}:${p.count}`),
      ['name:2', 'salary:2', 'tenant:2']
    );
    // Relationships whose other end is hidden are not counted
    assert.deepStrictEqual(await g1.relations(), [
      { type: 'PERSON', from: 'Company', to: 'Person', count: 2 },
      { type: 'TAGGED', from: 'Person', to: 'Tag', count: 1 },
    ]);
    // The unscoped graph (context undefined) sees everything with these policies
    assert.strictEqual((await db.graph.find({ labels: 'Person' })).length, 3);
  });

  test('aggregates never include hidden records, also over related records', async () => {
    const [row] = await db.as(t1).graph.find({ labels: 'Person', aggregate: { n: 'count', total: { sum: 'salary' }, top: { max: 'salary' }, names: { collect: 'name' } } });
    assert.deepStrictEqual(row, { n: 2, total: 150, top: 100, names: ['Alice', 'Ann'] });
    // Everyone tagged "ml", seen from the tag: only the tenant's own people
    const perTag = await db.as(t2).graph.find({ labels: 'Tag', aggregate: { people: { collect: 'name', label: 'Person' }, n: { count: true, label: 'Person' } } });
    assert.deepStrictEqual(perTag, [{ people: ['Bob'], n: 1 }]);
  });

  test('a hidden record is not reachable: related-record filters, neighbours, paths', async () => {
    const g1 = db.as(t1).graph;
    // Through a hidden company to its people
    assert.deepStrictEqual(await g1.find({ labels: 'Company', where: { Company: { name: 'Globex' } } }), []);
    assert.deepStrictEqual(await g1.find({ labels: 'Tag', where: { Person: { name: 'Bob' } } }), []);
    assert.deepStrictEqual((await g1.find({ labels: 'Tag', where: { Person: { name: 'Alice' } } })).map(r => r.name), ['ml']);
    assert.deepStrictEqual(await g1.find({ labels: 'Tag', where: { Person: { salary: { gt: 500 } } } }), []);
    // Neighbours do not show or walk through hidden records
    const around = (await g1.neighbours(ids.acme, { depth: 3 })).map(n => n.record.name).sort();
    assert.deepStrictEqual(around, ['Alice', 'Ann', 'ml']);
    const fromTag = (await g1.neighbours(ids.tag, { depth: 4 })).map(n => n.record.name).sort();
    assert.deepStrictEqual(fromTag, ['Acme', 'Alice', 'Ann']);
    // Bob is reachable from Alice only through hidden records: no path, and none to/from a hidden end
    await assert.rejects(g1.path(ids.alice, ids.bob), /no record with id/);
    await assert.rejects(g1.path(ids.bob, ids.alice), /no record with id/);
    await assert.rejects(g1.neighbours(ids.bob), /no record with id/);
    // Ann -> Acme -> Alice -> Tag: the tag is reachable; the shorter way through Globex is not used for t1
    const p = await g1.path(ids.ann, ids.tag);
    assert.deepStrictEqual(p!.records.map(r => r.name), ['Ann', 'Acme', 'Alice', 'ml']);
    // For t2, Acme is hidden: Globex -> Bob -> tag, and no way to Ann at all
    const g2 = db.as(t2).graph;
    assert.deepStrictEqual((await g2.path(ids.globex, ids.tag))!.records.map(r => r.name), ['Globex', 'Bob', 'ml']);
    await assert.rejects(g2.path(ids.globex, ids.ann), /no record with id/);
    // Export holds only what the context sees, and no relationship to a hidden record
    const dump = await g2.export();
    assert.deepStrictEqual(dump.records.map(r => r.data.name).sort(), ['Bob', 'Globex', 'ml']);
    assert.strictEqual(dump.edges.length, 2);
  });

  test('writes: push needs INSERT, set needs UPDATE before and after, remove needs DELETE; hidden records look missing', async () => {
    const g1 = db.as(t1).graph;
    await rejects(g1.push('Person', { name: 'Mallory', tenant: 't2' }), 'RLS', 'do not allow adding Person');
    await rejects(g1.push('Company', { name: 'Ok', tenant: 't1', Person: [{ name: 'Sneaky', tenant: 't2' }] }), 'RLS', 'Company.Person[0]');
    assert.strictEqual((await db.graph.find({ where: { name: { in: ['Ok', 'Sneaky', 'Mallory'] } } })).length, 0, 'nothing of the refused pushes stayed');
    const mine = await g1.push('Person', { name: 'Carl', tenant: 't1' });
    assert.strictEqual(mine.name, 'Carl');

    await rejects(g1.set(ids.bob, { salary: 1 }), 'NOT_FOUND', `no record with id ${ids.bob}`);
    await rejects(g1.set(ids.alice, { tenant: 't2' }), 'RLS', 'to become like this');
    assert.strictEqual((await g1.set(ids.alice, { salary: 101 })).salary, 101);
    await rejects(g1.remove(ids.bob), 'NOT_FOUND', 'no record');
    await rejects(g1.link(ids.alice, ids.bob, 'KNOWS'), 'NOT_FOUND', `no record with id ${ids.bob}`);
    await rejects(g1.unlink(ids.acme, ids.globex), 'NOT_FOUND', `no record with id ${ids.globex}`);
    assert.strictEqual((await db.graph.get(ids.bob))!.salary, 900);

    // A label whose records may be read but not changed
    db.graph.policy('Tag', { for: ['UPDATE', 'DELETE'], using: (ctx: any) => ctx === undefined });
    await rejects(g1.set(ids.tag, { name: 'x' }), 'RLS', 'label "Tag"');
    await rejects(g1.remove(ids.tag), 'RLS', 'label "Tag"');
    await rejects(g1.link(ids.tag, ids.alice, 'X'), 'RLS', 'label "Tag"');
    // Linking from a record one may change to a shared, read-only one is fine
    assert.strictEqual((await g1.link(ids.alice, ids.tag, 'LIKES')).type, 'LIKES');
  });

  test('cascade leaves hidden records alone and refuses visible ones it may not remove', async () => {
    // Acme -> Person (t1, t1); Acme -> Globex (hidden for t1)
    const g1 = db.as(t1).graph;
    const result = await g1.remove(ids.acme, { cascade: true });
    assert.deepStrictEqual(result.records, 3, 'Acme, Alice, Ann');
    assert.ok(await db.graph.get(ids.globex), 'the hidden partner was not removed');
    assert.ok(await db.graph.get(ids.bob));
    assert.ok(await db.graph.get(ids.tag), 'the tag is shared with Bob, so it stays');

    const root = (await db.graph.push('Company', { name: 'Root', tenant: 't2', Locked: { name: 'l' } })) as any;
    db.graph.policy('Locked', { for: ['DELETE'], using: () => false });
    await rejects(db.as(t2).graph.remove(root.$id, { cascade: true }), 'RLS', 'label "Locked"');
    assert.ok(await db.graph.get(root.$id), 'nothing was removed');
  });

  test('the simple client: db.as(ctx).graph applies the same policies', async () => {
    const sdb = antopus(':memory:');
    sdb.graph.policy('Doc', { for: ['SELECT'], using: (ctx: any, rec) => rec.owner === ctx?.user });
    await sdb.graph.push('Doc', [{ owner: 'u1', t: 'a' }, { owner: 'u2', t: 'b' }]);
    assert.deepStrictEqual((await sdb.as({ user: 'u1' }).graph.find({ labels: 'Doc' })).map(d => d.t), ['a']);
    assert.deepStrictEqual(await sdb.as({ user: 'u1' }).graph.labels(), [{ label: 'Doc', count: 1 }]);
    assert.deepStrictEqual(await sdb.graph.labels(), [], 'no context: the predicate sees undefined and allows nothing');
    await sdb.close();
  });

  test('policy() checks its arguments', async () => {
    assert.throws(() => db.graph.policy('X', { for: ['READ' as any], using: () => true }), /SELECT, INSERT, UPDATE, DELETE/);
    assert.throws(() => db.graph.policy('X', { for: ['SELECT'] } as any), /using/);
    assert.throws(() => db.graph.policy('__proto__', { for: ['SELECT'], using: () => true }), /not allowed/);
  });
});
