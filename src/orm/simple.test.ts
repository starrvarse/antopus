// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, after } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { antopus, t, OrmError, isEncryptedValue, isPasswordHash } from '../index.js';

// Key files (encrypted and password fields) go to a folder of this test run
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-simple-home-'));
process.env.ANTOPUS_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const FIELD_KEY = '3c'.repeat(32);

const shop = {
  User: {
    email: 'string unique email',
    name: 'string?',
    role: 'admin | member = member',
    password: 'password min(4)',
    phone: 'string? encrypted lookup',
    age: 'int? min(0) max(150)',
    site: 'string? url',
    posts: 'Post[]',
    team: 'Team?',
  },
  Post: {
    title: 'string search min(1)',
    body: 'text? search embed',
    views: 'int = 0',
    published: 'bool = false',
    meta: 'json?',
    author: 'User',
    tags: 'Tag[]',
  },
  Tag: { label: 'string unique', posts: 'Post[]' },
  Team: { id: 'uuid', name: 'string unique', members: 'User[]' },
} as const;

function open() {
  return antopus(':memory:', shop, { fieldKey: FIELD_KEY });
}

async function seed() {
  const db = open();
  const ada = await db.user.add({ email: 'ada@x.io', name: 'Ada', password: 'pw-ada', age: 36, posts: [{ title: 'Engines', published: true, views: 120, tags: ['math', 'history'] }, { title: 'Draft', views: 5 }] });
  const bob = await db.user.add({ email: 'bob@x.io', password: 'pw-bob', team: { name: 'Core' }, posts: [{ title: 'Hello', published: true, views: 50, tags: ['math'] }] });
  return { db, ada, bob };
}

async function rejects(promise: PromiseLike<unknown>, code: string, ...parts: (string | RegExp)[]): Promise<OrmError> {
  try {
    await promise;
  } catch (err: any) {
    assert.ok(err instanceof OrmError, `expected an OrmError, got ${err?.stack ?? err}`);
    assert.strictEqual(err.code, code, err.message);
    for (const p of parts) assert.match(err.message, typeof p === 'string' ? new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : p);
    return err;
  }
  assert.fail('expected the call to fail');
}

