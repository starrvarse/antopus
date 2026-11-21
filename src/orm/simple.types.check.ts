// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Compile-time checks of the simple API's types (tsc --noEmit runs them; nothing here executes)
import { antopus, t, type FileRef, type Json } from '../index.js';

type IsAny<T> = 0 extends 1 & T ? true : false;
type Expect<T extends true> = T;
type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

const db = antopus(':memory:', {
  User: {
    email: 'string unique email',
    name: 'string?',
    role: 'admin | member = member',
    password: 'password',
    phone: 'string? encrypted lookup',
    age: 'int? min(0) max(150)',
    handle: 'string regex(/^[a-z]+$/) unique',
    meta: 'json = {}',
    prefs: t.json<{ theme: 'dark' | 'light' }>().optional(),
    avatar: 'file(avatars)?',
    posts: 'Post[]',
    team: 'Team?',
  },
  Post: {
    title: 'string search',
    body: 'text search embed',
    views: 'int = 0',
    score: 'number?',
    published: 'bool = false',
    publishedAt: 'date?',
    author: 'User',
    tags: 'Tag[]',
    $softDelete: true,
    $history: true,
  },
  Tag: { label: 'string unique', posts: 'Post[]' },
  Team: { id: 'uuid', name: 'string', members: 'User[]' },
  Session: { token: 'string unique', user: 'User', $ttl: 'expiresAt' },
});

async function rows() {
  const users = await db.user.find();
  type U = (typeof users)[number];
  type _1 = Expect<Equal<IsAny<U>, false>>;
  type _2 = Expect<Equal<U['id'], number>>;
  type _3 = Expect<Equal<U['email'], string>>;
  type _4 = Expect<Equal<U['name'], string | null>>;
  type _5 = Expect<Equal<U['role'], 'admin' | 'member'>>;
  type _6 = Expect<Equal<U['age'], number | null>>;
  type _7 = Expect<Equal<U['meta'], Json>>;
  type _8 = Expect<Equal<U['prefs'], { theme: 'dark' | 'light' } | null>>;
  type _9 = Expect<Equal<U['avatar'], FileRef | null>>;
  type _10 = Expect<Equal<U['teamId'], string | null>>;
  type _11 = Expect<Equal<U['createdAt'], Date>>;
  type _12 = Expect<Equal<U['updatedAt'], Date>>;
  type _13 = Expect<Equal<'password' extends keyof U ? true : false, false>>;
  type _14 = Expect<Equal<'posts' extends keyof U ? true : false, false>>;
  type _15 = Expect<Equal<U['phone'], string | null>>;

  const post = await db.post.get(1);
  type P = NonNullable<typeof post>;
  type _16 = Expect<Equal<P['authorId'], number>>;
  type _17 = Expect<Equal<P['deletedAt'], Date | null>>;
  type _18 = Expect<Equal<P['score'], number | null>>;
  type _19 = Expect<Equal<P['published'], boolean>>;

  const team = await db.team.first();
  type _20 = Expect<Equal<NonNullable<typeof team>['id'], string>>;
  const session = await db.session.first();
  type _21 = Expect<Equal<NonNullable<typeof session>['expiresAt'], Date | null>>;
}
void rows;

