// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, t, OrmError } from '../index.js';

const schema = {
  User: {
    id: t.id(),
    email: t.string().unique(),
    name: t.string().optional(),
    role: t.enum(['admin', 'member']).default('member'),
    age: t.int().optional(),
    createdAt: t.date().default('now'),
    settings: t.json<{ theme: 'dark' | 'light' }>().default({ theme: 'light' }),
    posts: t.hasMany('Post'),
    profile: t.hasOne('Profile'),
  },
  Profile: {
    id: t.id(),
    bio: t.string(),
    user: t.belongsTo('User', { onDelete: 'cascade' }),
  },
  Post: {
    id: t.id(),
    title: t.string().search(),
    body: t.text().optional().search(),
    published: t.boolean().default(false),
    views: t.int().default(0),
    updatedAt: t.date().updatedAt(),
    author: t.belongsTo('User', { onDelete: 'cascade' }),
    category: t.belongsTo('Category').optional(),
    tags: t.manyToMany('Tag'),
  },
  Category: {
    id: t.uuid(),
    name: t.string().unique(),
    posts: t.hasMany('Post'),
  },
  Tag: {
    id: t.id(),
    label: t.string().unique(),
    posts: t.manyToMany('Post'),
  },
};

async function setup() {
  const db = new Antopus(':memory:');
  const orm = db.orm(schema);
  const ada = await orm.user.create({
    data: {
      email: 'ada@x.io',
      name: 'Ada',
      age: 36,
      profile: { create: { bio: 'Mathematician' } },
      posts: {
        create: [
          { title: 'Notes on the Analytical Engine', body: 'The engine weaves algebraic patterns', published: true, views: 120, tags: { create: [{ label: 'math' }, { label: 'history' }] } },
          { title: 'Draft on Bernoulli numbers', views: 5 },
        ],
      },
    },
  });
  const grace = await orm.user.create({ data: { email: 'grace@x.io', name: 'Grace', role: 'admin', age: 85 } });
  return { db, orm, ada, grace };
}