describe('antopus(): opening', () => {
  test('returns at once; the first call waits for setup', async () => {
    const db = antopus(':memory:', { Note: { text: 'string' } });
    assert.ok(db.note);
    const note = await db.note.add({ text: 'hi' });
    assert.deepStrictEqual([note.id, note.text], [1, 'hi']);
    assert.ok(note.createdAt instanceof Date && note.updatedAt instanceof Date);
    await db.ready;
    await db.close();
  });

  test('a bad schema surfaces from the first call and from db.ready, never as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const bad = antopus(':memory:', { User: { email: 'string uniqe' } } as any);
      // Nobody awaits anything for a while
      await new Promise(r => setTimeout(r, 30));
      await rejects(bad.user.find() as any, 'SCHEMA', 'User.email', '"uniqe" is not understood');
      await rejects(bad.user.add({} as any), 'SCHEMA', '"uniqe"');
      await rejects(bad.ready, 'SCHEMA', 'User.email');
      await rejects(bad.sql`SELECT 1`, 'SCHEMA');
      await bad.close();
      const unknownModel = antopus(':memory:', { Post: { author: 'Usr' } } as any);
      await rejects(unknownModel.ready, 'SCHEMA', 'Post.author', '"Usr"');
      await unknownModel.close();
      await new Promise(r => setTimeout(r, 30));
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('works with no schema: SQL, the sql tag, storage', async () => {
    const db = antopus(':memory:');
    await db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER)');
    await db.query('INSERT INTO kv (k, v) VALUES (?, ?)', ['a', 1]);
    const evil = "a' OR '1'='1";
    assert.deepStrictEqual(await db.sql`SELECT v FROM kv WHERE k = ${evil}`, []);
    assert.deepStrictEqual(await db.sql`SELECT v FROM kv WHERE k = ${'a'}`, [{ v: 1 }]);
    assert.deepStrictEqual(await db.sql`SELECT k FROM kv WHERE k IN (${['a', 'b']})`, [{ k: 'a' }]);
    assert.deepStrictEqual(await db.sql`SELECT k FROM kv WHERE k IN (${[]})`, []);
    assert.strictEqual(db.about().name, 'Antopus');
    assert.ok(db.storage && db.search && db.$db);
    await db.close();
  });

  test('t.* fields mix with schema strings', async () => {
    const db = antopus(':memory:', {
      Item: { id: t.uuid(), name: t.string().unique(), qty: 'int = 1', owner: t.belongsTo('Owner').optional() },
      Owner: { name: 'string', items: t.hasMany('Item') },
    });
    const owner = await db.owner.add({ name: 'Ann' });
    const item = await db.item.add({ name: 'lamp', owner: owner.id });
    assert.match(item.id, /^[0-9a-f-]{36}$/);
    assert.deepStrictEqual([item.qty, item.ownerId], [1, owner.id]);
    const withItems = await db.owner.get(owner.id, { with: ['items'] });
    assert.deepStrictEqual(withItems!.items.map(i => i.name), ['lamp']);
    await db.close();
  });

  test('a file on disk keeps its data and its schema across opens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-simple-file-'));
    try {
      const file = path.join(dir, 'shop.arifdb');
      let db = antopus(file, { Note: { text: 'string' } });
      await db.note.add({ text: 'kept' });
      await db.close();
      // A field added later: old rows read its default
      db = antopus(file, { Note: { text: 'string', stars: 'int = 3', tag: 'string?' } }) as any;
      const notes = await (db as any).note.find();
      assert.deepStrictEqual(notes.map((n: any) => [n.text, n.stars, n.tag]), [['kept', 3, null]]);
      await db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Simple API: methods', () => {
  test('add returns the record with id, defaults and foreign keys; passwords never come back', async () => {
    const { db, ada } = await seed();
    assert.deepStrictEqual([ada.id, ada.email, ada.role, ada.age, ada.phone], [1, 'ada@x.io', 'member', 36, null]);
    assert.ok(!('password' in ada));
    const post = await db.post.add({ title: 'New', author: ada.id });
    assert.deepStrictEqual([post.views, post.published, post.authorId, post.meta], [0, false, 1, null]);
    await rejects(db.post.add({ title: 'x' } as any), 'VALIDATION', 'Missing required relation Post.author');
    await rejects(db.user.add({ email: 'bad', password: 'pwpw' }), 'VALIDATION', 'User.email', 'an email address');
    await rejects(db.user.add({ email: 'a@b.co', password: 'pw' }), 'VALIDATION', 'User.password', 'at least 4 characters', 'something else');
    await rejects(db.user.add({ email: 'a@b.co', password: 'pwpw', age: 200 }), 'VALIDATION', 'User.age', 'at most 150');
    await rejects(db.user.add({ email: 'a@b.co', password: 'pwpw', site: 'javascript:alert(1)' }), 'VALIDATION', 'User.site', 'http or https URL');
    await rejects(db.user.add({ email: 'a@b.co', password: 'pwpw', role: 'owner' as any }), 'VALIDATION', 'User.role');
    await rejects(db.user.add({ email: 'ada@x.io', password: 'pwpw' }), 'UNIQUE', 'User.email');
    await rejects(db.post.add({ title: '', author: 1 }), 'VALIDATION', 'at least 1 characters');
    await rejects(db.post.add({ title: 'x', author: 1, nope: 1 } as any), 'VALIDATION', 'Unknown field "nope"');
    await rejects(db.post.add(JSON.parse('{"title":"x","author":1,"__proto__":{"admin":true}}')), 'VALIDATION', '"__proto__" is not allowed');
    await db.close();
  });

  test('addMany adds all or nothing and returns the records in order', async () => {
    const { db } = await seed();
    const tags = await db.tag.addMany([{ label: 'z' }, { label: 'y' }, { label: 'x' }]);
    assert.deepStrictEqual(tags.map(t => t.label), ['z', 'y', 'x']);
    assert.ok(tags.every(t => typeof t.id === 'number'));
    await rejects(db.tag.addMany([{ label: 'w' }, { label: 'z' }]), 'UNIQUE');
    assert.strictEqual(await db.tag.count({ label: 'w' }), 0);
    await rejects(db.tag.addMany('nope' as any), 'VALIDATION', 'takes a list');
    await db.close();
  });

  test('get by id, by the unique text field, by an object; null when missing', async () => {
    const { db, bob } = await seed();
    assert.strictEqual((await db.user.get(1))!.email, 'ada@x.io');
    assert.strictEqual((await db.user.get('bob@x.io'))!.id, bob.id);
    assert.strictEqual((await db.user.get({ email: 'bob@x.io' }))!.id, bob.id);
    assert.strictEqual(await db.user.get(99), null);
    assert.strictEqual(await db.user.get('nobody@x.io'), null);
    const team = (await db.team.get({ name: 'Core' }))!;
    assert.strictEqual((await db.team.get(team.id))!.name, 'Core');
    // A string is the id of a uuid model (its unique fields are named with an object)
    assert.strictEqual(await db.team.get('Core'), null);
    const withPosts = (await db.user.get(1, { with: ['posts'], select: ['email'] }))!;
    assert.deepStrictEqual(Object.keys(withPosts).sort(), ['email', 'posts']);
    await rejects(db.post.get('Engines'), 'VALIDATION', 'Post has no unique text field');
    await rejects(db.user.get({ name: 'Ada' } as any), 'VALIDATION', 'does not name one User');
    await rejects(db.team.get(5 as any), 'VALIDATION', 'Team ids are text (uuid)');
    await db.close();
  });

  test('find, first, count, exists', async () => {
    const { db } = await seed();
    assert.deepStrictEqual((await db.post.find()).map(p => p.title), ['Engines', 'Draft', 'Hello']);
    assert.deepStrictEqual((await db.post.find({ published: true }, { sort: ['-views'], limit: 1 })).map(p => p.title), ['Engines']);
    assert.strictEqual((await db.post.first({ views: { lt: 10 } }))!.title, 'Draft');
    assert.strictEqual(await db.post.first({ views: 1234 }), null);
    assert.strictEqual(await db.post.count(), 3);
    assert.strictEqual(await db.post.count({ published: true }), 2);
    assert.strictEqual(await db.post.exists({ title: 'Hello' }), true);
    assert.strictEqual(await db.post.exists({ title: 'Nope' }), false);
    assert.strictEqual(await db.post.where({ published: true }).skip(1).count(), 1);
    assert.strictEqual(await db.post.where({ published: true }).limit(1).count(), 1);
    assert.strictEqual(await db.post.where({ published: true }).skip(5).exists(), false);
    await db.close();
  });

  test('set one record or every match; numbers take operations', async () => {
    const { db } = await seed();
    const post = await db.post.set(1, { views: { increment: 5 }, title: 'Engines 2' });
    assert.deepStrictEqual([post.views, post.title], [125, 'Engines 2']);
    assert.ok(post.updatedAt.getTime() >= post.createdAt.getTime());
    assert.strictEqual(await db.post.set({ published: false }, { published: true }), 1);
    assert.strictEqual(await db.post.count({ published: true }), 3);
    const user = await db.user.set('bob@x.io', { name: 'Bob' });
    assert.strictEqual(user.name, 'Bob');
    await rejects(db.post.set(99, { views: 1 }), 'NOT_FOUND', 'No Post with id 99');
    await rejects(db.user.set('nobody@x.io', { name: 'x' }), 'NOT_FOUND', 'No User with email "nobody@x.io"');
    await rejects(db.post.set(1, { id: 5 } as any), 'VALIDATION', 'primary key');
    await db.close();
  });

  test('remove one record (returned) or every match (counted), with cascades from the engine', async () => {
    const { db } = await seed();
    const draft = await db.post.remove(2);
    assert.strictEqual(draft.title, 'Draft');
    assert.strictEqual(await db.post.get(2), null);
    // Posts still point at Ada (required belongs-to): removal is refused, like the builder API
    await rejects(db.user.remove(1), 'RESTRICT', 'Cannot delete User 1');
    assert.strictEqual(await db.post.remove({ author: { email: 'ada@x.io' } }), 1);
    assert.strictEqual((await db.user.remove('ada@x.io')).name, 'Ada');
    await rejects(db.user.remove(1), 'NOT_FOUND', 'No User with id 1');
    // Links of many-to-many are removed with the record
    assert.deepStrictEqual((await db.tag.find().with('posts')).map(t => [t.label, t.posts.length]), [['math', 1], ['history', 0]]);
    await db.close();
  });

  test('upsert changes the record a unique value names, or adds it', async () => {
    const { db } = await seed();
    const updated = await db.user.upsert({ email: 'ada@x.io' }, { name: 'Ada L.' });
    assert.deepStrictEqual([updated.id, updated.name], [1, 'Ada L.']);
    const added = await db.user.upsert({ email: 'cy@x.io' }, { name: 'Cy', password: 'pw-cy' });
    assert.deepStrictEqual([added.email, added.name], ['cy@x.io', 'Cy']);
    const byString = await db.tag.upsert('new-tag', {});
    assert.strictEqual(byString.label, 'new-tag');
    assert.strictEqual(await db.user.count(), 3);
    await db.close();
  });

  test('search ranks by text; filters and with apply; semantic modes need embed fields', async () => {
    const { db } = await seed();
    const hits = await db.post.search('engines', { with: ['author'] });
    assert.deepStrictEqual(hits.map(h => [h.title, h.author.email]), [['Engines', 'ada@x.io']]);
    assert.ok(hits[0]._score > 0);
    assert.deepStrictEqual(await db.post.search('engines', { where: { published: false } }), []);
    // Step 6: semantic and hybrid modes work (embed fields, built-in embedder); unknown modes and models without embed fields are refused
    await rejects(db.post.search('x', { mode: 'bogus' as any }), 'VALIDATION', "mode must be 'hybrid', 'semantic' or 'text'");
    await rejects(db.tag.search('x', { mode: 'semantic' }), 'VALIDATION', 'needs fields marked embed');
    await rejects(db.tag.search('x'), 'VALIDATION', 'no searchable fields');
    await db.close();
  });

  test('verify checks a password field by id or unique value', async () => {
    const { db } = await seed();
    assert.strictEqual(await db.user.verify(1, 'pw-ada'), true);
    assert.strictEqual(await db.user.verify('ada@x.io', 'pw-ada'), true);
    assert.strictEqual(await db.user.verify({ email: 'bob@x.io' }, 'pw-ada'), false);
    assert.strictEqual(await db.user.verify(99, 'pw-ada'), false);
    await rejects(db.post.verify(1, 'x'), 'VALIDATION', 'Post has no password field');
    // The stored value is a hash
    const [raw] = await db.sql`SELECT password FROM User WHERE id = ${1}`;
    assert.ok(isPasswordHash(raw.password));
    await rejects(db.user.find({ password: 'pw-ada' } as any), 'VALIDATION', 'is a password');
    await db.close();
  });

  test('encrypted lookup fields: stored encrypted, found by exact match only', async () => {
    const { db } = await seed();
    await db.user.set(1, { phone: '+91 555 0100' });
    const [raw] = await db.sql`SELECT phone FROM User WHERE id = ${1}`;
    assert.ok(isEncryptedValue(raw.phone));
    assert.strictEqual((await db.user.first({ phone: '+91 555 0100' }))!.email, 'ada@x.io');
    assert.strictEqual((await db.user.get(1))!.phone, '+91 555 0100');
    await rejects(db.user.find({ phone: { startsWith: '+91' } }) as any, 'VALIDATION', 'is encrypted');
    await rejects(db.user.find().sort('phone') as any, 'VALIDATION', 'is encrypted and cannot be ordered by');
    await db.close();
  });

  test('files: a file(bucket) field stores the content in blob storage', async () => {
    const db = antopus(':memory:', { Doc: { name: 'string', scan: 'file(scans)?' } });
    const doc = await db.doc.add({ name: 'a', scan: { data: 'hello', contentType: 'text/plain' } });
    assert.deepStrictEqual([doc.scan!.bucket, doc.scan!.size, doc.scan!.contentType], ['scans', 5, 'text/plain']);
    const file = await db.storage.bucket('scans').download(doc.scan!.key);
    assert.strictEqual(new TextDecoder().decode(file!.data), 'hello');
    await db.close();
  });
});

