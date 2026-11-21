// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// The ORM's faster read paths (index walks, key lists, counts from an index) must return exactly
// what reading every row and sorting in memory returns.
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Antopus, antopus, t } from '../index.js';

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

async function build() {
  const db = new Antopus(':memory:');
  const orm = db.orm({
    Owner: { id: t.id(), name: t.string().unique(), items: t.hasMany('Item') },
    Item: { id: t.id(), score: t.int().index().optional(), label: t.string().index(), grp: t.int(), price: t.float().index(), owner: t.belongsTo('Owner').optional() },
  });
  const r = rng(7);
  await orm.$transaction(async () => {
    for (let o = 0; o < 20; o++) await orm.owner.create({ data: { name: `o${o}` } });
    for (let i = 0; i < 600; i++) {
      await orm.item.create({
        data: {
          // Many ties, some empty
          score: r() < 0.1 ? null : Math.floor(r() * 40),
          label: `l${Math.floor(r() * 30)}`,
          grp: Math.floor(r() * 5),
          price: Math.round(r() * 1000) / 10 - 20,
          ...(r() < 0.8 ? { ownerId: 1 + Math.floor(r() * 20) } : {}),
        },
      });
    }
  });
  return { db, orm };
}

describe('ORM read paths agree with a full read', () => {
  test('sorting by an indexed field with take/skip (ties broken by id, empty values in place)', async () => {
    const { db, orm } = await build();
    for (const field of ['score', 'label', 'price', 'ownerId'] as const) {
      for (const dir of ['asc', 'desc'] as const) {
        const all = await orm.item.findMany({ orderBy: { [field]: dir } });
        for (const [skip, take] of [[0, 1], [0, 10], [3, 7], [25, 40], [590, 30], [0, 0]]) {
          const fast = await orm.item.findMany({ orderBy: { [field]: dir }, skip, take });
          assert.deepStrictEqual(fast.map(i => i.id), all.slice(skip, skip + take).map(i => i.id), `${field} ${dir} skip ${skip} take ${take}`);
        }
        // With a filter the walk has to skip rows
        const filtered = (await orm.item.findMany({ where: { grp: 2 }, orderBy: { [field]: dir } })).map(i => i.id);
        assert.deepStrictEqual((await orm.item.findMany({ where: { grp: 2 }, orderBy: { [field]: dir }, take: 9 })).map(i => i.id), filtered.slice(0, 9));
      }
    }
    // Under a row-level security policy too
    db.policy('Item', { for: ['SELECT'], using: (ctx: { grp: number }, row: any) => row.grp === ctx.grp });
    const scoped = orm.$as({ grp: 3 });
    const all = (await scoped.item.findMany({ orderBy: { score: 'desc' } })).map(i => i.id);
    assert.ok(all.length > 0);
    assert.deepStrictEqual((await scoped.item.findMany({ orderBy: { score: 'desc' }, take: 5 })).map(i => i.id), all.slice(0, 5));
    await db.close();
  });

  test('in lists, relation filters and counts', async () => {
    const { db, orm } = await build();
    const every = await orm.item.findMany();
    const ids = (pred: (i: (typeof every)[number]) => boolean) => every.filter(pred).map(i => i.id);
    const got = async (where: any) => (await orm.item.findMany({ where })).map(i => i.id);
    const list = [5, 1, 99, 5, 600, 601, 300];
    assert.deepStrictEqual(await got({ id: { in: list } }), ids(i => list.includes(i.id)));
    assert.deepStrictEqual(await got({ label: { in: ['l1', 'l7', 'nope'] } }), ids(i => ['l1', 'l7'].includes(i.label)));
    assert.deepStrictEqual(await got({ label: { in: ['l1'] }, grp: 1 }), ids(i => i.label === 'l1' && i.grp === 1));
    const big = Array.from({ length: 450 }, (_, n) => n * 2);
    assert.deepStrictEqual(await got({ id: { in: big } }), ids(i => big.includes(i.id)));
    assert.deepStrictEqual(await got({ ownerId: { in: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] } }), ids(i => i.ownerId !== null && i.ownerId <= 15));
    assert.deepStrictEqual(await got({ owner: { name: { in: ['o3', 'o4'] } } }), ids(i => i.ownerId === 4 || i.ownerId === 5));
    assert.deepStrictEqual(await got({ owner: { name: 'o3' }, OR: [{ grp: 1 }, { grp: 2 }] }), ids(i => i.ownerId === 4 && (i.grp === 1 || i.grp === 2)));
    assert.deepStrictEqual(await got({ OR: [{ owner: { name: 'o3' } }, { grp: 4 }] }), ids(i => i.ownerId === 4 || i.grp === 4));
    const owners = await orm.owner.findMany({ where: { items: { some: { grp: 4, score: { gt: 30 } } } } });
    assert.deepStrictEqual(owners.map(o => o.id), [...new Set(every.filter(i => i.grp === 4 && i.score !== null && i.score > 30).map(i => i.ownerId))].filter(x => x !== null).sort((a, b) => a! - b!));
    for (const where of [{ label: 'l3' }, { grp: 1 }, { score: 7 }, { price: { gt: 10 } }, { label: 'l3', grp: 2 }, { ownerId: 3 }, { id: { gte: 100, lt: 200 } }]) {
      assert.strictEqual(await orm.item.count({ where }), (await orm.item.findMany({ where })).length, JSON.stringify(where));
    }
    // A value of another type than the column's is compared like the filter does, not like SQL
    assert.strictEqual(await orm.item.count({ where: { label: 3 as any } }), 0);
    await db.close();
  });

  test('first and exists stop early, with or without an index, and agree with a full read', async () => {
    const db = antopus(':memory:', { Row: { n: 'int index', tag: 'string', $softDelete: true } });
    await db.row.addMany(Array.from({ length: 300 }, (_, i) => ({ n: i % 7, tag: `t${i}` })));
    await db.row.remove({ n: 3 });
    assert.strictEqual((await db.row.first({ n: 3 })), null);
    assert.strictEqual(await db.row.exists({ n: 3 }), false);
    assert.strictEqual(await db.row.exists({ tag: 't299' }), true);
    assert.strictEqual(await db.row.exists({ tag: 't3' }), false);
    assert.strictEqual((await db.row.first({ n: 4 }))!.id, 5);
    assert.strictEqual((await db.row.find({ tag: { startsWith: 't29' } }).limit(3)).map(r => r.tag).join(), 't29,t291,t292', 't290 was removed');
    assert.deepStrictEqual((await db.row.find().sort('-id').limit(2)).map(r => r.id), [300, 299]);
    await db.close();
  });
});