describe('ORM: schema and basics', () => {
  test('creates tables automatically and returns typed records with defaults', async () => {
    const { db, orm, ada } = await setup();
    assert.ok((await db.getTables()).includes('User'));
    assert.strictEqual(typeof ada.id, 'number');
    assert.strictEqual(ada.role, 'member');
    assert.ok(ada.createdAt instanceof Date);
    assert.deepStrictEqual(ada.settings, { theme: 'light' });

    // Types follow the schema
    const email: string = ada.email;
    const name: string | null = ada.name;
    const theme: 'dark' | 'light' = ada.settings.theme;
    void [email, name, theme];
    // @ts-expect-error unknown field
    void ada.nope;
    // @ts-expect-error email is required
    await assert.rejects(orm.user.create({ data: { name: 'x' } }), /Missing required field User.email/);
    // @ts-expect-error not one of the enum values
    await assert.rejects(orm.user.create({ data: { email: 'e@x.io', role: 'owner' } }), /one of "admin", "member"/);
    await db.close();
  });

  test('findUnique, findFirst, findMany with where, orderBy, skip and take', async () => {
    const { db, orm, ada } = await setup();
    assert.strictEqual((await orm.user.findUnique({ where: { email: 'ada@x.io' } }))?.id, ada.id);
    assert.strictEqual(await orm.user.findUnique({ where: { id: 999 } }), null);
    await assert.rejects(orm.user.findUniqueOrThrow({ where: { id: 999 } }), (e: OrmError) => e.code === 'NOT_FOUND');
    await assert.rejects(orm.user.findUnique({ where: { name: 'Ada' } as any }), /needs id or email/);

    const posts = await orm.post.findMany({ where: { views: { gte: 5 }, title: { contains: 'NOTES', mode: 'insensitive' } } });
    assert.deepStrictEqual(posts.map(p => p.title), ['Notes on the Analytical Engine']);
    const byViews = await orm.post.findMany({ orderBy: { views: 'desc' }, select: { title: true, views: true } });
    assert.deepStrictEqual(byViews, [{ title: 'Notes on the Analytical Engine', views: 120 }, { title: 'Draft on Bernoulli numbers', views: 5 }]);
    // @ts-expect-error not selected
    void byViews[0].id;

    const users = await orm.user.findMany({ where: { OR: [{ age: { lt: 40 } }, { role: 'admin' }], NOT: { email: { endsWith: '@y.io' } } }, orderBy: [{ role: 'asc' }, { id: 'desc' }] });
    assert.deepStrictEqual(users.map(u => u.name), ['Grace', 'Ada']);
    assert.deepStrictEqual((await orm.user.findMany({ take: 1, skip: 1 })).map(u => u.name), ['Grace']);
    assert.deepStrictEqual((await orm.user.findMany({ take: -1 })).map(u => u.name), ['Grace']);
    assert.deepStrictEqual((await orm.user.findMany({ cursor: { id: ada.id }, skip: 1 })).map(u => u.name), ['Grace']);
    assert.strictEqual((await orm.user.findFirst({ where: { name: { startsWith: 'G' } } }))?.email, 'grace@x.io');
    assert.deepStrictEqual((await orm.user.findMany({ where: { name: { in: ['Ada', 'Zed'] } } })).length, 1);
    assert.strictEqual(await orm.user.count({ where: { age: { gt: 50 } } }), 1);
    assert.strictEqual(await orm.user.count(), 2);

    // Dates compare as dates
    const recent = await orm.user.findMany({ where: { createdAt: { gte: new Date(Date.now() - 60_000) } } });
    assert.strictEqual(recent.length, 2);
    await db.close();
  });

  test('update, number operations, upsert, updatedAt and unique errors', async () => {
    const { db, orm, ada, grace } = await setup();
    const post = (await orm.post.findFirst({ where: { title: { startsWith: 'Draft' } } }))!;
    const before = post.updatedAt.getTime();
    await new Promise(r => setTimeout(r, 5));
    const updated = await orm.post.update({ where: { id: post.id }, data: { views: { increment: 10 }, published: true } });
    assert.strictEqual(updated.views, 15);
    assert.ok(updated.updatedAt.getTime() > before);
    assert.strictEqual((await orm.post.updateMany({ where: { published: true }, data: { views: { multiply: 2 } } })).count, 2);
    assert.deepStrictEqual((await orm.post.findMany({ orderBy: { id: 'asc' } })).map(p => p.views), [240, 30]);

    await assert.rejects(orm.user.update({ where: { id: grace.id }, data: { email: 'ada@x.io' } }), (e: OrmError) => e.code === 'UNIQUE' && /User\.email/.test(e.message));
    await assert.rejects(orm.user.update({ where: { id: 404 }, data: { name: 'x' } }), (e: OrmError) => e.code === 'NOT_FOUND');

    const up1 = await orm.user.upsert({ where: { email: 'new@x.io' }, create: { email: 'new@x.io', name: 'New' }, update: { name: 'Updated' } });
    const up2 = await orm.user.upsert({ where: { email: 'new@x.io' }, create: { email: 'new@x.io', name: 'New' }, update: { name: 'Updated' } });
    assert.strictEqual(up1.id, up2.id);
    assert.strictEqual(up2.name, 'Updated');
    assert.strictEqual(ada.id, 1);
    await db.close();
  });
});

