// One benchmark run for one engine: `tsx bench.mjs <antopus|prisma|drizzle> [out.json]`.
// run.mjs starts this once per engine per run (separate processes) and takes the medians.
import { rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, 'data');
const engine = process.argv[2];
const outFile = process.argv[3];

const N_USERS = 10_000;      // per insert step (two steps: one by one, bulk)
const N_GETS = 10_000;
const N_FINDS = 1_000;
const N_PARENTS = 1_000;
const CHILDREN = 10;
const LOAD_ALL_REPEATS = 5;
const N_SINGLE_LOADS = 1_000;
const N_COUNTS = 1_000;
const N_UPDATES = 10_000;
const CITIES = 100;          // each city ~1% of users
const WARM_USERS = 200;      // inserted before the measured steps (warm-up), kept in the table

// Same pseudo-random sequence for every engine.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = rng(42);
const int = (n) => Math.floor(rand() * n);
const city = (i) => `city-${i % CITIES}`;
const user = (i) => ({ email: `user${i}@bench.test`, name: `User ${i}`, age: 18 + (i * 7) % 60, city: city(i) });

function cleanup() {
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
}

// ---------------------------------------------------------------- adapters
// Each adapter offers the same operations; ids are numbers.

async function antopusAdapter() {
  const { antopus } = await import('@bigsur/antopus');
  const file = join(dataDir, 'antopus.arifdb');
  const db = antopus(file, {
    User: { email: 'string unique', name: 'string', age: 'int index', city: 'string index', posts: 'Post[]' },
    Post: { title: 'string', views: 'int', author: 'User' },
  }, { synchronous: 'normal' });
  await db.ready;
  return {
    name: 'antopus',
    tx: (fn) => db.$tx(() => fn()),
    addUser: (u) => db.user.add(u),
    addUsers: (list) => db.user.addMany(list),
    addPosts: (list) => db.post.addMany(list.map((p) => ({ title: p.title, views: p.views, author: p.authorId }))),
    getUser: (id) => db.user.get(id),
    findCity: (c) => db.user.find({ city: c }),
    loadParents: (maxId) => db.user.where({ id: { lte: maxId } }).with('posts'),
    loadParent: (id) => db.user.get(id, { with: ['posts'] }),
    countAll: () => db.user.count(),
    countCity: (c) => db.user.count({ city: c }),
    updateUser: (id, age) => db.user.set(id, { age }),
    close: () => db.close(),
    info: async () => ({ synchronous: 'normal (Antopus default; WAL always on)' }),
  };
}

function createTables(file, Database) {
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL'); // persistent in the file
  sqlite.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
  sqlite.close();
}

async function prismaAdapter() {
  const { default: Database } = await import('better-sqlite3');
  const file = join(dataDir, 'prisma.db');
  createTables(file, Database);
  const { PrismaClient } = await import('./generated/prisma/client.ts');
  const { PrismaBetterSqlite3 } = await import('@prisma/adapter-better-sqlite3');
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  await prisma.$connect();
  await prisma.$executeRawUnsafe('PRAGMA synchronous = NORMAL');
  let cx = prisma; // the client, or the transaction client inside tx()
  return {
    name: 'prisma',
    tx: async (fn) => prisma.$transaction(async (t) => { cx = t; try { return await fn(); } finally { cx = prisma; } }, { timeout: 600_000, maxWait: 60_000 }),
    addUser: (u) => cx.user.create({ data: u }),
    addUsers: (list) => cx.user.createMany({ data: list }),
    addPosts: (list) => cx.post.createMany({ data: list }),
    getUser: (id) => cx.user.findUnique({ where: { id } }),
    findCity: (c) => cx.user.findMany({ where: { city: c } }),
    loadParents: (maxId) => cx.user.findMany({ where: { id: { lte: maxId } }, include: { posts: true } }),
    loadParent: (id) => cx.user.findUnique({ where: { id }, include: { posts: true } }),
    countAll: () => cx.user.count(),
    countCity: (c) => cx.user.count({ where: { city: c } }),
    updateUser: (id, age) => cx.user.update({ where: { id }, data: { age } }),
    close: () => prisma.$disconnect(),
    info: async () => {
      const [j] = await prisma.$queryRawUnsafe('PRAGMA journal_mode');
      const [s] = await prisma.$queryRawUnsafe('PRAGMA synchronous');
      const [v] = await prisma.$queryRawUnsafe('SELECT sqlite_version() AS v');
      return { journal_mode: j.journal_mode, synchronous: Number(s.synchronous), sqlite: v.v };
    },
  };
}

