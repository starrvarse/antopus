# Changelog

## 0.3.0 (2026-11-21)

### Read this before upgrading

- **The file format is now version 2.** A file written by 0.2.x is upgraded the first time 0.3.0 opens it.
  The upgrade runs under the write lock, keeps a one-time backup as `<file>.v1.bak`, and is safe to
  interrupt. **Do not open an upgraded file with 0.2.x.** It does not know format 2. To go back, use the
  `.v1.bak` copy. You can also upgrade ahead of time with `npx antopus upgrade <file>`.
- **A non-empty file that is not an Antopus database is now refused** instead of being initialised over it.
  Earlier versions overwrote such a file.
- **SQL parsing is stricter.**
  - Text after a statement is an error. It used to be ignored, so `SELECT * FROM t x WHERE …` (an alias
    before `WHERE`) returned every row.
  - A string literal without its closing quote is an error. It used to be read to the end of the text.
  - `''` inside a string is one quote character.
  - `db.exec` splits statements with the lexer, so a `;` inside a string or comment no longer splits.
  - An unterminated `CREATE TABLE` no longer hangs.
- **The Studio refuses requests whose `Host` header does not name this machine** (DNS rebinding) when it
  listens on localhost. It also refuses writes from another origin or site. Tools that are not browsers are
  not affected.
- **`main` and `require` now point to `dist/cjs/index.js`** (CommonJS, with types in `dist/cjs/`). ESM
  `import` still uses `dist/index.js`. New entry points: `@bigsur/antopus/search`, `/graph`, `/ai` and
  `/studio`.
- **The default file is `default.arifdb`.** An old `default.db` in the data folder is renamed on first use,
  with its side files. Any path you pass is used as given. Files are recognised by their content, not their
  name.
- **The licence is now the Antopus Source-Available License 1.0.** It is free to use, modify and fork,
  including commercially. The notices and the credit "Based on Antopus by Arif Hussain" must stay, and the
  name "Antopus" and the `.arifdb` format name may not be used for another product. See `LICENSE`.
- Node 20.15 or later, as before. Still no runtime dependencies.

### Added

**File format v2 and identity (step 1)**
- Every database header and log carries an identity stamp derived from the signature, checked on open. The
  log checksum is seeded from it.
- Automatic, crash-safe upgrade from format 1, including from several processes at once.
- `db.about()` returns name, version, signature, format version, path and whether the file is encrypted.
- `.arifdb` is the recommended extension.

**Encryption (step 2)**
- Whole-database encryption. Every page and every log record is AES-256-GCM with a fresh nonce and a key per
  page, and the file id and page number are bound in. A changed, moved or foreign page fails with
  `EncryptionError` `TAMPERED` and never returns wrong data.
- `encryptionKey`: a 32-byte key, or a passphrase stretched with scrypt.
- `encryption: true` keeps a generated key in the user's data folder.
- `db.rekey(newKey)` is instant, whatever the file size.
- `Antopus.encrypt(file, key)` and `Antopus.decrypt(file, key)` convert a file in place.
- Clear errors: `WRONG_KEY`, `KEY_REQUIRED`, `NOT_ENCRYPTED`, `TAMPERED`.
- Field encryption: `.encrypted()` (with an optional exact-match `lookup`) and `t.password()` (a scrypt hash
  that is never returned, plus `verifyPassword`). Option `fieldKey`.

**SQL (step 3)**
- Joins: `INNER`, `LEFT` and `CROSS`, through an index lookup or a hash join.
- `WITH` and `WITH RECURSIVE`, with limits (`limits.recursion`, `limits.recursiveRows`, `limits.joinRows`).
- Subqueries: `IN`, `EXISTS`, scalar, and in `FROM`.
- `UNION` / `UNION ALL`, `HAVING`, `BETWEEN`, `CASE`, `IN` lists, `OR` and parentheses, arithmetic and `||`,
  `DISTINCT`, and several `ORDER BY` terms.
- `ALTER TABLE` (add column, rename table, rename column).
- `INSERT … ON CONFLICT … DO NOTHING | DO UPDATE`, and `RETURNING` on insert, update and delete.
- `EXPLAIN`, and views (`CREATE VIEW`, `DROP VIEW`).
- `db.prepare(sql)`.
- Row-level security applies to every table a statement reaches.
- Faster:
  - counts from an index
  - `IN` on an index in one pass
  - `ORDER BY … LIMIT` on an indexed column walks the index
  - a cache of parsed statements
  - index choice by statistics
  - group commit (writers in `synchronous: 'full'` share one disk sync)

**The simple API (step 4)**
- `antopus(path, schema)` returns a typed client at once.
- Schemas are short strings: `'string unique'`, `'User'`, `'Post[]'`, `'admin | member = member'`,
  `'text search embed'`, `'string encrypted lookup'`, `'password'`, `'int min(0)'`, `'string email'`, and
  more. Types are inferred in full. `id`, `createdAt` and `updatedAt` are added automatically.