describe('ORM: relations', () => {
  test('include and select load related records, typed', async () => {
    const { db, orm, ada } = await setup();
    const user = await orm.user.findUnique({
      where: { id: ada.id },
      include: { posts: { orderBy: { views: 'desc' }, include: { tags: true } }, profile: true, _count: { select: { posts: true } } },
    });
    assert.strictEqual(user!.profile!.bio, 'Mathematician');
    assert.deepStrictEqual(user!.posts.map(p => p.title), ['Notes on the Analytical Engine', 'Draft on Bernoulli numbers']);
    assert.deepStrictEqual(user!.posts[0].tags.map(tg => tg.label).sort(), ['history', 'math']);
    assert.deepStrictEqual(user!._count, { posts: 2 });
    const bio: string = user!.profile!.bio;
    void bio;

    const posts = await orm.post.findMany({ select: { title: true, author: { select: { name: true } } }, orderBy: { id: 'asc' } });
    assert.deepStrictEqual(posts[0], { title: 'Notes on the Analytical Engine', author: { name: 'Ada' } });
    const authorName: string | null = posts[0].author.name;
    void authorName;
    await db.close();
  });

  test('filters across relations: some, every, none, is, isNot', async () => {
    const { db, orm } = await setup();
    const names = async (where: any) => (await orm.user.findMany({ where, orderBy: { id: 'asc' } })).map(u => u.name);
    assert.deepStrictEqual(await names({ posts: { some: { published: true } } }), ['Ada']);
    assert.deepStrictEqual(await names({ posts: { none: {} } }), ['Grace']);
    assert.deepStrictEqual(await names({ posts: { every: { views: { gte: 100 } } } }), ['Grace'], 'every is true for no posts');
    assert.deepStrictEqual(await names({ profile: { is: null } }), ['Grace']);
    assert.deepStrictEqual(await names({ profile: { bio: { contains: 'Math' } } }), ['Ada']);
    const posts = await orm.post.findMany({ where: { author: { is: { email: 'ada@x.io' } }, tags: { some: { label: 'math' } } } });
    assert.strictEqual(posts.length, 1);
    assert.strictEqual((await orm.post.findMany({ where: { author: { isNot: { name: 'Ada' } } } })).length, 0);
    assert.strictEqual((await orm.tag.findMany({ where: { posts: { some: { author: { name: 'Ada' } } } } })).length, 2);
    await db.close();
  });

  test('nested writes: connect, disconnect, set, create, connectOrCreate; foreign keys are checked', async () => {
    const { db, orm, ada, grace } = await setup();
    const cat = await orm.category.create({ data: { name: 'Science' } });
    assert.match(cat.id, /^[0-9a-f-]{36}$/);
    const post = await orm.post.create({ data: { title: 'Compilers', author: { connect: { email: 'grace@x.io' } }, category: { connect: { id: cat.id } } }, include: { author: true, category: true } });
    assert.strictEqual(post.author.name, 'Grace');
    assert.strictEqual(post.category?.name, 'Science');
    assert.strictEqual(post.authorId, grace.id);

    await orm.post.update({ where: { id: post.id }, data: { tags: { connectOrCreate: { where: { label: 'cs' }, create: { label: 'cs' } }, connect: { label: 'math' } } } });
    let tags = await orm.post.findUnique({ where: { id: post.id }, include: { tags: true } });
    assert.deepStrictEqual(tags!.tags.map(x => x.label).sort(), ['cs', 'math']);
    await orm.post.update({ where: { id: post.id }, data: { tags: { set: [{ label: 'cs' }] }, category: { disconnect: true } } });
    tags = await orm.post.findUnique({ where: { id: post.id }, include: { tags: true } });
    assert.deepStrictEqual(tags!.tags.map(x => x.label), ['cs']);
    assert.strictEqual(tags!.categoryId, null);

    await assert.rejects(orm.post.create({ data: { title: 'Orphan', authorId: 999 } }), (e: OrmError) => e.code === 'FOREIGN_KEY');
    await assert.rejects(orm.post.create({ data: { title: 'No author' } }), /Missing required relation Post.author/);
    await assert.rejects(orm.post.update({ where: { id: post.id }, data: { author: { disconnect: true } } }), /required/);

    // Moving a post to another author
    await orm.user.update({ where: { id: ada.id }, data: { posts: { connect: { id: post.id } } } });
    assert.strictEqual((await orm.post.findUnique({ where: { id: post.id } }))!.authorId, ada.id);
    await db.close();
  });

  test('deletes follow onDelete: cascade, setNull, restrict; links are removed', async () => {
    const { db, orm, ada } = await setup();
    const cat = await orm.category.create({ data: { name: 'Old', posts: { create: { title: 'Filed', author: { connect: { id: ada.id } } } } } as any });
    assert.strictEqual(await orm.post.count({ where: { categoryId: cat.id } }), 1);
    await orm.category.delete({ where: { id: cat.id } });
    assert.strictEqual(await orm.post.count({ where: { title: 'Filed', categoryId: null } }), 1, 'optional relation: set to null');

    const deleted = await orm.user.delete({ where: { id: ada.id }, include: { posts: true } });
    assert.strictEqual(deleted.posts.length, 3);
    assert.strictEqual(await orm.post.count(), 0, 'posts cascade');
    assert.strictEqual(await orm.profile.count(), 0, 'profile cascades');
    assert.strictEqual(await db.query('SELECT * FROM _link_Post_tags__Tag_posts;').then(r => r.rows.length), 0, 'links removed');
    assert.strictEqual(await orm.tag.count(), 2, 'tags themselves stay');

    const restricted = db.orm({
      Team: { id: t.id(), name: t.string(), members: t.hasMany('Member') },
      Member: { id: t.id(), team: t.belongsTo('Team') },
    });
    const team = await restricted.team.create({ data: { name: 'A', members: { create: [{}, {}] } } });
    await assert.rejects(restricted.team.delete({ where: { id: team.id } }), (e: OrmError) => e.code === 'RESTRICT');
    assert.strictEqual(await restricted.member.count(), 2);
    await db.close();
  });
});