async function relations() {
  const posts = await db.post.where({ published: true }).with('author', 'tags').sort('-views', 'title').limit(10).skip(5);
  type P = (typeof posts)[number];
  type _1 = Expect<Equal<P['author']['email'], string>>;
  type _2 = Expect<Equal<P['tags'][number]['label'], string>>;
  type _3 = Expect<Equal<IsAny<P['author']>, false>>;

  // Two levels deep
  const users = await db.user.find().with('posts.tags', 'team');
  type U = (typeof users)[number];
  type _4 = Expect<Equal<U['posts'][number]['tags'][number]['label'], string>>;
  type _5 = Expect<Equal<U['team'], { id: string; name: string; createdAt: Date; updatedAt: Date } | null>>;
  type _6 = Expect<Equal<'tags' extends keyof U ? true : false, false>>;

  // A soft-deleted record is not loaded, so a required link to such a model may read null
  const tags = await db.tag.find().with('posts.author');
  type T = (typeof tags)[number];
  type _7 = Expect<Equal<T['posts'][number]['author']['email'], string>>;

  // select picks fields; with() adds relations
  const picked = await db.post.find({ views: { gt: 10 } }).select('title', 'views').with('author');
  type S = (typeof picked)[number];
  type _8 = Expect<Equal<keyof S, 'title' | 'views' | 'author'>>;

  const one = await db.user.get('ada', { with: ['posts'] });
  type _9 = Expect<Equal<NonNullable<typeof one>['posts'][number]['title'], string>>;

  const first = await db.post.where({ author: { email: 'a@x.io' } }).first();
  type _10 = Expect<Equal<NonNullable<typeof first>['title'], string>>;
  const n: number = await db.post.where({ tags: { label: 'x' } }).count();
  const e: boolean = await db.post.exists({ tags: { every: { label: 'x' } } });
  void n, e;

  // The chain is a thenable: Promise.all and .then see the rows
  const [a, b] = await Promise.all([db.tag.find(), db.user.find().with('team')]);
  type _11 = Expect<Equal<(typeof a)[number]['label'], string>>;
  type _12 = Expect<Equal<(typeof b)[number]['team'], { id: string; name: string; createdAt: Date; updatedAt: Date } | null>>;
  const titles: string[] = await db.post.find().then(list => list.map(p => p.title));
  void titles;

  // @ts-expect-error not a relation of Post
  db.post.find().with('comments');
  // @ts-expect-error not a relation of Tag (second level)
  db.user.find().with('posts.author.bogus');
  // @ts-expect-error not a field of Post
  db.post.find().sort('-nope');
  // @ts-expect-error not a field of Post
  db.post.find().select('nope');
}
void relations;

async function inputs() {
  await db.user.add({ email: 'a@x.io', handle: 'ada', password: 'secret' });
  await db.user.add({ email: 'a@x.io', handle: 'ada', password: 'secret', role: 'admin', name: null, age: 3, team: { name: 'Core' } });
  await db.post.add({ title: 'Hi', body: 'b', author: 1, tags: ['intro', { label: 'news' }, 3] });
  await db.post.add({ title: 'Hi', body: 'b', author: { email: 'a@x.io' }, publishedAt: '2026-01-01' });
  await db.post.add({ title: 'Hi', body: 'b', author: { email: 'new@x.io', handle: 'new', password: 'pw' } });
  // Records made through a has-many list need not link back (the link is set for them)
  await db.user.add({ email: 'a@x.io', handle: 'ada', password: 'pw', posts: [{ title: 'Hi', body: 'b' }, 7] });
  await db.user.set(1, { posts: { add: [{ title: 'Hi', body: 'b' }] } });
  // @ts-expect-error but they still need their own required fields
  await db.user.add({ email: 'a@x.io', handle: 'ada', password: 'pw', posts: [{ title: 'Hi' }] });
  await db.post.set(1, { views: { increment: 1 }, tags: { add: ['x'], remove: [2] } });
  const count: number = await db.post.set({ published: false }, { published: true });
  const row = await db.post.set(1, { title: 'New' });
  type _1 = Expect<Equal<typeof row.title, string>>;
  await db.user.upsert({ email: 'a@x.io' }, { handle: 'ada', password: 'pw' });
  const ok: boolean = await db.user.verify({ email: 'a@x.io' }, 'secret');
  const history = await db.post.history(1);
  type _2 = Expect<Equal<(typeof history)[number]['data']['title'], string>>;
  type _3 = Expect<Equal<(typeof history)[number]['action'], 'add' | 'set' | 'remove' | 'restore'>>;
  await db.post.remove(1);
  await db.post.remove({ views: 0 }, { hard: true });
  await db.post.restore(1);
  const hits = await db.post.search('hello', { where: { published: true }, limit: 5 });
  type _4 = Expect<Equal<(typeof hits)[number]['_score'], number>>;
  void count, ok;

  // @ts-expect-error email is required
  await db.user.add({ handle: 'ada', password: 'pw' });
  // @ts-expect-error a password is required
  await db.user.add({ email: 'a@x.io', handle: 'ada' });
  // @ts-expect-error the author is required
  await db.post.add({ title: 'Hi', body: 'b' });
  // @ts-expect-error views is a number
  await db.post.add({ title: 'Hi', body: 'b', author: 1, views: 'many' });
  // @ts-expect-error not a field
  await db.post.add({ title: 'Hi', body: 'b', author: 1, titel: 'typo' });
  // @ts-expect-error not one of the enum values
  await db.user.add({ email: 'a@x.io', handle: 'ada', password: 'pw', role: 'owner' });
  // @ts-expect-error updatedAt is set by the database
  await db.post.set(1, { updatedAt: new Date() });
  // @ts-expect-error a required link cannot be emptied
  await db.post.set(1, { author: null });
  // @ts-expect-error tags is a list
  await db.post.add({ title: 'Hi', body: 'b', author: 1, tags: 'intro' });
}
void inputs;

