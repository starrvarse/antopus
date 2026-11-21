<div align="center">

<img src="assets/logo.svg" alt="Antopus: the embedded database for TypeScript" width="720">

<p>
  <b>SQL, a typed ORM, documents, search, vectors, files and row-level security.</b><br>
  One embedded engine, one file, zero dependencies. Pure TypeScript.
</p>

<p>
  <a href="https://www.npmjs.com/package/@bigsur/antopus"><img src="https://img.shields.io/npm/v/@bigsur/antopus?style=flat-square&color=F59E0B&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@bigsur/antopus"><img src="https://img.shields.io/npm/dm/@bigsur/antopus?style=flat-square&color=0F172A" alt="npm downloads"></a>
  <img src="https://img.shields.io/badge/dependencies-0-16A34A?style=flat-square" alt="zero dependencies">
  <img src="https://img.shields.io/badge/types-included-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript types included">
  <img src="https://img.shields.io/node/v/@bigsur/antopus?style=flat-square&color=339933&logo=node.js&logoColor=white" alt="node version">
  <img src="https://img.shields.io/badge/license-BigSur%20Corp.-64748B?style=flat-square" alt="Antopus Software License">
  <a href="https://badge.socket.dev/npm/package/@bigsur/antopus/0.2.7"><img src="https://badge.socket.dev/npm/package/@bigsur/antopus/0.2.7" alt="Socket badge"></a>
</p>

<p>
  <a href="#quickstart">Quickstart</a> ·
  <a href="#the-simple-api">Simple API</a> ·
  <a href="#typed-orm-the-builder-api">Builder ORM</a> ·
  <a href="#sql">SQL</a> ·
  <a href="#transactions--durability">Transactions</a> ·
  <a href="#documents">Documents</a> ·
  <a href="#search">Search</a> ·
  <a href="#row-level-security">RLS</a> ·
  <a href="#object-storage">Storage</a> ·
  <a href="#studio">Studio</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#security--penetration-testing">Security</a>
</p>

</div>

---

Antopus is an in-process, ACID database engine in the spirit of SQLite, written from scratch in TypeScript: 4KB slotted pages, an LRU buffer pool, on-disk B+ trees, and transactions over a checksummed write-ahead log. On top of that engine sit a SQL layer, a Prisma-style ORM, a MongoDB-style document API, Elasticsearch-style search, blob storage and row-level security, all stored in **one file**.

No `node-gyp`. No native binaries. No server to run. `npm install` and go.

## Features

<table>
  <tr>
    <td width="33%" valign="top">
      <img src="assets/icons/sql.svg" width="34" height="34" alt=""><br>
      <b>SQL engine</b><br>
      <sub>Tables, indexes, constraints, aggregates, <code>GROUP BY</code>, functions, JSON paths, parameter binding.</sub>
    </td>
    <td width="33%" valign="top">
      <img src="assets/icons/orm.svg" width="34" height="34" alt=""><br>
      <b>Typed ORM, no codegen</b><br>
      <sub>A Prisma-style client from a plain TypeScript schema. The database follows the schema automatically.</sub>
    </td>
    <td width="33%" valign="top">
      <img src="assets/icons/transactions.svg" width="34" height="34" alt=""><br>
      <b>Real transactions</b><br>
      <sub>All-or-nothing writes through a write-ahead log, crash recovery, <code>BEGIN / COMMIT / ROLLBACK</code>.</sub>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="assets/icons/documents.svg" width="34" height="34" alt=""><br>
      <b>Document store</b><br>
      <sub>Schemaless JSON collections with MongoDB-style operators on the same ACID engine.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/search.svg" width="34" height="34" alt=""><br>
      <b>Full-text search</b><br>
      <sub>Elasticsearch query DSL, BM25, analyzers, highlighting, aggregations, autocomplete.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/vector.svg" width="34" height="34" alt=""><br>
      <b>Vectors &amp; geo</b><br>
      <sub>Exact kNN, hybrid ranking (RRF), geo distance and bounding boxes, custom scoring.</sub>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="assets/icons/storage.svg" width="34" height="34" alt=""><br>
      <b>Object storage</b><br>
      <sub>Buckets of files of any size, streaming, byte ranges, MD5 checks, and a mountable HTTP API.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/security.svg" width="34" height="34" alt=""><br>
      <b>Row-level security</b><br>
      <sub>Multi-tenant policies enforced by the query engine, for tables and files alike.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/studio.svg" width="34" height="34" alt=""><br>
      <b>Studio</b><br>
      <sub>A built-in web console: browse and edit rows, run SQL, try search queries, manage files.</sub>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="assets/icons/processes.svg" width="34" height="34" alt=""><br>
      <b>Multi-process safe</b><br>
      <sub>Several processes can share one file. Writers take turns, and readers see each other's commits.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/zero.svg" width="34" height="34" alt=""><br>
      <b>Zero dependencies</b><br>
      <sub>Pure TypeScript on Node built-ins. Nothing to compile, nothing to download at install time.</sub>
    </td>
    <td valign="top">
      <img src="assets/icons/speed.svg" width="34" height="34" alt=""><br>
      <b>Fast</b><br>
      <sub>~120k point lookups/sec on a file-backed database, with every write durable. <a href="#benchmarks">Numbers →</a></sub>
    </td>
  </tr>
</table>

## Install

```bash
npm install @bigsur/antopus      # or: pnpm add @bigsur/antopus · bun add @bigsur/antopus
```

Requires Node.js **20.15+**. Ships ESM and CommonJS builds (minified, with source maps) with type definitions.

| Import | What |
|---|---|
| `@bigsur/antopus` | everything: `antopus()`, `Antopus`, SQL, ORM, graph, kv, search, encryption, AI options |
| `@bigsur/antopus/search` | full-text search on its own: `SearchEngine`, analyzers, the `/es` HTTP handler, geo, HNSW |
| `@bigsur/antopus/graph` | `Graph`, `GraphError` and the graph types |
| `@bigsur/antopus/ai` | embedders, chat models, `McpServer`, `serveStdio` / `serveHttp`, MCP config helpers |
| `@bigsur/antopus/studio` | `StudioServer`, `startStudio({ path })` |

Each works with `import` and `require`, and with TypeScript's `node16`, `nodenext` and `bundler`
module resolution. The entry points share their code (a class is the same class through any of
them, so `instanceof` works across them). The Studio, the AI engine, its tools, `db.ask` and the
MCP server are separate files that are loaded only when first used: importing the package does
not load them.

## Quickstart

```typescript
import { antopus } from '@bigsur/antopus';

const db = antopus('./shop.arifdb', {            // or ':memory:'; no await needed
  User: { email: 'string unique email', name: 'string?', role: 'admin | member = member',
          password: 'password min(8)', posts: 'Post[]' },
  Post: { title: 'string search', body: 'text search', views: 'int = 0',
          published: 'bool = false', author: 'User', tags: 'Tag[]' },
  Tag:  { label: 'string unique', posts: 'Post[]' },
});

const ada = await db.user.add({
  email: 'ada@x.io', password: 'correct horse',
  posts: [{ title: 'Hello', body: 'First post', tags: ['intro', 'news'] }],   // tags made if missing
});

const posts = await db.post
  .where({ published: false, author: { email: 'ada@x.io' }, tags: { label: 'intro' } })
  .with('author', 'tags')
  .sort('-createdAt')
  .limit(20);
posts[0].author.email;                          // string: rows are typed from the schema strings

await db.post.set(posts[0].id, { published: true, views: { increment: 1 } });
await db.user.verify('ada@x.io', 'correct horse');                     // true
await db.post.search('"first post"');                                  // ranked, with _score
```