describe('ORM: everything is one system', () => {
  test('$transaction: all or nothing, across models, SQL and storage', async () => {
    const { db, orm, ada } = await setup();
    await assert.rejects(
      orm.$transaction(async tx => {
        await tx.post.create({ data: { title: 'Lost', authorId: ada.id } });
        await tx.user.update({ where: { id: ada.id }, data: { name: 'Changed' } });
        throw new Error('nope');
      })
    );
    assert.strictEqual(await orm.post.count({ where: { title: 'Lost' } }), 0);
    assert.strictEqual((await orm.user.findUnique({ where: { id: ada.id } }))!.name, 'Ada');

    // A failing nested write undoes the whole create
    await assert.rejects(orm.user.create({ data: { email: 'z@x.io', posts: { create: [{ title: 'ok' }, { title: 'bad', views: 1.5 }] } } }), /integer/);
    assert.strictEqual(await orm.user.count({ where: { email: 'z@x.io' } }), 0);
    assert.strictEqual(await orm.post.count({ where: { title: 'ok' } }), 0);
    await db.close();
  });

  test('search over .search() fields stays in sync', async () => {
    const { db, orm } = await setup();
    const hits = await orm.post.search('analytical');
    assert.deepStrictEqual(hits.map(h => h.title), ['Notes on the Analytical Engine']);
    assert.ok(hits[0]._score > 0);
    await orm.post.update({ where: { id: hits[0].id }, data: { title: 'Sketch of the engine' } });
    assert.strictEqual((await orm.post.search('analytical')).length, 0);
    const withAuthor = await orm.post.search('engine', { where: { published: true }, include: { author: true } });
    assert.strictEqual(withAuthor[0].author.name, 'Ada');
    await assert.rejects(orm.user.search('x'), /no searchable fields/);
    await db.close();
  });

  test('row-level security applies to ORM queries and relation loading', async () => {
    const { db, orm } = await setup();
    db.policy('Post', { for: ['SELECT'], using: (ctx: { userId: number }, row: any) => row.published || row.authorId === ctx?.userId });
    const anon = orm.$as({ userId: 0 });
    assert.deepStrictEqual((await anon.post.findMany()).map(p => p.title), ['Notes on the Analytical Engine']);
    const own = await orm.$as({ userId: 1 }).user.findUnique({ where: { id: 1 }, include: { posts: true } });
    assert.strictEqual(own!.posts.length, 2);
    const seenByAnon = await anon.user.findUnique({ where: { id: 1 }, include: { posts: true } });
    assert.strictEqual(seenByAnon!.posts.length, 1);
    await db.close();
  });

  test('aggregate and groupBy', async () => {
    const { db, orm } = await setup();
    const agg = await orm.post.aggregate({ _count: true, _sum: { views: true }, _avg: { views: true }, _max: { updatedAt: true } });
    assert.strictEqual(agg._count, 2);
    assert.strictEqual(agg._sum.views, 125);
    assert.strictEqual(agg._avg.views, 62.5);
    assert.ok(agg._max.updatedAt instanceof Date);
    const groups = await orm.user.groupBy({ by: ['role'], _count: { _all: true }, _avg: { age: true }, orderBy: { role: 'asc' } });
    assert.deepStrictEqual(groups, [{ role: 'admin', _count: { _all: 1 }, _avg: { age: 85 } }, { role: 'member', _count: { _all: 1 }, _avg: { age: 36 } }]);
    await db.close();
  });

  test('file fields store content in blob storage', async () => {
    const db = new Antopus(':memory:');
    const orm = db.orm({ Doc: { id: t.id(), title: t.string(), file: t.file('docs').optional() } });
    const doc = await orm.doc.create({ data: { title: 'Readme', file: { data: 'hello world', contentType: 'text/plain' } } });
    assert.deepStrictEqual({ ...doc.file!, etag: undefined }, { bucket: 'docs', key: 'Doc/1/file', size: 11, contentType: 'text/plain', etag: undefined });
    assert.strictEqual(new TextDecoder().decode((await orm.$download(doc.file!))!.data), 'hello world');
    await orm.doc.update({ where: { id: doc.id }, data: { file: new TextEncoder().encode('v2') } });
    assert.strictEqual(new TextDecoder().decode((await orm.$download(doc.file!))!.data), 'v2');
    await orm.doc.delete({ where: { id: doc.id } });
    assert.strictEqual(await db.storage.bucket('docs').stat('Doc/1/file'), null, 'file deleted with its record');
    await db.close();
  });
});