describe('Simple API: the chain', () => {
  test('where, with, sort, limit, skip, select', async () => {
    const { db } = await seed();
    const posts = await db.post.where({ published: true }).with('author', 'tags').sort('-views').limit(5);
    assert.deepStrictEqual(posts.map(p => [p.title, p.author.email, p.tags.map(t => t.label)]), [['Engines', 'ada@x.io', ['math', 'history']], ['Hello', 'bob@x.io', ['math']]]);
    const page = await db.post.find().sort('title').skip(1).limit(1).select('title', 'views');
    assert.deepStrictEqual(page, [{ title: 'Engines', views: 120 }]);
    const nested = await db.user.find().with('posts.tags', 'team').sort('email');
    assert.deepStrictEqual(nested.map(u => [u.email, u.team?.name ?? null, u.posts.map(p => p.tags.length)]), [['ada@x.io', null, [2, 0]], ['bob@x.io', 'Core', [1]]]);
    const both = await db.post.where({ views: { gt: 10 } }).where({ published: true }).sort('views');
    assert.deepStrictEqual(both.map(p => p.title), ['Hello', 'Engines']);
    // A field name in sort and select is checked
    await rejects(db.post.find().sort('-nope' as any) as any, 'VALIDATION', 'Cannot order Post by "nope"');
    await rejects(db.post.find().select('nope' as any) as any, 'VALIDATION', 'Post has no field "nope"');
    await rejects(db.post.find().with('nope' as any) as any, 'VALIDATION', 'Post has no relation "nope"');
    await rejects(db.post.find().with('author.nope' as any) as any, 'VALIDATION', 'User has no relation "nope"');
    assert.throws(() => db.post.find().limit(-1), /limit\(\) takes a whole number/);
    assert.throws(() => db.post.find().skip(1.5), /skip\(\) takes a whole number/);
    await db.close();
  });

  test('a chain is a proper thenable: runs once, works with Promise.all, then, catch and finally', async () => {
    const { db } = await seed();
    const query = db.post.where({ published: true });
    let runs = 0;
    const engine = (db.post as any).core.engine;
    const original = engine.findRows.bind(engine);
    engine.findRows = (...args: any[]) => {
      runs++;
      return original(...args);
    };
    const a = await query;
    const b = await query;
    assert.strictEqual(a, b);
    assert.strictEqual(runs, 1);
    // Not run until awaited
    const lazy = db.post.find();
    await new Promise(r => setTimeout(r, 5));
    assert.strictEqual(runs, 1);
    const [x, y] = await Promise.all([lazy, db.tag.find()]);
    assert.deepStrictEqual([x.length, y.length], [3, 2]);
    // One run for each of the two queries (the models share one engine)
    assert.strictEqual(runs, 3);
    assert.strictEqual(await db.post.find().then(list => list.length), 3);
    let finished = false;
    assert.strictEqual((await db.post.find().finally(() => (finished = true))).length, 3);
    assert.ok(finished);
    const caught = await db.post.find().sort('nope' as any).catch(err => err);
    assert.ok(caught instanceof OrmError);
    // Extending a chain makes a new one; the base stays as it was
    const base = db.post.find();
    const one = base.limit(1);
    assert.deepStrictEqual([(await base).length, (await one).length], [3, 1]);
    assert.strictEqual(Object.prototype.toString.call(base), '[object AntopusQuery]');
    engine.findRows = original;
    await db.close();
  });

  test('chain first, count, exists, set and remove', async () => {
    const { db } = await seed();
    assert.strictEqual((await db.post.where({ published: true }).sort('views').first())!.title, 'Hello');
    assert.strictEqual(await db.post.where({ tags: { label: 'math' } }).count(), 2);
    assert.strictEqual(await db.post.where({ tags: { label: 'none' } }).exists(), false);
    // set and remove with sort and limit work on exactly the records the chain returns
    assert.strictEqual(await db.post.find().sort('-views').limit(1).set({ title: 'Top' }), 1);
    assert.strictEqual((await db.post.get(1))!.title, 'Top');
    assert.strictEqual(await db.post.where({ views: { lt: 100 } }).set({ views: { multiply: 2 } }), 2);
    assert.deepStrictEqual((await db.post.find().sort('id')).map(p => p.views), [120, 10, 100]);
    assert.strictEqual(await db.post.where({ views: 10 }).remove(), 1);
    assert.strictEqual(await db.post.count(), 2);
    await db.close();
  });
});