The database follows the schema: tables, columns, indexes, link tables and search indexes are made
or added when it opens (nothing is ever dropped). Every model gets `id`, `createdAt` and `updatedAt`.
Want to look inside? Run `npx antopus ./shop.arifdb` to open it in [Studio](#studio).

### Plain SQL

```typescript
import { Antopus } from '@bigsur/antopus';

const db = new Antopus('./app.arifdb'); // or ':memory:'

await db.exec(`
  CREATE TABLE IF NOT EXISTS clients (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    name  TEXT NOT NULL,
    email TEXT UNIQUE,
    plan  TEXT
  );
`);

await db.run('INSERT INTO clients (name, email, plan) VALUES (?, ?, ?), (?, ?, ?);', [
  'Acme Corp', 'ops@acme.io', 'pro',
  'Beta LLC',  'hi@beta.io',  'free',
]);

const { rows } = await db.query(
  "SELECT plan, COUNT(*) AS clients FROM clients WHERE LOWER(name) LIKE ? GROUP BY plan;",
  ['%acme%']
);
// → [{ plan: 'pro', clients: 1 }]

await db.close();
```

The simple API has SQL too: `` db.sql`SELECT * FROM Post WHERE views > ${n}` `` (every `${value}`
is bound as a parameter, never pasted into the SQL; an array becomes a list for `IN (...)`),
`db.query(sql, params)` and `db.exec(sql)`.

---

## The simple API

`antopus(path?, schema?, options?)` returns the database object at once. The first call waits until
the file is open and matches the schema. A mistake in the schema (or a wrong key) is reported by
that call and by `db.ready`, a promise that rejects with it; it never crashes the process when
nobody is waiting. `options` are those of `new Antopus()` (encryption, `fieldKey`, `synchronous` ...).
Without a schema the object still offers SQL, storage and search.

### Schema strings

`'<type>[?] [modifiers ...] [= default]'`: the type comes first; `?` right after it means the
field may be empty; the default comes last and runs to the end of the string. Words are separated
by spaces; `a | b | c` is one word whatever the spacing. Fields can also be `t.*` builder fields
(`t.json<MyType>()` for a typed JSON field), mixed freely with strings.

| Keyword | Meaning | Type |
| :--- | :--- | :--- |
| `string`, `text` | text (`text` is a hint for long text) | `string` |
| `int` | whole number | `number` |
| `float`, `number` | number | `number` |
| `bool`, `boolean` | true or false | `boolean` |
| `date` | a date (stored as milliseconds) | `Date` (input: `Date`, ISO text or ms) |
| `json` | any JSON value | `Json` |
| `bytes` | binary data | `Uint8Array` |
| `uuid` | on `id`: UUID ids instead of 1, 2, 3; elsewhere: text, a random UUID unless given | `string` |
| `file(bucket)` | content in blob storage, the field holds `{ bucket, key, size, contentType, etag }` | `FileRef` |
| `password` | write-only: only a scrypt hash is stored, never returned; check with `verify()` | (not in rows) |
| `a \| b \| c` | one of these values | `'a' \| 'b' \| 'c'` |
| `Model` | belongs to a `Model` record; adds the column `<field>Id` | the target's id |
| `Model?` | the same, may be empty | id or `null` |
| `Model[]` | a list: has-many when `Model` belongs to this model, many-to-many when `Model` has a list back (or nothing back) | |
| `Model[](by field)` | the list pairs with `Model.field` (needed when several relations point back) | |
| `?` | may be empty (`null`); can be left out of `add()` | adds `\| null` |
| `= value` | default: `now` for dates, JSON for json, text with or without quotes, `null` on `?` fields | can be left out of `add()` |
| `unique` | no two records share the value (indexed); `get()` and links can use it | |
| `index` | indexed: fast filters, sorting and counting | |
| `search` | full-text searchable with `.search()` (string, text, enums) | |
| `embed` | the field gets a vector for semantic search (see [AI](#ai)), made automatically on every write; implies `search`. Cannot be combined with `encrypted` | |
| `encrypted` | stored encrypted (string, text, json); cannot be filtered, sorted or indexed | |
| `encrypted lookup` | encrypted, plus a keyed fingerprint so exact-match filters and `unique` work | |
| `min(n)`, `max(n)` | text: length; numbers: value; checked on every write | |
| `email` | must look like an email address | |
| `url` | must be an `http:` or `https:` URL | |
| `regex(/.../flags)` | must match; flags `i m s u`. The pattern ends at the first `/flags)` followed by a space, `=` or the end. Write patterns that cannot backtrack badly: they run on whatever users send | |

Model options: `$softDelete: true`, `$history: true`, `$ttl: 'expiresAt'` (below). Every model gets
`id` (auto-increment; `id: 'uuid'` for UUIDs), `createdAt` (`date = now`) and `updatedAt` (set on
every change; read-only in `set()`), unless it defines them. Model names may not start with `$` or
become one of the database's own names (`db.graph kv sql exec query watch backup as about check
close storage search ask ai ready`); field names may not be `or`, `and`, `not`. A string the types
cannot read (an unknown type or model) is a type error, and every string is checked again when the
database opens: the error names the model, the field and the part not understood
(`User.email: "uniqe" is not understood ...`).

### Methods

`db.<model>` is the model name with its first letter lower-cased (`BlogPost` → `db.blogPost`).

| Method | Returns |
| :--- | :--- |
| `add(data)` | the new record (id, defaults, `<relation>Id`s) |
| `addMany(list)` | the new records, in order; all in one transaction (all or nothing) |
| `get(idOrUnique, { with?, select?, withDeleted? })` | the record, or `null` |
| `find(filter?, { with?, select?, sort?, limit?, skip?, withDeleted? })` | a query (await it for the rows) |
| `first(filter?)` | the first record (by id), or `null` |
| `count(filter?)`, `exists(filter?)` | `number`, `boolean` |
| `set(idOrUnique, data)` | the changed record (`NOT_FOUND` if there is none) |
| `set(filter, data)` | how many records changed |
| `remove(idOrUnique, { hard? })` | the removed record |
| `remove(filter, { hard? })` | how many were removed |
| `restore(idOrUnique \| filter)` | `$softDelete` models: the record / how many |
| `upsert(idOrUnique, data)` | the record, changed if it exists, else added (from the unique value plus `data`) |
| `search(text, { where?, limit?, skip?, with?, mode?, exact? })` | records with `_score`, best first. `mode`: `'text'` (words, BM25), `'semantic'` (meaning, needs `embed` fields), `'hybrid'` (both, fused; the default when the model has `embed` fields). See [AI](#ai) |
| `verify(idOrUnique, password)` | `true` / `false` (same time for a wrong password and a missing record) |
| `history(idOrUnique)` | `$history` models: `{ id, action, at, changed, data }[]`, oldest first |
| `where(filter)` `with(...relations)` `sort(...fields)` `limit(n)` `skip(n)` `select(...fields)` `withDeleted()` | a query; each returns a new query |
| query `.first()` `.count()` `.exists()` | as above, for the query |
| query `.set(data)` `.remove({ hard? })` | how many; with `sort`/`skip`/`limit`, exactly the records the query returns |

A query is a thenable: `await`, `Promise.all` and `.then/.catch/.finally` work, nothing runs until
it is awaited, and it runs once (awaiting it again gives the same rows). `with('posts.tags')` loads
nested relations (the types follow two levels deep). `sort('-views', 'title')`: `-` for descending.

**Naming one record** (`idOrUnique`): a value of the id's type is the id (a number, or a string for
`uuid` ids); a string on a model with number ids is its one unique text field (an error if it has
none or several); an object names it by the id or a unique field: `{ email: 'ada@x.io' }`. An
object as the first argument of `set` / `remove` / `restore` is a filter (every match), not one record.

On the database object: `db.$tx(async tx => ...)` (all or nothing), `db.as(ctx)` (the same object
seen through row-level security; policies are set with `db.$db.policy(...)`), `` db.sql`...` ``,
`db.query`, `db.exec`, `db.ready`, `db.about()`, `db.close()`, `db.storage`, `db.search`, and
`db.$db` (the `Antopus` instance underneath).

### Filters

```typescript
db.post.find({
  title: 'Hello',                         // equals
  views: [1, 2, 3],                       // one of
  body: null,                             // is empty
  published: { not: false },
  createdAt: { gte: '2026-01-01' },
  author: { email: { endsWith: '@x.io' } },   // belongs-to: nested filter (or an id: author: 1)
  tags: { label: 'intro' },               // list: some related record matches
  or: [{ views: { gt: 100 } }, { published: true }],
});
db.user.find({ posts: { every: { published: true } } });   // some / every / none
```

Operators: `equals not in notIn gt gte lt lte startsWith endsWith contains has` (`has`: a json
array holds the element; `not: [..]` = not one of). `or: [...]`, `and: [...]`, `not: {...}` combine
filters. A json field compares whole values (a list there is the value, not "one of"). Encrypted
fields allow exact matches only (with `lookup`); passwords cannot be filtered on. Wrong field names
and wrong value types are type errors, and are refused at runtime too.

### Linking records

Relation fields in `add()` and `set()` take ids, unique values or objects. The rules, applied the
same way everywhere, never guess:

| Value | Means |
| :--- | :--- |
| `5` / `'7f3c...'` | the record with this id (number ids / uuid ids); it must exist: `Post.author: no User with id 5` |
| `'ada@x.io'` (number ids) | the record whose one unique text field holds it (an error when the model has no or several unique text fields) |
| `{ id: 5 }` | that record; the id must be alone (an id with other fields could mean "link" or "create": refused) |
| `{ email: 'ada@x.io', name: 'Ada' }` | the record its unique fields name, linked as it is (the other fields are not written); when none matches, a new record made from the object. Several unique fields must all name the same record, or it is an error |
| `{ title: 'New' }` (no unique field) | a new record |
| in a list: `'intro'` | link the record with that unique text value, or **create** it (`tags: ['intro', 'news']`) |
| `null` | `set()`/`add()` on an optional link: empty it (a required one: error) |

In `set()`, a list replaces the linked records (`tags: ['a']` leaves only `a`); `{ add: [...],
remove: [...] }` changes them (`remove` only names existing records). Dropping a has-many child
whose link back is required is refused. Links can only name records the caller can see
(row-level security, soft delete, expiry).

### Soft delete, history, expiry

- `$softDelete: true` adds `deletedAt` (`date?`, indexed). `remove()` sets it; `find`, `get`,
  `count`, `exists`, relation loads (`with`) and relation filters skip removed records; a
  belongs-to link to a removed record reads as `null` (the types say so). `.withDeleted()` /
  `{ withDeleted: true }` include them, `restore()` brings them back, `remove(x, { hard: true })`
  deletes for good (with the usual cascade rules, which also see removed records). A soft remove
  runs no cascades: what points at the record keeps pointing at it.
  **Unique values stay taken** by removed records (so `restore()` can never collide): adding a
  record with the same value fails with `UNIQUE` ("a removed record may hold it"); remove the old
  one with `{ hard: true }` first. Linking to a removed record is refused.
- `$history: true` appends every change (add, set, remove, restore, and foreign keys changed by
  linking from the other side) to the table `_antopus_history`, in the same transaction as the
  change, so a rolled-back change leaves no history. Entries hold the record as stored (encrypted
  fields stay encrypted on disk and are decrypted by `history()`; password hashes are left out).
  Changes made with SQL directly are not recorded. Under `db.as(ctx)`, `history()` returns entries
  only for records the context can see.
- `$ttl: 'expiresAt'` names a date field (added as `date?` if the model lacks it, and indexed):
  a record whose date is now or earlier is hidden from every read at once, also from relation
  loads. The background sweep then deletes it for good (see [Expiry (TTL)](#expiry-ttl)), the
  way `remove(x, { hard: true })` would.

Errors are `OrmError`s with a `code` (`NOT_FOUND`, `UNIQUE`, `VALIDATION`, `FOREIGN_KEY`,
`RESTRICT`, `SCHEMA`) and a message naming the model, the field and the value
(secrets are never included).

---

## Typed ORM: the builder API

The builder API is the same engine with a Prisma-style surface: the schema is written with `t.*`
builders and queries take `where` / `include` / `orderBy` objects. Both APIs can be used on one
database.

The schema is plain TypeScript, so every query and result is fully typed. When the app starts, the database is brought in line with the schema: tables, new columns (existing rows get the defaults), indexes, many-to-many link tables, storage buckets for file fields and search indexes. **Nothing is ever dropped**, so removing a field keeps its data.

```typescript
import { Antopus, t } from '@bigsur/antopus';

const db = new Antopus('./app.arifdb');
const orm = db.orm({
  User: {
    id: t.id(),                                   // or t.uuid()
    email: t.string().unique(),
    name: t.string().optional(),
    role: t.enum(['admin', 'member']).default('member'),
    createdAt: t.date().default('now'),
    avatar: t.file('avatars').optional(),         // stored in blob storage
    posts: t.hasMany('Post'),
  },
  Post: {
    id: t.id(),
    title: t.string().search(),                   // full-text searchable
    body: t.text().search(),
    published: t.boolean().default(false),
    meta: t.json<{ views: number }>().optional(),
    updatedAt: t.date().updatedAt(),
    author: t.belongsTo('User', { onDelete: 'cascade' }),   // adds authorId
    tags: t.manyToMany('Tag'),
  },
  Tag: { id: t.id(), label: t.string().unique(), posts: t.manyToMany('Post') },
});

const ada = await orm.user.create({
  data: {
    email: 'ada@x.io',
    name: 'Ada',
    posts: { create: [{ title: 'Hello', body: 'First post', tags: { connectOrCreate: { where: { label: 'intro' }, create: { label: 'intro' } } } }] },
  },
});

const posts = await orm.post.findMany({
  where: { published: false, author: { email: { endsWith: '@x.io' } }, tags: { some: { label: 'intro' } } },
  include: { author: true, tags: true },
  orderBy: { updatedAt: 'desc' },
  take: 20,
});
posts[0].author.email; // string, typed

await orm.post.update({ where: { id: posts[0].id }, data: { published: true, tags: { set: [] } } });
await orm.post.search('"first post"', { include: { author: true } });     // ranked, with _score
await orm.user.groupBy({ by: ['role'], _count: { _all: true } });
await orm.$transaction(async tx => { /* every query in here commits together */ });
const scoped = orm.$as({ userId: ada.id });                                // row-level security
```

<details>
<summary><b>ORM reference</b>: fields, relations, queries, filters</summary>

<br>

| | |
| :--- | :--- |
| **Fields** | `t.id`, `t.uuid`, `t.string`, `t.text`, `t.int`, `t.float`, `t.boolean`, `t.date`, `t.json<T>`, `t.enum([...])`, `t.bytes`, `t.file(bucket)`; `.optional()`, `.default(value \| fn \| 'now')`, `.unique()`, `.index()`, `.search()`, `.updatedAt()` |
| **Relations** | `t.belongsTo` (foreign key `<name>Id`, `onDelete: 'cascade' \| 'setNull' \| 'restrict'`), `t.hasMany`, `t.hasOne`, `t.manyToMany`; use `{ by: 'field' }` when two relations point at the same model |
| **Queries** | `create`, `createMany`, `findUnique(OrThrow)`, `findFirst(OrThrow)`, `findMany`, `update`, `updateMany`, `upsert`, `delete`, `deleteMany`, `count`, `aggregate`, `groupBy`, `search` |
| **Filters** | `equals`, `not`, `in`, `notIn`, `lt`/`lte`/`gt`/`gte`, `contains`/`startsWith`/`endsWith` (`mode: 'insensitive'`), `has`; `AND`/`OR`/`NOT`; relations `some`/`every`/`none`/`is`/`isNot` |
| **Results** | `select` / `include` (nested, with `where`, `orderBy`, `take`, `skip` on lists), `_count`, `orderBy`, `take` / `skip` / `cursor`, `distinct` |
| **Writes** | nested `create`, `connect`, `connectOrCreate`, `disconnect`, `set`, `delete`; numbers `increment` / `decrement` / `multiply` / `divide` |

Every write is one transaction, including nested writes, cascades, files and search updates. Errors are `OrmError`s with a `code`: `NOT_FOUND`, `UNIQUE`, `VALIDATION`, `FOREIGN_KEY`, `RESTRICT`, `SCHEMA`. File fields return `{ bucket, key, size, contentType, etag }`; read the content with `orm.$download(ref)`.

</details>

---

## SQL

```typescript
await db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id      INTEGER PRIMARY KEY,          -- generated when left out
    name    TEXT NOT NULL,
    email   TEXT UNIQUE,                  -- gets a unique index automatically
    team_id INTEGER,
    profile JSON
  );
  CREATE INDEX IF NOT EXISTS idx_users_team ON users (team_id);
`);

await db.run('INSERT INTO users (name, email, team_id, profile) VALUES (?, ?, ?, ?);',
  ['Alice', 'alice@example.com', 1, { role: 'admin', age: 30 }]);

await db.query("SELECT id, name FROM users WHERE json_extract(profile, '$.role') = ?;", ['admin']);
await db.query('SELECT team_id, COUNT(*) AS n, AVG(json_extract(profile, ?)) AS avg_age FROM users GROUP BY team_id ORDER BY n DESC;', ['$.age']);
await db.query('SELECT * FROM users WHERE UPPER(email) = UPPER(?);', ['ALICE@example.com']);
await db.run('UPDATE users SET id = 100 WHERE id = 1;');   // primary keys can change; indexes follow
```

Strings take a quote doubled, as in standard SQL (`'it''s'`), or escaped with a backslash
(`'it\'s'`). Comments are `-- to the end of the line` and `/* ... */`. `db.exec()` runs a script
of several statements, split at the `;` that end them: a `;` inside a string, a quoted name or a
comment does not split anything.

<details>
<summary><b>Supported SQL</b></summary>

<br>

| | |
| :--- | :--- |
| **Statements** | `CREATE TABLE [IF NOT EXISTS]`, `CREATE [UNIQUE] INDEX [IF NOT EXISTS]`, `DROP TABLE [IF EXISTS]`, `INSERT` (multi-row `VALUES`), `SELECT`, `UPDATE`, `DELETE`, `BEGIN` / `COMMIT` / `ROLLBACK` |
| **Constraints** | `PRIMARY KEY`, `AUTOINCREMENT`, `UNIQUE`, `NOT NULL`. An `INTEGER PRIMARY KEY` left out of an `INSERT` is generated (tables without a primary key get a hidden `_id`) |
| **SELECT** | `*`, columns, expressions, `AS` aliases, `WHERE … AND …`, `GROUP BY`, `ORDER BY` (column, alias or aggregate) `ASC`/`DESC`, `LIMIT` / `OFFSET` |
| **Operators** | `=`, `!=` / `<>`, `<`, `<=`, `>`, `>=`, `LIKE` (`%`, `_`, case-insensitive), `IS [NOT] NULL` |
| **Aggregates** | `COUNT(*)`, `COUNT(col)`, `COUNT(DISTINCT col)`, `SUM`, `AVG`, `MIN`, `MAX`, `TOTAL`, `GROUP_CONCAT` |
| **Functions** | `LOWER`, `UPPER`, `LENGTH`, `TRIM` / `LTRIM` / `RTRIM`, `SUBSTR` / `SUBSTRING`, `REPLACE`, `INSTR`, `ABS`, `ROUND`, `COALESCE`, `IFNULL`, `NULLIF`, `JSON_EXTRACT`. Usable in `SELECT` and on either side of a `WHERE` comparison |
| **Parameters** | `?` placeholders anywhere a value goes, including inside function calls |

</details>

<details>
<summary><b>Indexes and large tables</b>: what stays fast</summary>

<br>

Lookups, updates and deletes by primary key read only the row they need, so they stay fast at any table size. Add an index for other columns you filter or sort on (`UNIQUE` columns get one automatically).

| Fast at any size | Reads the whole table |
| :--- | :--- |
| `WHERE id = ?` / `WHERE indexed_col = ?` (SELECT, UPDATE, DELETE) | `WHERE` on a column without an index |
| `WHERE id > ? AND id < ?` (reads only the range) | `ORDER BY` a non-indexed column (memory stays bounded with `LIMIT`) |
| `ORDER BY id` or `ORDER BY indexed_col` with `LIMIT` (walks the index, stops early) | `LIKE`, function and `json_extract(...)` filters |
| `COUNT(*)` of a whole table (stored row count) | `GROUP BY` |

Long scans regularly yield to the event loop, so the rest of your app stays responsive. The page cache defaults to 64 MB (`bufferPoolSize`, in 4KB pages).

> Indexes created before 0.2.0 still work for lookups. To use one for `ORDER BY … LIMIT`, drop it and create it again.

</details>

<details>
<summary><b>Default database location</b> and <b>reclaiming disk space</b></summary>

<br>

With no path, `new Antopus()` (and `npx antopus`) stores data in `default.arifdb` inside a per-user folder, created on first use (a `default.db` left there by 0.2.x is renamed):

| Platform | Folder |
| :--- | :--- |
| Windows | `%LOCALAPPDATA%\antopus` |
| macOS | `~/Library/Application Support/antopus` |
| Linux, Android (Termux) | `$XDG_DATA_HOME/antopus`, default `~/.local/share/antopus` |

`.arifdb` is the recommended extension, but any file name works: a database is recognised by its content. A file written by 0.2.x is upgraded to the current format the first time it is opened, and the old file is kept next to it as `<file>.v1.bak`.

Set `ANTOPUS_HOME` to use another folder. Explicit paths and `':memory:'` are never affected. `defaultDataDir()` and `defaultDatabasePath()` are exported if your app needs the same location.

Deleted data is reused for new writes, but the file never shrinks by itself. Close the database and compact it:

```bash
npx antopus compact ./mydata.arifdb
```
```typescript
await Antopus.compact('./mydata.arifdb'); // → { before, after } in bytes
```

</details>

---

## Transactions & durability

Every write is all-or-nothing. A statement, its index updates, the search indexes that follow the table and any file chunks are committed together. Group several writes with `db.transaction()` (everything inside joins automatically, including the ORM, collections and storage) or with SQL:

```typescript
await db.transaction(async () => {
  await db.run('UPDATE accounts SET balance = balance - ? WHERE id = ?', [10, 1]);
  await db.run('UPDATE accounts SET balance = balance + ? WHERE id = ?', [10, 2]);
}); // throws → nothing was saved

await db.exec('BEGIN; INSERT INTO t (id) VALUES (1); COMMIT;');
```

Commits go to a write-ahead log (`<file>.wal`) first and are copied into the database file in the background. A crash or killed process never leaves half a change behind, and the next open replays committed work.

| `synchronous` | Survives | Cost |
| :--- | :--- | :--- |
| `'normal'` (default) | the app crashing or being killed | fast |
| `'full'` | power loss | slower writes |
| `'off'` | nothing guaranteed | fastest, for rebuildable data |

### Several processes, one file

A web server, a worker and Studio can all open the same database at once:

- **Writers take turns** through a lock file (`<file>.lock`). A lock left by a crashed process is detected and cleared. `busyTimeout` (default `5000` ms) sets how long a write waits before failing.
- **Readers stay current.** Before each statement, a connection picks up what other processes committed, including new tables. The check is a single 8-byte read when nothing changed.
- **Reads are consistent.** A query that overlaps another process's commit or checkpoint is re-run, so it never sees half a transaction.

```typescript
const db = new Antopus({ path: './app.arifdb', synchronous: 'normal', busyTimeout: 10_000 });
await db.refresh(); // happens automatically before every statement; call it to update early
```

---

## Encryption

Two layers, independent of each other. Both use only `node:crypto` (AES-256-GCM, HKDF-SHA256, scrypt).

### The whole database

```ts
const db = new Antopus({ path: './app.arifdb', encryptionKey: process.env.DB_KEY });
```

`encryptionKey` is a 32-byte key (a `Uint8Array`, 64 hex characters, or the base64 of 32 bytes) or any other string, which is taken as a passphrase and stretched with scrypt. Every page of the file and of its log is encrypted and authenticated; table names, column names, rows, indexes, documents, stored files and search indexes are all inside. Opening without the key fails with `EncryptionError` code `KEY_REQUIRED`, with another key `WRONG_KEY`; a page that was changed, moved or copied in from another file gives `TAMPERED` instead of data.

```ts
await Antopus.encrypt('./old.arifdb', key);   // convert an existing file (close it first)
await Antopus.decrypt('./app.arifdb', key);   // and back
await db.rekey(newKey);                        // change the key: instant, whatever the size
await Antopus.compact('./app.arifdb', { encryptionKey: key });
```

`encryption: true` without a key makes a random key and keeps it in `<data folder>/keys/<id>.key`, readable by your user only. That protects a database file that is copied, backed up or leaked on its own. It does **not** protect against someone who can read your files on the same machine. Back the key file up: without it nobody can open the database.

What stays visible without the key: that the file is an encrypted Antopus database, its size, when it changes, and (in the log) the numbers of the pages a transaction changed. What encryption does not do: it cannot notice a whole file (or a single page) being replaced by an older copy of itself, `Antopus.encrypt` deletes the old plain file without wiping the disk, and keys are in the memory of the running process. `:memory:` databases are never encrypted. The cost is roughly 10 microseconds for every page read from or written to disk.

Studio and the command line take the key as `--key <key>` or, better, in the `ANTOPUS_KEY` environment variable.

### Single fields, and passwords

```ts
const db = new Antopus({ path: './app.arifdb', fieldKey: process.env.FIELD_KEY });
const orm = db.orm({
  User: {
    id: t.id(),
    email: t.string().unique(),
    phone: t.string().encrypted({ lookup: true }),   // encrypted, findable by exact match
    notes: t.text().encrypted().optional(),          // encrypted, not findable
    password: t.password(),                          // only a scrypt hash is stored
  },
});
await orm.user.create({ data: { email: 'ada@x.io', phone: '+91 98765 43210', password: 'correct horse' } });
await orm.user.findMany({ where: { phone: '+91 98765 43210' } });        // works (lookup)
await orm.user.verifyPassword({ email: 'ada@x.io' }, 'correct horse');   // true
```

Encrypted fields come back as plain values through the ORM and are ciphertext everywhere else (SQL, the file, backups). They cannot be searched, indexed or sorted; with `lookup` they can be filtered by exact match, at the price that equal values are recognisable as equal to someone reading the database. Password fields are write-only: never returned, never filterable.

Without `fieldKey`, the field key is derived from the database's encryption key (one secret for both layers; a warning says so once), or for an unencrypted database kept in an automatic key file. The functions are also exported for direct use: `encryptValue`, `decryptValue`, `blindIndex`, `hashPassword`, `verifyPassword`.

## Documents

Schemaless JSON documents with MongoDB-style operators, on the same ACID engine:

```typescript
const orders = db.collection('orders');

const order = await orders.insert({ customer: 'Alice', total: 149.99, shipping: { city: 'Tokyo', status: 'shipped' } });
const found = await orders.findById(order._id);          // O(log n)
const big = await orders.find({ 'shipping.status': 'shipped', total: { $gt: 100 } });   // $gt $lt $in $ne …

// Documents that expire: hidden once their time is up, deleted by the background sweep
const cache = db.collection('cache', { ttl: 'expiresAt' });
await cache.insert({ key: 'rates', value: [1, 2], expiresAt: Date.now() + 60_000 });  // ms, a Date, or date text
```

---

## Live queries

Get every committed change of a table, or of the records a filter matches:

```typescript
const stop = db.post.watch({ published: true }, ({ type, row, old }) => {
  // type: 'add' | 'set' | 'remove'; row: the record (as it was, for remove); old: before a 'set'
});
db.watch('orders', e => console.log(e.type, e.row));   // a table, raw rows
stop();                                                // the function watch() returns stops it
```

- **After the commit only.** A callback runs once the change is committed and on disk, never for
  work that is rolled back, and never inside the transaction or the write lock: a slow or failing
  callback cannot hold up or break a writer. Events of one watcher arrive in commit order. What a
  callback throws (or rejects with) goes to `onError`, or else becomes a process warning.
- **Other processes too.** Changes committed by other processes arrive by polling every `pollMs`
  (default 250 ms). The timer never keeps the process alive and stops when the last watcher
  leaves. A process that watches a table says so in `_antopus_watchers`; only then do writers in
  other processes also note their changes of that table in `_antopus_changes` (in the same
  transaction; kept a few minutes). In a single process, watching costs no I/O.
- **What "matches" means.** With a filter (or row-level security through `db.as(ctx)`), a record
  that comes into view is an `add`, one that changes and stays in view a `set`, and one that leaves
  it (removed, soft-deleted, expired, or changed to no longer match) a `remove`. A context never
  sees rows it may not read, not even as `old`. Model watchers get records shaped like `find()`
  returns them (decrypted fields, no passwords); `db.watch(table)` gets the stored columns.

```typescript
db.as({ tenant: 7 }).watch('invoices', e => notify(e), { pollMs: 100, onError: err => log(err) });
```

---

## Key-value store

A key-value store in the same file, with the same transactions:

```typescript
await db.kv.set('config', { theme: 'dark' });
await db.kv.set('session:abc', { user: 1 }, { ttl: 30 * 60_000 });   // expires in 30 minutes
await db.kv.get('config');            // { theme: 'dark' }; undefined when missing or expired
await db.kv.has('session:abc');
await db.kv.incr('visits');           // 1, 2, 3 ...; atomic, even across processes
await db.kv.del('config');
await db.kv.keys('session:');         // keys with that prefix (not expired), in order

const sessions = db.kv.ns('sessions');   // a namespace: its own keys
await sessions.set('abc', { user: 1 });
await sessions.clear();                  // only this namespace
```

- Values are anything JSON can hold (they come back as `JSON.parse(JSON.stringify(value))` would
  give them) or a `Uint8Array`. Up to 16 MiB per value; keys up to 512 bytes (UTF-8).
- A key whose `ttl` (ms) has passed reads as missing at once; the background sweep removes it.
  `set` without `ttl` stores a key that never expires; `incr` keeps the expiry the key has.
- Every call is a transaction, or joins the one you are in (`db.transaction`, `$tx`).
- Row-level security does not apply to the key-value store: `db.as(ctx).kv` is the same store.
  Keep per-user data apart with namespaces, and check access in your code.
- Stored in the tables `_antopus_kv` and `_antopus_kv_ttl` (keys by expiry time).

---

## Expiry (TTL)

Three things expire: `$ttl` models of the simple API, collections opened with `{ ttl: field }`,
and key-value entries set with a `ttl`. Expired rows are hidden from every read **at once**; a
background sweep deletes them to free the space:

- it runs every `sweepInterval` ms (option of `new Antopus()` / `antopus()`, default 60 000;
  `0` turns it off) on a timer that never keeps the process alive;
- it first checks, with a plain read, whether anything is due, and only then takes the write lock;
- it deletes in small batches (100 rows per transaction) with a pause in between, so other
  writers get their turn; the rows are looked up under the write lock, so processes sweeping the
  same file never delete a row twice; a database locked by another process is left for the next
  round;
- `await db.sweepExpired()` runs it now and returns how many rows were deleted.

It works the same on encrypted databases.

---

## Backup, restore and check

```typescript
const b = await db.backup('./backups/shop-2026-11-21.arifdb');   // while the app keeps writing
await Antopus.restore('./backups/shop-2026-11-21.arifdb', './shop.arifdb');   // the target must be closed
const report = await db.check();   // { ok: true, problems: [], stats } when all is well
```

**`db.backup(file)`** copies the database into a file that is a complete database on its own,
holding every transaction committed when the backup started. How it stays consistent without
stopping the app: under the write lock, a checkpoint moves every committed change into the
database file; then the lock is given back and the file is copied while writers go on. Between
checkpoints, commits only append to the log (`<file>.wal`), so the copied bytes do not change;
automatic checkpoints of this process wait until the copy is done, and if another process
checkpoints meanwhile, the copy is made again (after three tries, under the write lock). The copy
is written next to the target and renamed into place, so the target is never half written. The
result says `{ file, bytes, encrypted, keyFile, method }`. An in-memory database backs up to a
plain database file.

**Encrypted databases** give encrypted backups: the same key opens them (a byte-for-byte copy
keeps the file id and the wrapped data key). A database encrypted with an automatic key
(`encryption: true`) needs its key file `<data folder>/keys/<id>.key` to open; the backup never
contains it (that would defeat the encryption). `backup()` returns its path as `keyFile`: keep a
copy of it apart from the backups. Restoring such a backup on a machine without the key file
fails with `KEY_REQUIRED` unless you pass the copy: `Antopus.restore(backup, target, { keyFile })`
checks that it opens the backup and installs it.

**`Antopus.restore(backup, target)`** checks that the backup is an Antopus database, refuses a
target that is open (in this process or another one), removes the target's old log (it belongs
to the old file), and puts the backup in place with the same copy-and-rename.

**`db.check()`** reads the whole database and changes nothing. It verifies the header (magic,
format, identity stamp, flags, and for an encrypted file its key block), that every page can be
read (encrypted: every page's authentication tag, also of unused pages), every B-tree (page
types, cells inside their page, keys in order and inside their parent's range, child and leaf
links, overflow chains, entry counts against the catalog), that no page is used twice (two trees,
a tree and the free list, a loop), the free list, that rows decode and sit under their own primary
key, and that indexes agree with rows (missing entries, entries for no row, unique entries
pointing at the wrong row). Each problem has a `kind`, a `message` naming the page, table or index,
and `page` / `table` / `index`. Pages that nothing uses (left by `DROP TABLE` until
`Antopus.compact()`) are counted in `stats.unusedPages`, not reported. Writers may go on while it
runs (a check that overlaps a commit is run again, the last time under the write lock).
`Antopus.check(file, { encryptionKey? })` opens, checks and closes a file.

### Closing

`db.close()` checkpoints everything into the database file and removes the log. A database
still open when the process has nothing left to do is closed the same way on `beforeExit`; that
never keeps the process alive, runs once per database, and is skipped for databases already
closed. (`process.exit()` and signals skip `beforeExit`: a write lock held at `process.exit()`
is still released, one left by a killed process is detected as stale, and the next open recovers
committed work from the log as usual.)

---

## Graph

Push any JSON and get a property graph: every object becomes a record with a label, nested objects become related records, and every property is indexed by label, name and value, so finding records by property, by type, and by what they are related to is an index lookup.

```typescript
const ada = await db.graph.push('Person', {
  name: 'Ada', role: 'CTO', born: '1815-12-10', skills: ['math', 'poetry'],
  company: { name: 'Acme', city: 'London' },               // a related record labelled "company"
  projects: [{ title: 'Engine' }, { title: 'Notes' }],      // two records labelled "projects"
});
ada.$id;                // 1
ada.company.$id;        // 2  (Person -[COMPANY]-> company)
```

`db.graph` is there on `new Antopus(...)` and on the simple client (`antopus(...)`); `db.as(ctx).graph` is the same graph seen with a security context.

**How JSON becomes a graph** (`push(label, json, opts?)`, one transaction: on any error nothing is stored)

| In the JSON | Becomes |
| :--- | :--- |
| the object (or each object of a top-level list) | a record with the label you give |
| a nested object under key `k` | a related record labelled `k`, linked parent → child with type `K` in upper snake case (`workHistory` → `WORK_HISTORY`) |
| a list of objects | one related record per object (a list may not mix objects and values) |
| text, numbers, booleans, `null` | properties of type `string`, `number`, `boolean`, `null` |
| ISO 8601 dates (`'2026-11-21'`, `'2026-11-21T10:00:00+05:30'`) and `Date` objects | type `datetime` (stored as ISO text, compared as instants; no zone means UTC) |
| a list of values | stays a list; each element is indexed under its own type (an empty list is indexed as `null`) |
| a list of 8 or more numbers with `{ vectors: true }` | type `vector` (one value, for embeddings) |
| `undefined` | left out |

Keys starting with `$`, and `__proto__`, `constructor`, `prototype` are refused, as are cycles, functions, symbols, bigints, `NaN`/`Infinity`, class instances and lists inside lists. Bounds (options of `push`): `maxDepth` 64 (at most 1 000), `maxRecords` 100 000, `maxValues` 2 000 000 index entries, `maxStringLength` 1 000 000, `maxArrayLength` 100 000, `maxKeys` 10 000. Every error is a `GraphError` with a `code` (`VALIDATION`, `LIMIT`, `NOT_FOUND`, `RLS`) and a message naming the path (`push: Person.company.tags[3]: ...`).

Records come back as `{ $id, $label, ...properties, $createdAt, $updatedAt }` (times in ms since 1970).

**Reading and changing records**

```typescript
await db.graph.get(ada.$id);                                   // the record, or null
await db.graph.set(ada.$id, { role: 'Chief Engineer', born: undefined });   // undefined removes a property
await db.graph.set(ada.$id, { name: 'Ada' }, { replace: true });            // keep only these properties
await db.graph.remove(ada.company.$id);                        // the record and all its relationships
await db.graph.remove(ada.$id, { cascade: true });             // ...and everything below it that nothing else points at
// → { records, edges }: how many of each were removed
```

**Relationships**

```typescript
const [ann, bob] = await db.graph.push('Person', [{ name: 'Ann' }, { name: 'Bob' }]);
await db.graph.link(ann.$id, bob.$id, 'KNOWS', { since: 2020 });   // → { id, type, from, to, data }; linking again updates it
await db.graph.unlink(ann.$id, bob.$id, 'KNOWS');                   // → how many were removed (both directions unless { direction })
```

**Finding records** — the operators of the simple ORM (`equals not in notIn gt gte lt lte startsWith endsWith contains has`), `$and / $or / $not`, and conditions on related records: a key that is a label, with an object that holds no operator, matches records related to a record of that label that matches it, at any depth.

```typescript
await db.graph.find({ labels: 'Person', where: { role: 'CTO', company: { name: 'Acme' } } });
await db.graph.find({ where: { born: { lt: '1900-01-01' }, skills: 'math' } });            // a list matches when one element does
await db.graph.find({ labels: 'Person', where: { $or: [{ role: 'CTO' }, { age: { gte: 60 } }], $not: { name: { startsWith: 'X' } } } });
await db.graph.find({ labels: 'Person', where: { company: { $relation: { type: 'COMPANY', direction: 'out' }, city: 'London' } } });
await db.graph.find({ labels: 'Company', where: { Person: { Project: { status: 'late' } } } });   // two steps away
await db.graph.find({ labels: 'Person', orderBy: ['-age', 'name'], skip: 20, limit: 10 });
await db.graph.find({ where: { $id: { in: [1, 2, 3] }, $createdAt: { gte: new Date('2026-01-01') } } });
```

**Aggregates**: `count`, `sum`, `avg`, `min`, `max`, `collect` (with `unique`, `limit`), optionally `groupBy`, and over related records with `label`:

```typescript
await db.graph.find({ labels: 'Person', aggregate: { n: 'count', avgAge: { avg: 'age' }, names: { collect: 'name' } }, groupBy: 'city', orderBy: '-n' });
// → [{ city: 'London', n: 12, avgAge: 41.5, names: [...] }, ...]
await db.graph.find({ labels: 'Company', where: { Person: { role: 'Dev' } }, aggregate: { devs: { count: true, label: 'Person' } }, groupBy: 'name' });
```

**Walking the graph**

```typescript
await db.graph.neighbours(ada.$id);                                        // one step, any type, both directions
await db.graph.neighbours(ada.$id, { depth: 3, type: ['KNOWS', 'COMPANY'], direction: 'out', labels: 'Person', limit: 50 });
// → [{ record, depth, edge }, ...]   nearest first, each record once
await db.graph.path(ann.$id, bob.$id, { maxDepth: 6, type: 'KNOWS' });    // shortest path → { records, edges, length } | null
```

Walks are breadth first and bounded: `depth` at most 32, `path` searches from both ends with `maxDepth` (default 8, at most 64), and both stop with a `LIMIT` error after `maxVisited` records (default 100 000; `find` has its own `maxVisited` for related-record conditions, default 1 000 000). Cycles are fine.

**Schema discovery, export and import**

```typescript
await db.graph.labels();          // [{ label: 'Person', count: 120 }, ...]
await db.graph.properties('Person');   // [{ label: 'Person', name: 'age', type: 'number', count: 118 }, ...]
await db.graph.relations();       // [{ type: 'COMPANY', from: 'Person', to: 'company', count: 120 }, ...]
const dump = await db.graph.export();               // plain JSON: { format: 'antopus-graph', version: 1, records, edges }
const { ids } = await other.graph.import(dump);     // one transaction; ids maps old ids to new ones
```

**Row-level security per label**, enforced on every path: a hidden record is not returned, not reachable through related-record filters, `neighbours` or `path`, and not counted by `labels`, `properties`, `relations` or aggregates; writes need `INSERT` (push, import), `UPDATE` (set — checked before and after the change; link and unlink, on the record they start from) and `DELETE` (remove, also each record a cascade takes; records the context cannot see are left alone).

```typescript
db.graph.policy('Invoice', { for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], using: (ctx, rec) => rec.tenant === ctx?.tenant });
await db.as({ tenant: 't1' }).graph.find({ labels: 'Invoice' });   // t1's invoices only
```

Policies also apply to plain `db.graph` (with `ctx` undefined), as SQL policies do. Once any label has a policy, the graph's tables are closed to SQL (the record table shows only rows the label policies allow).

The graph lives in five internal tables (`_antopus_graph_records`, `_edges`, `_props`, `_values`, `_stats`), so it is part of transactions (`db.transaction(...)` can mix SQL, documents and graph writes), the log, encryption, several processes sharing one file, and `Antopus.compact`.

---

## AI

Embeddings, semantic and hybrid search, questions in plain language (`db.ask`), and an MCP server for Claude Code, Cursor, VS Code and Claude Desktop. Any AI API or any local model works: the adapters are plain `fetch` (still zero dependencies), and any function of the same shape can take their place. Nothing of this is loaded until it is used.

```typescript
import { antopus, embedders, chatModels } from '@bigsur/antopus';

const db = antopus('./shop.arifdb', {
  Product: { name: 'string search', description: 'text embed', price: 'float' },
}, {
  ai: {
    embed: embedders.ollama({ model: 'nomic-embed-text' }),       // local; or openai, gemini, voyage, cohere, openaiCompatible ...
    chat: chatModels.deepseek({ apiKey: process.env.DEEPSEEK_API_KEY }),
  },
});

await db.product.add({ name: 'Trail runner', description: 'Light shoe for muddy mountain paths', price: 120 });
await db.product.search('something for hiking in the rain');                 // hybrid: words + meaning
await db.product.search('waterproof boots', { mode: 'semantic', where: { price: { lt: 150 } } });
const { answer, steps } = await db.ask('Which products cost less than 150?');
```

### Embedders

`ai.embed` turns texts into vectors. Without it, `embedders.basic()` is used: built in and offline, it hashes words and character 3-grams into 256 numbers. Be clear about what that gives: **it matches similar wording, not meaning** ("car" finds "cars" and "racing car", not "automobile"). For meaning, configure a model:

| Embedder | Where | Default model |
|---|---|---|
| `embedders.basic()` | built in, offline (default) | `basic:v1:256` |
| `embedders.ollama({ model?, baseUrl? })` | local Ollama, `POST /api/embed` | `nomic-embed-text` |
| `embedders.openaiCompatible({ baseUrl, model, apiKey?, dims? })` | any OpenAI-style `/embeddings`: LM Studio (`http://localhost:1234/v1`), llama.cpp server (`http://localhost:8080/v1`), vLLM, LocalAI, Together, Mistral, ... | — |
| `embedders.openai({ apiKey?, model?, dims? })` | OpenAI (`OPENAI_API_KEY`) | `text-embedding-3-small` |
| `embedders.gemini({ apiKey?, model? })` | Google (`GEMINI_API_KEY`, sent in a header) | `text-embedding-004` |
| `embedders.voyage({ apiKey?, model? })` | Voyage AI (`VOYAGE_API_KEY`) | `voyage-3.5` |
| `embedders.cohere({ apiKey?, model? })` | Cohere v2 (`COHERE_API_KEY`) | `embed-v4.0` |
| your function | anything | `Object.assign(async texts => vectors, { model: 'mine', dims: 384 })` |

DeepSeek has no embeddings endpoint: use it for chat and pair it with any embedder above. Every remote adapter sends texts in batches, times out (`timeoutMs`), retries 429 and 5xx with backoff (`retries`, `backoffMs`, honouring `Retry-After`), and never puts the API key in an error message.

### Automatic embedding

Fields marked `embed` (and graph properties given to `db.graph.indexProperty`) get their vectors on every write, by these rules:

- The embedding call happens **before** the write transaction takes the lock; the row and its vector are then saved together. No network call is ever made while the write lock is held.
- If embedding fails, **the write is not lost**: the row is saved and marked pending (in a table, so the mark survives a restart). A background job (timers that never keep the process alive, backoff from 1 s to 5 min: `ai.retry`) embeds pending rows later; `await db.ai.reindex()` does it at once. Rows written through SQL, or inside a `db.$tx` you opened (the lock is held there), are handled the same way: saved pending, embedded right after.
- Every vector index records the model and the vector length. Opened with another embedder, semantic search on it fails with a clear `MODEL_MISMATCH` error and new rows only queue, until `db.ai.reindex()` embeds everything again with the new model. Plain writes keep working.
- `ai.cache: true` keeps the vectors of texts already embedded in `_antopus_embed_cache` (keyed by SHA-256 of model + text), so the same text is never paid for twice.
- An `encrypted` field cannot be `embed` (refused when the schema is read): an embedding is a readable summary of the text. Password and encrypted values are never sent to any provider. Note that the text of `embed` fields **is** sent to the embedder you configure: with a hosted provider it leaves the machine; `basic()` and local servers keep it here.

```typescript
await db.ai.status();    // { embedder, chat, indexes: [{ name, model, dims, vectors, pending, blocked, approximate }], pending, lastError }
await db.ai.reindex();   // embed pending rows now; rebuild indexes made with another model
await db.ai.embed(['some text']);   // vectors from the configured embedder
```

### Hybrid search

`db.<model>.search(text, { mode })` ranks by words (BM25 over `search` fields), by meaning (nearest vectors of `embed` fields), or both (`'hybrid'`, the default for models with `embed` fields), fused with reciprocal rank fusion; every hit has `_score` (cosine similarity in `'semantic'` mode, the RRF score in `'hybrid'`). `where`, row-level security, soft deletes and paging apply in every mode: with a filter, the nearest vectors are looked for among the matching rows only.

The graph works the same way:

```typescript
await db.graph.indexProperty('bio');                       // all labels; or { label: 'Person' }. Safe on every start
await db.graph.search({ query: 'builds engines', labels: 'Person', where: { city: 'London' }, limit: 5 });
```

Up to 10 000 vectors per index, search compares every vector (an 8-bit scan picks candidates, the exact values decide). Above that, an **HNSW** graph is used (approximate; recall ≥ 0.9 in the tests, 0.99 on random data). The graph is kept in tables of the database, so it is transactional, encrypted with the database and recovered after a crash; inserts and deletes update it incrementally. Tune with `ai.hnsw: { threshold, m, efConstruction, efSearch }`, turn it off with `ai.hnsw: false`, or pass `exact: true` to one search.

### Ask

```typescript
const db = antopus('./app.arifdb', schema, { ai: { chat: chatModels.ollama({ model: 'qwen3' }) } });
const { answer, steps } = await db.ask('Who wrote the most posts last month?');
await db.as({ tenant: 't1' }).ask('How many open invoices do I have?');        // every tool runs as that tenant
await db.ask('Add a note "call Bob"', { write: true, maxSteps: 4, timeoutMs: 30_000 });
```

`db.ask` runs a tool-calling loop: the chat model reads the schema, looks things up with tools, and answers. It returns `{ answer, steps }` (every tool call, its arguments and result), plus `stopped: 'maxSteps' | 'timeout'` when it ended without an answer.

| Chat model | Where | Default model |
|---|---|---|
| `chatModels.deepseek({ apiKey? })` | `https://api.deepseek.com` (`DEEPSEEK_API_KEY`), tool calling | `deepseek-flash` (`deepseek-v4-pro` also available) |
| `chatModels.openai({ apiKey?, model? })` | OpenAI (`OPENAI_API_KEY`) | `gpt-4o-mini` |
| `chatModels.anthropic({ apiKey?, model? })` | Anthropic Messages API (`ANTHROPIC_API_KEY`) | `claude-opus-5-5` |
| `chatModels.gemini({ apiKey?, model? })` | Google (`GEMINI_API_KEY`) | `gemini-2.5-flash` |
| `chatModels.ollama({ model?, baseUrl? })` | local Ollama `/api/chat` | `llama3.1` |
| `chatModels.openaiCompatible({ baseUrl, model, apiKey? })` | LM Studio, llama.cpp, vLLM, Groq, Together, OpenRouter, ... | — |
| your function | anything | `async ({ messages, tools }) => ({ content?, toolCalls? })` |

The tools (the same set the MCP server offers): `describe_schema`, `find`, `get`, `search`, `sql_query`, `graph_find`, `graph_neighbours`; with `write: true` also `add`, `set`, `remove`, `graph_push`, `graph_link`. `db.ai.tools(opts)` gives you the set for your own agent loop. What they guarantee, whatever the model asks:

- they run with the caller's row-level security context (`db.as(ctx).ask`);
- encrypted fields and password hashes are never returned, filtered on, sorted on or written; internal tables are out of reach;
- `sql_query` is parsed and only `SELECT`, `WITH ... SELECT` and `EXPLAIN` run; anything that writes, anywhere in the statement, is refused;
- graph tools stay inside `labels` when a scope is given;
- arguments with `__proto__`, `constructor` or `prototype` keys, or too large or too deep, are refused;
- each result is capped (50 rows and 64 KiB by default: `maxRows`, `maxBytes`);
- the loop is bounded: `maxSteps` model turns (default 8), 8 tool calls per turn, and a total time budget (`timeoutMs`, default 120 s).

Tool results are sent to the chat model you configure; with a hosted model they leave the machine.

### MCP server

```bash
npx antopus mcp ./app.arifdb                 # stdio, read-only
npx antopus mcp ./app.arifdb --write         # also the write tools
npx antopus mcp ./app.arifdb --labels Person,Company --context '{"tenant":1}'
npx antopus mcp ./app.arifdb --http --port 7777 --token "$ANTOPUS_MCP_TOKEN"   # POST http://127.0.0.1:7777/mcp
npx antopus mcp --install ./app.arifdb       # register with Claude Code, Cursor, VS Code and Claude Desktop
```

Or let the app register itself while you develop: `antopus('./app.arifdb', schema, { mcp: true })` (or `'write'`) merges an `antopus` entry into `.mcp.json` (Claude Code), `.cursor/mcp.json` (Cursor) and `.vscode/mcp.json` (VS Code) in the project root (the nearest folder with a `package.json`). Other servers in those files are kept, nothing changes when the entry is already there, files that are not plain JSON (comments) are left alone with a warning, and nothing is written when `NODE_ENV=production`. `--install` also writes Claude Desktop's `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`, Linux `~/.config/Claude/`), if the app is installed.

```json
{ "mcpServers": { "antopus": { "command": "npx", "args": ["antopus", "mcp", "app.arifdb"] } } }
```

The server speaks MCP (JSON-RPC 2.0, protocol `2025-06-18`; older clients get their version): `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list` and `resources/read` (the schema as `antopus://schema`). Over stdio, stdout carries protocol messages only. Safety: read-only unless `--write`; it refuses to start when `NODE_ENV=production` unless `--allow-production`; the HTTP transport needs a token of 16+ characters (compared in constant time), binds `127.0.0.1` unless `--host` says otherwise, refuses requests from foreign browser origins and caps bodies at 1 MiB. An encrypted database needs its key: set `ANTOPUS_KEY` in the client's environment (or `--key`); keys are never written to config files.

### Limits

- `basic()` matches wording, not meaning. Use a real embedding model for meaning.
- Vectors are compared by cosine similarity. Up to the threshold every vector is scanned; HNSW above it is approximate (`exact: true` to compare all).
- One vector per field: long texts are embedded whole (split them into records yourself if they exceed the model's input size).
- Fields written by the builder API (`db.orm`) and through SQL get vectors through the pending path (shortly after the write), not in the same transaction.
- When an embedding model changes, `reindex()` re-embeds everything, which costs a call per row with a hosted provider.
- The MCP HTTP transport answers with JSON only (no server-sent events, no server-initiated messages).

---

## Search

Search indexes live in the same file. An index can follow a SQL table or a collection (inserts, updates and deletes are picked up in the same transaction), or you can add documents yourself.

```typescript
const products = await db.search.createIndex('products', {
  source: { table: 'products' },            // or { collection: 'products' }, or omit and use put()/bulk()
  analyzer: 'english',                      // stopwords + stemming ("running" matches "run")
  mappings: {
    title: { type: 'text', keyword: true }, // full-text, plus exact "title.keyword" for filters/sorting/facets
    description: 'text',
    brand: 'keyword',
    price: 'number',
    released: 'date',
    inStock: 'boolean',
  },
});

// A plain string searches every text field: "phrases", +required, -excluded, prefix*
await products.search('wireless "noise cancelling" -earbuds');

// Or the Elasticsearch query DSL
const res = await products.search({
  query: {
    bool: {
      must: { multi_match: { query: 'headphnoes', fields: ['title^3', 'description'], fuzziness: 'AUTO' } },
      filter: [{ term: { brand: 'Sonic' } }, { range: { price: { lt: 200 } } }],
    },
  },
  sort: ['_score', { price: 'asc' }],
  highlight: { fields: ['title', 'description'] },
  aggs: { brands: { terms: { field: 'brand' } } },
});
res.hits.hits[0]._score; res.hits.hits[0].highlight; res.aggregations.brands.buckets;

await products.suggest('title', 'wire');   // autocomplete → [{ text: 'wireless', freq: 42 }, …]
```

**Vectors and hybrid ranking.** Store embeddings from any model in a `vector` field (cosine, dot_product or l2_norm). Search is exact: an 8-bit copy is scanned to pick candidates, which are then re-scored with the full values.

```typescript
const docs = await db.search.createIndex('docs', { mappings: { embedding: { type: 'vector', dims: 384 }, text: 'text' } });
await docs.search({ knn: { field: 'embedding', query_vector: q, k: 10, filter: { term: { lang: 'en' } } } });
await docs.search({ query: { match: { text: 'rust async' } }, knn: { field: 'embedding', query_vector: q, k: 20 }, rank: { rrf: {} } });
```

**Defining indexes in code.** `db.search.defineIndex(name, options)` is safe to call on every start. It creates the index, does nothing if it is unchanged, or rebuilds it when the definition changed. `fields` limits what is indexed, and `transform` shapes each row:

```typescript
await db.search.defineIndex('people', {
  source: { table: 'people' },
  transform: row => (row.active ? { name: `${row.first} ${row.last}`, city: row.city } : null),   // null skips the row
});
```

<details>
<summary><b>Search reference</b>: queries, field types, analyzers, aggregations, geo, scoring</summary>

<br>

| | Supported |
| :--- | :--- |
| **Queries** | `match` (operator, fuzziness, minimum_should_match), `multi_match` (field^boost, best/most_fields, phrase, bool_prefix), `match_phrase` (slop), `match_phrase_prefix`, `match_bool_prefix`, `simple_query_string`, `term`, `terms`, `range`, `exists`, `prefix`, `wildcard`, `fuzzy`, `ids`, `bool` (must / should / filter / must_not, minimum_should_match), `constant_score`, `match_all`, `knn`, `geo_distance`, `geo_bounding_box`, `function_score`, `script_score` |
| **Field types** | `text`, `keyword`, `number`, `date`, `boolean`, `vector` (`dims`, `similarity`), `geo_point`; unknown fields are mapped automatically (`dynamic: false` turns this off) |
| **Analyzers** | `standard` (Unicode words, lowercase, accent-folding, CJK per character), `english`, `whitespace`, `keyword`, or custom `{ tokenizer, filter: ['lowercase', 'asciifolding', 'stop', 'porter_stem', 'possessive'], stopwords }` |
| **Results** | BM25 relevance, sort by fields/`_score`, `from`/`size`, `_source` filtering, highlighting (fragment size, tags) |
| **Aggregations** | `terms`, `range`, `histogram`, `date_histogram`, `filter`, `stats`, `avg`, `min`, `max`, `sum`, `value_count`, `cardinality`, nested sub-aggregations |

**Geo.** `geo_point` fields take `{ lat, lon }`, `[lon, lat]`, `"lat,lon"` or a geohash. Use `geo_distance` and `geo_bounding_box` (including boxes across the date line), and sort with `{ _geo_distance: { location: point, order: 'asc', unit: 'km' } }`.

**Custom scoring.** `function_score` with `field_value_factor`, `gauss` / `exp` / `linear` decay (numbers, dates, geo distance), `random_score`, filtered `weight`s, `score_mode`, `boost_mode`, `max_boost` and `min_score`. `script_score` takes a JavaScript function (`doc => doc._score * Math.log(2 + doc.values('likes')[0])`); scripts are never accepted as text.

Index handles from `db.search.index(name)` work right after opening the database. `reindex()` rebuilds an index and `db.search.dropIndex(name)` removes it. An index whose document count no longer matches its table rebuilds itself when the database opens.

</details>

<details>
<summary><b>Elasticsearch-compatible REST API</b></summary>

<br>

Mount `createSearchHandler(db.search, { basePath: '/es' })` on any Node HTTP server, Express or Connect, and point simple Elasticsearch clients at it. Studio serves it at `/es`.

| Method | Path |
| :--- | :--- |
| `PUT` / `DELETE` / `HEAD` / `GET` | `/:index` (mappings and analysis settings; creating and deleting need `allowIndexManagement`) |
| `GET` | `/:index/_mapping`, `/_cat/indices` |
| `PUT` / `POST` / `GET` / `DELETE` | `/:index/_doc/:id`, `POST /:index/_doc`, `PUT /:index/_create/:id`, `GET /:index/_source/:id` |
| `POST` | `/:index/_update/:id` (`doc`, `doc_as_upsert`, `upsert`), `/_bulk`, `/:index/_bulk` (NDJSON) |
| `GET` / `POST` | `/:index/_search` (query DSL or `?q=`), `/:index/_count`, `POST /:index/_delete_by_query`, `/:index/_refresh` |

</details>

---

## Row-level security

Enforce tenant isolation inside the query engine instead of repeating `WHERE tenant_id = …` everywhere:

```typescript
db.policy('projects', {
  for: ['SELECT', 'UPDATE', 'DELETE'],
  using: (ctx, row) => row.tenant_id === ctx.tenantId,
});

const tenantDb = db.as({ tenantId: 'org_apple' });
await tenantDb.query('SELECT * FROM projects;');   // only org_apple's rows
```

---

## Object storage

Files of any size, stored in the same database file. Each file keeps its content type, size, MD5 checksum and your own metadata.

```typescript
await db.storage.createBucket('avatars');
const avatars = db.storage.bucket('avatars');

await avatars.upload('users/42.png', pngBytes, { contentType: 'image/png', metadata: { owner: 'u42' } });
const file = await avatars.download('users/42.png');   // { data, contentType, size, etag, metadata, … }
const page = await avatars.list({ prefix: 'users/', delimiter: '/', limit: 100 });   // { files, folders, nextCursor }
await avatars.delete('users/42.png');
```

<details>
<summary><b>Streaming, access rules and the HTTP API</b></summary>

<br>

**Streaming** keeps memory flat for large files. Uploads accept Node streams, web streams, `Blob`s or async iterables, and downloads can stream a byte range:

```typescript
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

await avatars.upload('videos/intro.mp4', createReadStream('./intro.mp4'), { contentType: 'video/mp4' });
const dl = await avatars.downloadStream('videos/intro.mp4', { start: 0, end: 1_048_575 }); // first 1 MB
await pipeline(dl!.stream, createWriteStream('./part.mp4'));
```

A running download keeps reading the version it started with, even if the file is replaced or deleted meanwhile. Whole-file downloads are checked against the stored MD5. Other operations: `stat(key)` (details only), `update(key, { contentType, metadata })` (no re-upload), and the `md5` upload option to reject content that doesn't match.

**Access rules** work like table policies. They filter listings, hide files (download/stat return `null`), and block uploads, updates and deletes:

```typescript
db.storage.policy({
  for: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  using: (ctx, file) => file.metadata.owner === ctx?.userId,
});
const mine = db.as({ userId: 'u42' }).storage.bucket('avatars');
```

**HTTP API.** Mount the storage endpoints in your own server (plain `node:http`, Express or Connect):

```typescript
import http from 'node:http';
import { createStorageHandler } from '@bigsur/antopus';

const storage = createStorageHandler(db.storage, {
  basePath: '/files',
  context: req => ({ userId: req.headers['x-user-id'] }),   // feeds storage policies
  maxUploadBytes: 100 * 1024 * 1024,
});
http.createServer(storage).listen(3000);
```

| Method | Path | |
| :--- | :--- | :--- |
| `GET` | `/buckets` | List buckets |
| `POST` / `DELETE` | `/buckets` `{name}` / `/buckets/:bucket?force=true` | Create / delete bucket (with `allowBucketManagement`) |
| `GET` | `/buckets/:bucket/files?prefix=&delimiter=&limit=&cursor=` | List files and folders |
| `PUT` | `/buckets/:bucket/files/<key>` | Upload (streamed). Headers: `Content-Type`, `Content-MD5`, `X-Metadata` (JSON) |
| `GET` / `HEAD` | `/buckets/:bucket/files/<key>` | Download, with `Range`, `ETag` / `If-None-Match`, `?download=1` |
| `PATCH` | `/buckets/:bucket/files/<key>` `{contentType, metadata}` | Update details |
| `DELETE` | `/buckets/:bucket/files/<key>` | Delete |

Files are served with `Content-Security-Policy: sandbox`, so uploaded HTML or SVG can't run scripts on your site.

</details>

---

## Studio

A built-in web console: an overview of the database, tables with inline cell editing, the SQL
console with **EXPLAIN** (the plan without running the query), views, the **graph** drawn as
records and relationships (click a record to open its neighbours, show or hide labels), a
**property browser** (labels, their properties with types, counts and coverage, relationship
kinds), **semantic search** over every vector index (works offline with the built-in `basic()`
embedder), a **key-value browser** (namespaces, keys by prefix, values, delete), search indexes
with highlighted results and facets, and storage buckets with uploads. Everything is served by
the one local server: no CDN, no external files.

```bash
npx antopus                              # the default database
npx antopus ./app.arifdb                     # any file
npx antopus studio ./app.arifdb --port 8080
npx antopus studio ./vault.arifdb            # encrypted, no key given: the page asks for it
```

Or start it with your app (the Studio code is loaded only when this option is on):

```typescript
const db = new Antopus({ path: './app.arifdb', studio: true });   // http://localhost:5555, or studio: { port: 8080 }

import { startStudio } from '@bigsur/antopus/studio';
const studio = await startStudio({ path: './app.arifdb', port: 8080 });   // studio.url, studio.close()
```

Studio can stay open while your app runs. Tables and rows your app writes show up without a restart.

**Encrypted files.** With `--key` / `ANTOPUS_KEY` the file opens at once. Without, Studio starts
locked and its page asks for the key: the browser sends it once to the local server and keeps it
nowhere (not in storage, cookies or the URL); a wrong key costs a one-second pause. The key is
only accepted from this machine, never over the network.

**Safety.** Studio has no login: it listens on `localhost` by default and warns when told to
listen elsewhere. It refuses requests whose `Host` is not this machine (DNS rebinding) and writes
that come from another site (`Origin` / `Sec-Fetch-Site`), sends no CORS headers unless you set
`cors`, caps request bodies, and checks every table, view, label, property, index and key name
against what exists before using it. The graph views read through `db.graph`, so graph policies
apply: a record a policy hides does not appear in the picture, in neighbour lists, counts or
search results. Internal `_antopus_` tables are not shown as tables.

## Command line

```bash
npx antopus [studio] [file]            # the Studio (default command)
npx antopus mcp <file> [--write]       # MCP server for AI tools (npx antopus mcp --help)
npx antopus check <file>               # read everything, report problems (exit 2 if any)
npx antopus backup <file> <target>     # consistent copy while apps write
npx antopus restore <backup> <target> [--force] [--key-file <file>]
npx antopus upgrade <file>             # a 0.2.x file to format 2 (keeps <file>.v1.bak)
npx antopus encrypt <file> --key <key> # or --auto-key for a key file in your data folder
npx antopus decrypt <file> --key <key>
npx antopus compact <file>
npx antopus verify                     # check this installed package against its release signature
npx antopus about [file] [--json]      # version, signature, format (of a file: from its header)
```

Every command has `--help`. Keys go in `--key <key>` or, better, the `ANTOPUS_KEY` environment
variable. Exit codes: 0 done, 1 failed (with the reason, no stack trace), 2 found a problem
(`check`) or not signed (`verify`).

---

## Benchmarks

*Node v24, Windows 64-bit, file-backed database with the write-ahead log, every write durable and atomic.*

| Operation | Throughput |
| :--- | ---: |
| Point lookup by primary key | ~120,000 queries / sec |
| Inserts, one transaction each | ~15,000 / sec |
| Inserts inside one transaction | ~37,000 / sec |
| ORM `findUnique` by id / by unique field | ~107,000 / ~68,000 per sec |
| ORM `create` | ~11,000 / sec |
| Vector kNN, 20,000 × 384 dims, exact | ~55 ms per query |

```bash
npm run bench
```

### At scale: a million relational rows

A stress test on a 4-core Linux box (ext4 SSD, durable WAL): **100,000 users → 600,000 posts → 300,000 comments ≈ 1,000,000 rows** in one file, with unique, B-tree and full-text indexes and cascade foreign keys.

| At ~1M rows (1.75 GB file) | Result |
| :--- | ---: |
| Build the whole dataset (batched ORM writes, every commit durable) | ~1,300 rows / sec |
| Point lookup by a unique field | **0.11 ms** |
| Relational join — a user with its posts and their comments | **1.5 ms** |
| Full-text search, a selective term (~0.1% of rows) | **6.7 ms** |
| Full-text search, a term matching **all** 600k rows | ~8 s |
| Cascade delete (user → posts → comments) | correct, atomic |

Written by **four concurrent processes**, the counts came out exact with no data loss or corruption — and the wall-clock matched a single process (742 s vs 754 s), because writers take turns through the lock. Concurrency here buys **safety under contention, not write speed**.

What the numbers teach: indexed and point reads stay in the low milliseconds at a million rows, while anything that must scan or rank the whole table — a non-selective search, a `GROUP BY`, an un-indexed sort over hundreds of thousands of rows — costs seconds. Index the columns you filter or sort on, and keep search terms selective.

---

## Security & Penetration Testing

Antopus undergoes automated security, penetration, and stress testing. A dedicated 41-vector security test suite covers the STRIDE threat model across the engine core:

| Threat Category | Audited Vector | Security Guarantee |
| :--- | :--- | :--- |
| **SQL Injection (SQLi)** | Parameter bindings, grammar escapes, quote boundaries | Literals never execute as SQL grammar; strict AST isolation |
| **ReDoS & LIKE Fuzzing** | Regex metacharacters in `LIKE` (`.*`, `(a+)+$`, `?`) | Metacharacters automatically escaped into literal matches |
| **Multi-Tenant RLS** | Cross-tenant `SELECT`, `INSERT`, `UPDATE`, `DELETE` | Zero data leakage; unauthorized rows completely omitted |
| **Context Spoofing** | Prototype tampering (`__proto__`), fake system context | Strict context object validation; `SYSTEM_CONTEXT` is a unique symbol |
| **Path Traversal** | Bucket names, blob keys (`../`, `\0`, absolute paths) | Directory separators and NUL bytes rejected (`StorageError: INVALID`) |
| **Storage Integrity** | Tampered uploads, mismatched MD5 hashes | Checksum verification rejects corrupted uploads (`CHECKSUM_MISMATCH`) |
| **WAL Bit-Flip Injection** | Corrupted disk log records, severed writes | CRC32 validation discards corrupted tail and recovers clean state |
| **Memory & Slotted Pages** | Truncated byte buffers, negative slot offsets | Out-of-bounds reads return `null`; oversized writes rejected |
| **Cache Starvation** | 8-page buffer pool (32KB cache) under 1,000-row churn | Continuous LRU page eviction and disk flushing without corruption |
| **NoSQL Prototype Safety**| Documents containing `__proto__` / `constructor` | Global `Object.prototype` protected from pollution |
| **HTTP Studio & REST API** | Malformed JSON, unmapped indices, internal table access | `_storage_*` and `_search_*` tables shielded from external inspection |

```bash
# Run the 41-vector penetration and security test suite
npm run test:security

# Run the complete test suite (214 tests across 57 suites)
npm test
```

For the comprehensive methodology, vulnerability assessments, and verification details, read the **[Penetration Testing & Security Audit Report](PEN_TEST_REPORT.md)**.

---

## Architecture

```
src/
├── storage/       pages (4KB slotted), LRU buffer pool, free list, overflow chains, VFS, transactions
├── wal/           write-ahead log: checksummed page images, crash recovery, cross-process lock
├── btree/         on-disk B+ trees with linked leaves (tables and indexes)
├── parser/        zero-dependency SQL lexer and parser
├── engine/        catalog (schemas, indexes, counters) and query executor (planner, aggregates)
├── collection/    document store
├── graph/         property graph: push JSON, value and edge indexes, traversal, paths
├── orm/           schema builders (t.*), typed client, automatic schema sync
├── search/        analyzers, inverted index + BM25, query DSL, vectors, geo, REST handler
├── blob/          object storage and its HTTP handler
├── rls/           row-level security policies
├── studio/        embedded HTTP server and web UI
├── cli.ts         `npx antopus`
└── index.ts       Antopus facade and public exports
```

<details>
<summary><b>Storage format</b></summary>

<br>

| Layer | Details |
| :--- | :--- |
| Page 0 | magic `ANTOPUS1`, version, catalog B+ tree root, free-list head |
| Pages | 4KB, 16-byte header (type, item count, free pointer, next/prev page), slotted records |
| Rows | compact binary records; values larger than a page spill into overflow chains |
| WAL | 16-byte header (magic, checkpoint generation, commit counter) followed by CRC32-checked page records; a transaction counts once its COMMIT record is intact |
| Checkpoints | committed pages are copied into the database file when the log reaches ~16 MB, on open after a crash, and on close |

</details>

---

## Development

```bash
npm install
npm test          # node:test suite (tsx), including multi-process tests
npm run build     # tsup → dist/ (ESM, split into chunks, minified, .d.ts); then dist/cjs/ (CommonJS, same layout)
npm run bench     # benchmarks
```

## License

Antopus is free to use under the **[Antopus Software License](LICENSE)** — a proprietary, source-available license from BigSur Corp. You may install it, run it and embed it in your own applications at no cost. The source is published so you can read and evaluate it, but Antopus is **not open source**. For uses beyond the license, contact connect@bigsur.in

<div align="center">
<br>
<img src="assets/icon.svg" width="40" alt="Antopus">
<br>
<sub>Built from scratch in TypeScript. Zero dependencies.</sub>
</div>