async function drizzleAdapter() {
  const { default: Database } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const { sqliteTable, integer, text, index, uniqueIndex } = await import('drizzle-orm/sqlite-core');
  const { relations, eq, lte, count } = await import('drizzle-orm');
  const file = join(dataDir, 'drizzle.db');
  createTables(file, Database);

  const users = sqliteTable('User', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    email: text('email').notNull(),
    name: text('name').notNull(),
    age: integer('age').notNull(),
    city: text('city').notNull(),
  }, (t) => [uniqueIndex('User_email_key').on(t.email), index('User_age_idx').on(t.age), index('User_city_idx').on(t.city)]);
  const posts = sqliteTable('Post', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title').notNull(),
    views: integer('views').notNull(),
    authorId: integer('authorId').notNull().references(() => users.id),
  }, (t) => [index('Post_authorId_idx').on(t.authorId)]);
  const usersRelations = relations(users, ({ many }) => ({ posts: many(posts) }));
  const postsRelations = relations(posts, ({ one }) => ({ author: one(users, { fields: [posts.authorId], references: [users.id] }) }));

  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  const db = drizzle({ client: sqlite, schema: { users, posts, usersRelations, postsRelations } });
  const CHUNK = 1000; // rows per multi-row INSERT
  const chunked = (table, list) => { for (let i = 0; i < list.length; i += CHUNK) db.insert(table).values(list.slice(i, i + CHUNK)).run(); };
  return {
    name: 'drizzle',
    tx: async (fn) => {
      // better-sqlite3 transactions are synchronous; the step functions below finish synchronously
      // (they await values that are already there), so BEGIN/COMMIT around them is the same thing.
      sqlite.exec('BEGIN');
      try { const r = await fn(); sqlite.exec('COMMIT'); return r; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
    addUser: (u) => db.insert(users).values(u).run(),
    addUsers: (list) => db.transaction(() => chunked(users, list)),
    addPosts: (list) => db.transaction(() => chunked(posts, list)),
    getUser: (id) => db.select().from(users).where(eq(users.id, id)).get(),
    findCity: (c) => db.select().from(users).where(eq(users.city, c)).all(),
    loadParents: (maxId) => db.query.users.findMany({ where: lte(users.id, maxId), with: { posts: true } }).sync(),
    loadParent: (id) => db.query.users.findFirst({ where: eq(users.id, id), with: { posts: true } }).sync(),
    countAll: () => db.select({ n: count() }).from(users).get().n,
    countCity: (c) => db.select({ n: count() }).from(users).where(eq(users.city, c)).get().n,
    updateUser: (id, age) => db.update(users).set({ age }).where(eq(users.id, id)).run(),
    close: () => sqlite.close(),
    info: async () => ({
      journal_mode: sqlite.pragma('journal_mode', { simple: true }),
      synchronous: sqlite.pragma('synchronous', { simple: true }),
      sqlite: sqlite.prepare('SELECT sqlite_version() AS v').get().v,
    }),
  };
}

// ---------------------------------------------------------------- workload

const results = {};
async function measure(key, n, fn) {
  if (global.gc) global.gc();
  const t0 = performance.now();
  await fn();
  const ms = performance.now() - t0;
  results[key] = { n, ms, opsPerSec: n / (ms / 1000) };
  process.stderr.write(`  ${engine.padEnd(8)} ${key.padEnd(16)} ${ms.toFixed(1).padStart(9)} ms  ${Math.round(n / (ms / 1000)).toLocaleString('en-US').padStart(10)} ops/s\n`);
}

async function main() {
  cleanup();
  const make = { antopus: antopusAdapter, prisma: prismaAdapter, drizzle: drizzleAdapter }[engine];
  if (!make) throw new Error(`engine must be antopus, prisma or drizzle (got ${engine})`);
  const db = await make();
  const info = await db.info();

  // Warm-up writes (kept): WARM_USERS one by one in a transaction + an equal bulk insert.
  let next = 0;
  await db.tx(async () => { for (let i = 0; i < WARM_USERS / 2; i++) await db.addUser(user(next++)); });
  await db.addUsers(Array.from({ length: WARM_USERS / 2 }, () => user(next++)));

  // 1. one by one inside one transaction
  const firstMeasured = next + 1; // ids start at 1
  await measure('insertOne', N_USERS, () => db.tx(async () => { for (let i = 0; i < N_USERS; i++) await db.addUser(user(next++)); }));
  // 2. bulk
  const bulk = Array.from({ length: N_USERS }, () => user(next++));
  await measure('insertBulk', N_USERS, () => db.addUsers(bulk));
  const total = next;
  if ((await db.countAll()) !== total) throw new Error(`expected ${total} users`);

  // 3. get by id
  const ids = Array.from({ length: N_GETS }, () => 1 + int(total));
  for (let i = 0; i < 500; i++) await db.getUser(ids[i]);
  await measure('getById', N_GETS, async () => { for (const id of ids) { const u = await db.getUser(id); if (!u) throw new Error('missing ' + id); } });

  // 4. filtered find on an indexed column
  const cities = Array.from({ length: N_FINDS }, () => city(int(CITIES)));
  for (let i = 0; i < 50; i++) await db.findCity(cities[i]);
  let rows = 0;
  await measure('findIndexed', N_FINDS, async () => { for (const c of cities) rows += (await db.findCity(c)).length; });
  results.findIndexed.rowsPerQuery = rows / N_FINDS;

  // 5. relations: the first N_PARENTS measured users get CHILDREN posts each
  const parentIds = Array.from({ length: N_PARENTS }, (_, i) => firstMeasured + i);
  const postList = [];
  for (const authorId of parentIds) for (let k = 0; k < CHILDREN; k++) postList.push({ title: `Post ${authorId}-${k}`, views: int(1000), authorId });
  await measure('insertPosts', postList.length, () => db.addPosts(postList));
  const maxParent = parentIds[parentIds.length - 1];
  // Parents are ids 1..maxParent (the warm-up users have no posts; they are included in the load).
  await db.loadParents(maxParent);
  let loaded = 0;
  await measure('loadAllParents', LOAD_ALL_REPEATS, async () => {
    for (let r = 0; r < LOAD_ALL_REPEATS; r++) {
      const list = await db.loadParents(maxParent);
      loaded = list.reduce((s, u) => s + u.posts.length, 0);
    }
  });
  if (loaded !== postList.length) throw new Error(`loaded ${loaded} posts, expected ${postList.length}`);
  results.loadAllParents.parents = maxParent;
  const singles = Array.from({ length: N_SINGLE_LOADS }, () => parentIds[int(parentIds.length)]);
  for (let i = 0; i < 50; i++) await db.loadParent(singles[i]);
  await measure('loadOneParent', N_SINGLE_LOADS, async () => { for (const id of singles) { const u = await db.loadParent(id); if (u.posts.length !== CHILDREN) throw new Error('children'); } });

  // 6. counts
  for (let i = 0; i < 50; i++) { await db.countAll(); await db.countCity(cities[i]); }
  await measure('countAll', N_COUNTS, async () => { for (let i = 0; i < N_COUNTS; i++) await db.countAll(); });
  await measure('countFiltered', N_COUNTS, async () => { for (const c of cities) await db.countCity(c); });

  // 7. updates by id, one by one inside one transaction
  const upd = Array.from({ length: N_UPDATES }, () => 1 + int(total));
  await db.tx(async () => { for (let i = 0; i < 200; i++) await db.updateUser(upd[i], 30); });
  await measure('updateById', N_UPDATES, () => db.tx(async () => { for (let i = 0; i < N_UPDATES; i++) await db.updateUser(upd[i], 18 + (i % 60)); }));

  await db.close();
  cleanup();
  const out = { engine, info, results, rssMB: Math.round(process.memoryUsage().rss / 1048576) };
  if (outFile) writeFileSync(outFile, JSON.stringify(out, null, 2));
  else console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e); try { cleanup(); } catch {} process.exit(1); });