describe('Simple API: filters', () => {
  test('values, lists, operators, not, or / and / not', async () => {
    const { db } = await seed();
    const titles = async (filter: any) => (await db.post.find(filter).sort('id')).map(p => p.title);
    assert.deepStrictEqual(await titles({ title: 'Hello' }), ['Hello']);
    assert.deepStrictEqual(await titles({ views: [5, 50] }), ['Draft', 'Hello']);
    assert.deepStrictEqual(await titles({ views: { gte: 50, lt: 120 } }), ['Hello']);
    assert.deepStrictEqual(await titles({ views: { in: [5], not: 5 } }), []);
    assert.deepStrictEqual(await titles({ views: { not: [5, 50] } }), ['Engines']);
    assert.deepStrictEqual(await titles({ views: { notIn: [5] } }), ['Engines', 'Hello']);
    assert.deepStrictEqual(await titles({ title: { startsWith: 'E' } }), ['Engines']);
    assert.deepStrictEqual(await titles({ title: { endsWith: 'lo' } }), ['Hello']);
    assert.deepStrictEqual(await titles({ title: { contains: 'ra' } }), ['Draft']);
    assert.deepStrictEqual(await titles({ title: { not: { startsWith: 'E' } } }), ['Draft', 'Hello']);
    assert.deepStrictEqual(await titles({ or: [{ views: 5 }, { title: 'Hello' }] }), ['Draft', 'Hello']);
    assert.deepStrictEqual(await titles({ and: [{ published: true }, { views: { gt: 60 } }] }), ['Engines']);
    assert.deepStrictEqual(await titles({ not: { published: true } }), ['Draft']);
    assert.deepStrictEqual(await titles({ not: [{ views: 5 }, { views: 50 }] }), ['Engines']);
    assert.deepStrictEqual(await titles({ body: null }), ['Engines', 'Draft', 'Hello']);
    assert.deepStrictEqual(await titles({ authorId: 2 }), ['Hello']);
    assert.deepStrictEqual(await titles({ authorId: [1] }), ['Engines', 'Draft']);
    await db.post.set(1, { meta: ['a', 'b'] });
    await db.post.set(2, { meta: { tags: ['a'], n: 1 } });
    assert.deepStrictEqual(await titles({ meta: { has: 'a' } }), ['Engines']);
    // A json field compares whole values: a list is the value itself, not "one of"
    assert.deepStrictEqual(await titles({ meta: ['a', 'b'] }), ['Engines']);
    assert.deepStrictEqual(await titles({ meta: { tags: ['a'], n: 1 } }), ['Draft']);
    await rejects(db.post.find({ titel: 'x' } as any) as any, 'VALIDATION', 'Unknown field "titel"');
    await rejects(db.post.find({ views: { above: 1 } } as any) as any, 'VALIDATION', 'unknown operator "above"');
    await rejects(db.post.find({ views: {} } as any) as any, 'VALIDATION', 'operator object is empty');
    await rejects(db.post.find({ or: { views: 1 } } as any) as any, 'VALIDATION', '"or" takes a list');
    await rejects(db.post.find(JSON.parse('{"constructor":{"x":1}}')) as any, 'VALIDATION', '"constructor" is not allowed');
    await rejects(db.post.find('x' as any) as any, 'VALIDATION', 'a filter must be an object');
    await db.close();
  });

  test('relation filters: belongs-to by nesting, lists by nesting (some) or some / every / none', async () => {
    const { db } = await seed();
    const emails = async (filter: any) => (await db.user.find(filter).sort('id')).map(u => u.email);
    const titles = async (filter: any) => (await db.post.find(filter).sort('id')).map(p => p.title);
    assert.deepStrictEqual(await titles({ author: { email: 'bob@x.io' } }), ['Hello']);
    assert.deepStrictEqual(await titles({ author: 1 }), ['Engines', 'Draft']);
    assert.deepStrictEqual(await titles({ author: { team: { name: 'Core' } } }), ['Hello']);
    assert.deepStrictEqual(await emails({ team: null }), ['ada@x.io']);
    assert.deepStrictEqual(await emails({ posts: { views: { gt: 100 } } }), ['ada@x.io']);
    assert.deepStrictEqual(await emails({ posts: { some: { published: false } } }), ['ada@x.io']);
    assert.deepStrictEqual(await emails({ posts: { every: { published: true } } }), ['bob@x.io']);
    assert.deepStrictEqual(await emails({ posts: { none: { tags: { label: 'history' } } } }), ['bob@x.io']);
    assert.deepStrictEqual(await titles({ tags: { label: 'math' }, author: { email: { endsWith: '@x.io' } } }), ['Engines', 'Hello']);
    assert.deepStrictEqual((await db.tag.find({ posts: { author: { email: 'bob@x.io' } } })).map(t => t.label), ['math']);
    await rejects(db.user.find({ posts: null } as any) as any, 'VALIDATION', 'filter a list with an object');
    await db.close();
  });
});