async function filters() {
  await db.post.find({ title: 'a', views: [1, 2, 3], published: true });
  await db.post.find({ views: { gt: 1, lte: 5 }, title: { startsWith: 'He', not: 'Hello' }, publishedAt: { gte: '2026-01-01' } });
  await db.post.find({ or: [{ views: 0 }, { published: true }], not: { title: 'x' }, and: [{ score: null }] });
  await db.post.find({ author: { email: { endsWith: '@x.io' } }, tags: { some: { label: 'a' }, none: { label: 'b' } } });
  await db.user.find({ posts: { title: 'x' }, team: null, teamId: 'abc' });
  await db.post.find({ authorId: [1, 2] });

  // @ts-expect-error not a field
  await db.post.find({ titel: 'x' });
  // @ts-expect-error views is a number
  await db.post.find({ views: 'x' });
  // @ts-expect-error gt takes a number here
  await db.post.find({ views: { gt: 'x' } });
  // @ts-expect-error passwords cannot be filtered on
  await db.user.find({ password: 'x' });
  // @ts-expect-error not a field of User
  await db.post.find({ author: { nope: 1 } });
}
void filters;

// Mixed with t.* fields; and a schema with an unknown type word is a type error
const mixed = antopus(':memory:', {
  Item: { id: t.uuid(), name: t.string().unique(), qty: 'int = 1', owner: t.belongsTo('Owner').optional() },
  Owner: { name: 'string', items: t.hasMany('Item') },
});
async function mixedTypes() {
  const item = await mixed.item.get('x');
  type I = NonNullable<typeof item>;
  type _1 = Expect<Equal<I['id'], string>>;
  type _2 = Expect<Equal<I['qty'], number>>;
  type _3 = Expect<Equal<I['ownerId'], number | null>>;
  await mixed.item.add({ name: 'a', owner: 1 });
  // @ts-expect-error name is required
  await mixed.item.add({ qty: 2 });
}
void mixedTypes;

// @ts-expect-error "strng" is neither a type nor a model
antopus(':memory:', { A: { name: 'strng' } });
// @ts-expect-error "Bogus" is not a model of the schema
antopus(':memory:', { A: { other: 'Bogus' } });
// @ts-expect-error "Bogus[]" is not a model of the schema
antopus(':memory:', { A: { others: 'Bogus[]' } });

// No schema: SQL and the rest still work
const bare = antopus(':memory:');
async function bareDb() {
  const r: Record<string, any>[] = await bare.sql`SELECT 1 AS one`;
  void r;
  await bare.ready;
}
void bareDb;

// Step 7: live queries, key-value, backup, check
async function everyday() {
  const off: () => void = db.post.watch({ published: true }, e => {
    type _row = Expect<Equal<typeof e.row.title, string>>;
    const kind: 'add' | 'set' | 'remove' = e.type;
    const views: number | undefined = e.old?.views;
    void kind;
    void views;
  });
  off();
  db.user.watch(e => void e.row.email, { pollMs: 100, onError: err => void err });
  // @ts-expect-error "nope" is not a field of Post
  db.post.watch({ nope: 1 }, () => {});
  // @ts-expect-error the callback is required
  db.post.watch({ published: true });
  const offTable = db.watch('Post', e => void e.row.anything);
  offTable();
  db.as({ user: 1 }).post.watch(e => void e.row.views);
  await db.kv.set('k', { a: [1, 'two', null] }, { ttl: 1000 });
  await db.kv.set('bytes', new Uint8Array(1));
  // @ts-expect-error functions are not values the store can keep
  await db.kv.set('f', () => 1);
  const n: number = await db.kv.incr('n', 2);
  const v = await db.kv.ns('sessions').get<{ user: number }>('s1');
  const user: number | undefined = v?.user;
  const keys: string[] = await db.as({}).kv.keys('pre');
  const b = await db.backup('/tmp/x.arifdb');
  const file: string = b.file;
  const c = await db.check();
  const ok: boolean = c.ok;
  void n, user, keys, file, ok;
}
void everyday;