- Methods: `add`, `addMany`, `get`, `find`, `first`, `count`, `exists`, `set`, `remove`, `restore`,
  `upsert`, `search`, `verify`, `history`, `watch`.
- An awaitable chain: `where().with().sort().limit().skip().select()`.
- Smart relation writes, `$softDelete`, `$history` and `$ttl`.
- `db.$tx`, `db.as(ctx)`, `` db.sql`…` ``.
- The builder API (`t.*`, `db.orm`) is unchanged. Relation filters, sorting by an index, `in` filters and
  counts are much faster in both APIs.

**Property graph (step 5)**
- `db.graph.push(label, json)` turns nested JSON into linked records, with types inferred.
- `find` with operators and traversal at any depth, `neighbours`, shortest `path`, `link`, `unlink`, `set`,
  `remove` (with cascade), aggregates.
- Schema discovery: `labels`, `properties`, `relations`. `export` and `import`.
- Per-label row-level security.
- Lookups by label and value are index reads.

**AI (step 6)**
- Embedders:
  - `basic()`: built in, offline, and the default.
  - OpenAI.
  - Any OpenAI-compatible server: LM Studio, llama.cpp, vLLM.
  - Ollama, Gemini, Voyage and Cohere.
- Chat models: DeepSeek, OpenAI, OpenAI-compatible, Ollama, Anthropic and Gemini.
- All adapters use plain `fetch`, with timeouts and retries. API keys never appear in error text.
- Fields marked `embed`, and graph properties chosen with `graph.indexProperty`, are embedded when they are
  written. A failed embedding is kept pending, and `db.ai.reindex()` fills it in later.
- Hybrid search: filters, BM25 and vectors, fused with RRF.
- An HNSW index is used above 10 000 vectors.
- `db.ask(question)` runs a tool-calling loop over a shared tool set, read-only by default.
- An MCP server: `npx antopus mcp`, over stdio or over HTTP with a token. With the option `mcp: true`, it
  writes the config files for Claude Code, Cursor and VS Code.

**Everyday features (step 7)**
- Live queries: `db.watch(table)` and `db.<model>.watch(filter)` report changes after commit, from other
  processes too.
- `db.backup(file)` works while writers keep going. `Antopus.restore`.
- `db.check()` verifies every page, tree, the free list and that indexes agree with rows.
- Expiring rows (`$ttl`, `collection(name, { ttl })`).
- A key-value store, `db.kv`, with expiry, atomic `incr` and namespaces.
- Open databases close cleanly when the process exits.

**Studio and packaging (step 8)**
- Studio:
  - an overview and a graph view
  - a property browser and semantic search
  - EXPLAIN in the SQL console, and views
  - a key-value browser
  - a key prompt for encrypted files (the key is accepted only from this machine)
- Every Studio endpoint checks Host, Origin and body size.
- The Studio, the AI engine and MCP load only when used. Importing the package loads 471 KB instead of
  1.13 MB.
- Minified builds with source maps. Entry points for ESM and CommonJS.
- CLI commands: `studio`, `mcp`, `check`, `backup`, `restore`, `upgrade`, `encrypt`, `decrypt`, `compact`,
  `verify`, `about`.

**Release (step 9)**
- Signed releases. The build writes `dist/SIGNATURE.json` (the SHA-256 of every file and an Ed25519
  signature). `npx antopus verify` checks the installed package against the release key embedded in it. A
  build from source without the release key is not signed, and `verify` says so.
- Every source file and every built file starts with the signature line.
- Benchmarks against Prisma and Drizzle (SQLite) are in `bench/` and `BENCHMARK_REPORT.md`.
- Pen-test round 3 is in `PEN_TEST_REPORT.md`. Its checks run in CI as `src/security.test.ts`.

### Fixed

- An instance that failed to open (for example with a wrong key) and was never closed left its log behind.
  After `Antopus.decrypt`, the next open then failed with "…wal is the log of an encrypted database".
  A failed open now releases its files at once. It never deletes a log that holds records or that another
  connection uses. `Antopus.encrypt` and `Antopus.decrypt` also remove an empty, unused leftover log of the
  other kind.
- AI adapters: when a provider echoed the API key near the length cut of an error message, part of the key
  could appear in the error. The key is now removed before the text is shortened.
- An encrypted file with hostile scrypt settings could cost about 17 s of CPU per open attempt. Total work is
  now capped at 16 times the default.
- `kv.incr` refuses to pass `Number.MAX_SAFE_INTEGER` instead of losing increments.
- MCP over HTTP keeps at most 1 000 session ids, and closes the connection after refusing an oversized body.
- `FileVFS` no longer truncates a file another process has just created.
- A closed database releases its `AsyncLocalStorage`.