describe('Simple API: linking records', () => {
  test('a number or a unique string links an existing record; a missing one is an error naming it', async () => {
    const { db } = await seed();
    assert.strictEqual((await db.post.add({ title: 'a', author: 2 })).authorId, 2);
    assert.strictEqual((await db.post.add({ title: 'b', author: 'ada@x.io' })).authorId, 1);
    await rejects(db.post.add({ title: 'c', author: 99 }), 'NOT_FOUND', 'Post.author: no User with id 99');
    await rejects(db.post.add({ title: 'c', author: 'zed@x.io' }), 'NOT_FOUND', 'Post.author: no User with email "zed@x.io"');
    const team = (await db.team.get({ name: 'Core' }))!;
    assert.strictEqual((await db.user.set(1, { team: { id: team.id } })).teamId, team.id);
    await rejects(db.user.set(1, { team: 'Core' }), 'NOT_FOUND', 'User.team: no Team with id "Core"');
    await rejects(db.user.set(1, { team: { id: '00000000-0000-0000-0000-000000000000' } }), 'NOT_FOUND', 'User.team: no Team with id');
    await db.close();
  });

  test('an object with unique fields links the record they name, or creates one; an object without creates', async () => {
    const { db } = await seed();
    const linked = await db.post.add({ title: 'x', author: { email: 'bob@x.io', name: 'ignored' } as any });
    assert.strictEqual(linked.authorId, 2);
    assert.strictEqual((await db.user.get(2))!.name, null, 'linking does not change the record');
    const created = await db.post.add({ title: 'y', author: { email: 'cy@x.io', password: 'pw-cy' } });
    assert.strictEqual((await db.user.get(created.authorId))!.email, 'cy@x.io');
    const team = await db.user.set(1, { team: { name: 'Research' } });
    assert.strictEqual((await db.team.get(team.teamId!))!.name, 'Research');
    // An id with other fields could mean "link" or "create": refused
    await rejects(db.post.add({ title: 'z', author: { id: 1, email: 'ada@x.io' } as any }), 'VALIDATION', 'give { id } alone to link a User');
    await rejects(db.post.add({ title: 'z', author: [1] as any }), 'VALIDATION', 'Post.author: expected an id');
    await db.close();
  });

  test('two unique fields must name the same record', async () => {
    const db = antopus(':memory:', { Acct: { email: 'string unique', handle: 'string unique', notes: 'Note[]' }, Note: { text: 'string', acct: 'Acct' } });
    await db.acct.add({ email: 'a@x.io', handle: 'a' });
    await db.acct.add({ email: 'b@x.io', handle: 'b' });
    await rejects(db.note.add({ text: 'x', acct: { email: 'a@x.io', handle: 'b' } }), 'VALIDATION', 'names two different Acct records');
    await rejects(db.note.add({ text: 'x', acct: { email: 'a@x.io', handle: 'zz' } }), 'VALIDATION', 'matches Acct 1 by email but not by handle');
    await rejects(db.note.add({ text: 'x', acct: 'a@x.io' }), 'VALIDATION', 'several unique text fields (email, handle)');
    assert.strictEqual((await db.note.add({ text: 'x', acct: { handle: 'b' } })).acctId, 2);
    await db.close();
  });

  test('lists: strings link or create by the one unique text field; set replaces; add / remove change', async () => {
    const { db } = await seed();
    const post = await db.post.add({ title: 'Tagged', author: 1, tags: ['math', 'new', 'new', { label: 'other' }] });
    const tagsOf = async (id: number) => ((await db.post.get(id, { with: ['tags'] }))!.tags.map(t => t.label)).sort();
    assert.deepStrictEqual(await tagsOf(post.id), ['math', 'new', 'other']);
    assert.strictEqual(await db.tag.count(), 4);
    await db.post.set(post.id, { tags: ['history'] });
    assert.deepStrictEqual(await tagsOf(post.id), ['history']);
    await db.post.set(post.id, { tags: { add: ['math', 3], remove: ['history'] } });
    assert.deepStrictEqual(await tagsOf(post.id), ['math', 'new']);
    await rejects(db.post.set(post.id, { tags: { remove: ['ghost'] } }), 'NOT_FOUND', 'Post.tags: no Tag with label "ghost"');
    await rejects(db.post.set(post.id, { tags: 'math' as any }), 'VALIDATION', 'Post.tags takes a list');
    // Has-many: new children are created with the link; a list replaces (a required link cannot be dropped)
    const user = await db.user.add({ email: 'dee@x.io', password: 'pw-dee', posts: [{ title: 'One' }, { title: 'Two' }] });
    assert.deepStrictEqual((await db.post.find({ author: user.id }).sort('id')).map(p => p.title), ['One', 'Two']);
    await rejects(db.user.set(user.id, { posts: [] }), 'VALIDATION', 'Post.author is required');
    await rejects(db.user.add({ email: 'e@x.io', password: 'pw-ee', posts: ['Engines'] as any }), 'VALIDATION', 'Post has no unique text field');
    await db.close();
  });

  test('optional links can be emptied with null; required ones cannot', async () => {
    const { db } = await seed();
    assert.strictEqual((await db.user.set(2, { team: null })).teamId, null);
    await rejects(db.post.set(1, { author: null } as any), 'VALIDATION', 'Post.author is required');
    await rejects(db.post.add({ title: 'x', author: null } as any), 'VALIDATION', 'Post.author is required');
    await db.close();
  });
});