describe('ORM: automatic schema changes', () => {
  test('new fields and indexes are added on start; existing data is kept and filled with defaults', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-orm-'));
    const file = path.join(dir, 'app.db');
    let db = new Antopus(file);
    const v1 = db.orm({ Item: { id: t.id(), name: t.string() } });
    await v1.item.createMany({ data: [{ name: 'a' }, { name: 'b' }] });
    await db.close();

    db = new Antopus(file);
    const v2 = db.orm({
      Item: { id: t.id(), name: t.string().unique(), stock: t.int().default(10), note: t.string().optional(), kind: t.belongsTo('Kind').optional() },
      Kind: { id: t.id(), label: t.string(), items: t.hasMany('Item') },
    });
    const items = await v2.item.findMany({ orderBy: { id: 'asc' } });
    assert.deepStrictEqual(items.map(i => [i.name, i.stock, i.note, i.kindId]), [['a', 10, null, null], ['b', 10, null, null]]);
    await assert.rejects(v2.item.create({ data: { name: 'a' } }), (e: OrmError) => e.code === 'UNIQUE');
    const kind = await v2.kind.create({ data: { label: 'tools', items: { connect: [{ name: 'a' }] } }, include: { items: true } });
    assert.deepStrictEqual(kind.items.map(i => i.name), ['a']);
    await db.close();

    // A unique field whose data has duplicates cannot be added: the schema change fails, data is untouched
    db = new Antopus(file);
    await db.run('INSERT INTO Item (name, stock) VALUES (?, ?);', ['dupe', 1]);
    await db.run('INSERT INTO Item (name, stock) VALUES (?, ?);', ['other', 1]);
    const v3 = db.orm({ Item: { id: t.id(), name: t.string(), stock: t.int().unique() } });
    await assert.rejects(v3.item.count(), /Cannot create unique index/);
    assert.strictEqual((await db.query('SELECT * FROM Item;')).rows.length, 4);
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('schema mistakes are reported clearly', () => {
    const db = new Antopus(':memory:');
    assert.throws(() => db.orm({ A: { name: t.string() } }), /needs a primary key/);
    assert.throws(() => db.orm({ A: { id: t.id(), bs: t.hasMany('B') }, B: { id: t.id() } }), /needs a matching belongsTo on B/);
    assert.throws(() => db.orm({ A: { id: t.id(), b: t.belongsTo('Nope') } } as any), /unknown model "Nope"/);
  });
});