describe('Simple API: soft delete', () => {
  const schema = {
    User: { email: 'string unique', posts: 'Post[]', $softDelete: true },
    Post: { title: 'string', author: 'User', tags: 'Tag[]', $softDelete: true },
    Tag: { label: 'string unique', posts: 'Post[]' },
  } as const;

  test('remove marks the record; reads, counts and relation loads skip it; restore brings it back', async () => {
    const db = antopus(':memory:', schema);
    const ada = await db.user.add({ email: 'ada@x.io', posts: [{ title: 'A', tags: ['t'] }, { title: 'B' }] });
    const removed = await db.post.remove(1);
    assert.ok(removed.deletedAt instanceof Date);
    assert.strictEqual(await db.post.get(1), null);
    assert.strictEqual(await db.post.count(), 1);
    assert.strictEqual(await db.post.exists({ title: 'A' }), false);
    assert.deepStrictEqual((await db.post.find()).map(p => p.title), ['B']);
    assert.deepStrictEqual((await db.post.find().withDeleted()).map(p => p.title), ['A', 'B']);
    assert.strictEqual((await db.post.get(1, { withDeleted: true }))!.title, 'A');
    // Relation loads (has many, many-to-many) and relation filters
    assert.deepStrictEqual((await db.user.get(ada.id, { with: ['posts'] }))!.posts.map(p => p.title), ['B']);
    assert.deepStrictEqual((await db.tag.find().with('posts'))[0].posts, []);
    assert.deepStrictEqual(await db.tag.find({ posts: { title: 'A' } }), []);
    assert.strictEqual(await db.user.count({ posts: { title: 'A' } }), 0);
    // Belongs-to: a removed parent reads as null
    await db.user.remove(ada.id);
    assert.strictEqual((await db.post.find().with('author'))[0].author, null);
    assert.strictEqual(await db.post.count({ author: { email: 'ada@x.io' } }), 0);
    // Linking to a removed record is refused
    await rejects(db.post.add({ title: 'C', author: ada.id }), 'NOT_FOUND', 'no User with id 1');
    await rejects(db.post.add({ title: 'C', authorId: ada.id } as any), 'FOREIGN_KEY', 'was removed');
    // Restore
    assert.strictEqual((await db.user.restore(ada.id)).deletedAt, null);
    assert.strictEqual(await db.post.restore({ title: 'A' }), 1);
    assert.strictEqual(await db.post.count(), 2);
    assert.deepStrictEqual((await db.tag.find().with('posts'))[0].posts.map(p => p.title), ['A']);
    await db.close();
  });

  test('unique values stay taken by removed records; remove { hard: true } frees them', async () => {
    const db = antopus(':memory:', schema);
    await db.user.add({ email: 'ada@x.io' });
    await db.user.remove('ada@x.io');
    await rejects(db.user.add({ email: 'ada@x.io' }), 'UNIQUE', 'a removed record may hold it');
    // The removed record is not found by its unique value, so upsert tries to add and is refused the same way
    await rejects(db.user.upsert({ email: 'ada@x.io' }, {}), 'UNIQUE');
    // Remove for good (it was already soft-deleted)
    assert.strictEqual((await db.user.remove('ada@x.io', { hard: true })).email, 'ada@x.io');
    assert.strictEqual(await db.user.count({}), 0);
    assert.strictEqual((await db.user.find().withDeleted()).length, 0);
    assert.strictEqual((await db.user.add({ email: 'ada@x.io' })).id, 2);
    assert.strictEqual(await db.user.remove({ email: 'ada@x.io' }, { hard: true }), 1);
    await rejects(db.tag.restore(1), 'VALIDATION', 'Tag has no soft delete');
    await db.close();
  });

  test('a hard remove still sees soft-deleted children for its integrity rules', async () => {
    const db = antopus(':memory:', schema);
    const ada = await db.user.add({ email: 'ada@x.io', posts: [{ title: 'A' }] });
    await db.post.remove(1);
    // The removed post still points at Ada: removing Ada for good is refused (restrict)
    await rejects(db.user.remove(ada.id, { hard: true }), 'RESTRICT');
    await db.post.remove(1, { hard: true });
    await db.user.remove(ada.id, { hard: true });
    assert.strictEqual((await db.user.find().withDeleted()).length, 0);
    await db.close();
  });

  test('count with soft-deleted records agrees with a scan', async () => {
    const db = antopus(':memory:', { Item: { n: 'int index', $softDelete: true } });
    await db.item.addMany(Array.from({ length: 50 }, (_, i) => ({ n: i % 5 })));
    await db.item.remove({ n: 2 });
    await db.item.remove(1);
    assert.strictEqual(await db.item.count(), 39);
    assert.strictEqual((await db.item.find()).length, 39);
    assert.strictEqual(await db.item.count({ n: 3 }), 10);
    assert.strictEqual(await db.item.count({ n: 0 }), 9);
    assert.strictEqual(await db.item.find().withDeleted().count(), 50);
    await db.close();
  });
});

describe('Simple API: history', () => {
  test('every change is appended in the same transaction; reads decrypt; passwords are not kept', async () => {
    const db = antopus(':memory:', {
      Doc: { title: 'string', secret: 'string? encrypted', password: 'password?', owner: 'Owner?', $history: true, $softDelete: true },
      Owner: { name: 'string unique', docs: 'Doc[]' },
    }, { fieldKey: FIELD_KEY });
    const doc = await db.doc.add({ title: 'v1', secret: 's1', password: 'hunter22' });
    await db.doc.set(doc.id, { title: 'v2' });
    await db.doc.remove(doc.id);
    await db.doc.restore(doc.id);
    // Linking from the other side changes the doc's foreign key: noted too
    await db.owner.add({ name: 'Ann', docs: [doc.id] });
    const history = await db.doc.history(doc.id);
    assert.deepStrictEqual(history.map(h => h.action), ['add', 'set', 'remove', 'restore', 'set']);
    assert.deepStrictEqual(history.map(h => h.data.title), ['v1', 'v2', 'v2', 'v2', 'v2']);
    assert.strictEqual(history[0].data.secret, 's1');
    assert.ok(history[2].data.deletedAt instanceof Date);
    assert.strictEqual(history[3].data.deletedAt, null);
    assert.strictEqual(history[4].data.ownerId, 1);
    assert.deepStrictEqual(history[1].changed, ['title']);
    assert.ok(history.every(h => h.at instanceof Date && !('password' in h.data)));
    const rows = await db.sql`SELECT data FROM _antopus_history`;
    assert.ok(rows.every(r => !JSON.stringify(r.data).includes('s1') && !JSON.stringify(r.data).includes('hunter22')));
    // A change that rolls back leaves no history
    await assert.rejects(db.$tx(async tx => {
      await tx.doc.set(doc.id, { title: 'v3' });
      throw new Error('stop');
    }), /stop/);
    assert.strictEqual((await db.doc.history(doc.id)).length, 5);
    assert.strictEqual((await db.doc.get(doc.id))!.title, 'v2');
    // A hard remove is noted with the record as it was
    await db.owner.remove(1, { hard: true }).catch(() => {});
    await db.doc.remove(doc.id, { hard: true });
    const last = (await db.doc.history(doc.id)).at(-1)!;
    assert.deepStrictEqual([last.action, last.data.title], ['remove', 'v2']);
    await rejects(db.owner.history(1), 'VALIDATION', 'Owner keeps no history');
    await db.close();
  });
});

describe('Simple API: expiry ($ttl)', () => {
  test('records whose expiry date has passed are hidden at once, also from relation loads', async () => {
    const db = antopus(':memory:', { Session: { token: 'string unique', user: 'User', $ttl: 'expiresAt' }, User: { name: 'string', sessions: 'Session[]' } });
    const user = await db.user.add({ name: 'Ann' });
    const now = Date.now();
    await db.session.add({ token: 'old', user: user.id, expiresAt: new Date(now - 1000) });
    await db.session.add({ token: 'new', user: user.id, expiresAt: new Date(now + 60_000) });
    await db.session.add({ token: 'forever', user: user.id });
    assert.deepStrictEqual((await db.session.find().sort('token')).map(s => s.token), ['forever', 'new']);
    assert.strictEqual(await db.session.get('old'), null);
    assert.strictEqual(await db.session.count(), 2);
    assert.strictEqual(await db.session.exists({ token: 'old' }), false);
    assert.deepStrictEqual((await db.user.get(user.id, { with: ['sessions'] }))!.sessions.map(s => s.token).sort(), ['forever', 'new']);
    // Still in the table until the cleanup sweep (a later release) deletes it
    assert.strictEqual((await db.sql`SELECT COUNT(*) AS n FROM Session`)[0].n, 3);
    await db.close();
  });
});

describe('Simple API: transactions, row-level security, SQL', () => {
  test('$tx is all or nothing', async () => {
    const { db } = await seed();
    await assert.rejects(db.$tx(async tx => {
      await tx.tag.add({ label: 'temp' });
      await tx.post.add({ title: 'x', author: 99 });
    }), /no User with id 99/);
    assert.strictEqual(await db.tag.count({ label: 'temp' }), 0);
    const result = await db.$tx(async tx => (await tx.tag.add({ label: 'kept' })).label);
    assert.strictEqual(result, 'kept');
    await db.close();
  });

  test('db.as(ctx) scopes every read, relation load and SQL call', async () => {
    const { db } = await seed();
    db.$db.policy('Post', { for: ['SELECT'], using: (ctx: { userId?: number }, row: any) => row.published || row.authorId === ctx?.userId });
    const bob = db.as({ userId: 2 });
    assert.deepStrictEqual((await bob.post.find().sort('id')).map(p => p.title), ['Engines', 'Hello']);
    assert.strictEqual(await bob.post.count(), 2);
    assert.strictEqual(await bob.post.get(2), null);
    assert.deepStrictEqual((await bob.user.get(1, { with: ['posts'] }))!.posts.map(p => p.title), ['Engines']);
    assert.deepStrictEqual((await bob.sql`SELECT title FROM Post ORDER BY id`).map(r => r.title), ['Engines', 'Hello']);
    assert.strictEqual(await bob.post.exists({ title: 'Draft' }), false);
    // Links can only name records the context can see
    await rejects(bob.tag.add({ label: 'x', posts: [2] }), 'NOT_FOUND', 'no Post with id 2');
    const ada = db.as({ userId: 1 });
    assert.strictEqual(await ada.post.count(), 3);
    assert.deepStrictEqual((await bob.post.history(1).catch(e => e)).code, 'VALIDATION');
    await db.close();
  });

  test('sql`...` binds values as parameters; query and exec pass through', async () => {
    const { db } = await seed();
    const title = "Hello'; DROP TABLE Post; --";
    assert.deepStrictEqual(await db.sql`SELECT id FROM Post WHERE title = ${title}`, []);
    assert.strictEqual((await db.sql<{ n: number }>`SELECT COUNT(*) AS n FROM Post`)[0].n, 3);
    assert.strictEqual((await db.query('SELECT title FROM Post WHERE id = ?', [3])).rows[0].title, 'Hello');
    await db.exec('UPDATE Post SET views = 0');
    assert.strictEqual(await db.post.count({ views: 0 }), 3);
    await assert.rejects((db.sql as any)('SELECT 1'), /tagged template/);
    await db.close();
  });
});
