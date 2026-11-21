# Antopus Database Penetration Testing & Security Audit Report

This report has three rounds. **Round 3** (below) tested what 0.3.0 added. **Rounds 1 and 2** (further down,
unchanged apart from this note) tested 0.2.4 to 0.2.7.

---

## Round 3: version 0.3.0 (November 21, 2026)

**Scope:** everything 0.3.0 added. That covers whole-database and field encryption, the new SQL (joins, CTEs,
`ON CONFLICT`, `RETURNING`, views, `''` quoting, statement splitting), the simple API, the property graph,
the key-value store, the AI tool set, `db.ask`, the MCP server, the Studio's new endpoints, the AI provider
adapters and release signatures.
**Method:** each attack runs against the real engine, on the source and on the built, minified package
(`dist/`). The checks are committed as `src/security.test.ts` (cases in `src/security.test-cases.ts`), so they
run in CI. `test/pentest3.mts` runs the same cases on both targets.
**Environment:** Node v22.23.3, Linux x64, 4 vCPU, shared server.

### Results

| Suite | Against `src` | Against `dist` |
| :-- | :-: | :-: |
| Round 1 (`test/pentest.mts`, 30 checks) | 30 / 30 pass | 30 / 30 pass |
| Round 2 (`test/pentest2.mts`, 11 checks) | 11 / 11 pass | 11 / 11 pass |
| Round 3 (`test/pentest3.mts`, 22 cases, several hundred attacks) | 22 / 22 pass | 22 / 22 pass |

All rows are after the fixes below. Before the fixes, round 3 found the problems in the next table.

### Found and fixed in round 3

| # | Finding | Severity | Status |
| :-- | :-- | :-- | :-- |
| R3-1 | AI adapters: part of the API key could appear in error text | **MEDIUM** | Fixed |
| R3-2 | Encrypted file: hostile scrypt settings in the key block cost about 17 s of CPU per open | LOW | Fixed |
| R3-3 | SQL: a string literal without its closing quote was read to the end of the text | LOW | Fixed |
| R3-4 | `kv.incr` went past 2^53 − 1 and lost increments without a word | LOW | Fixed |
| R3-5 | MCP over HTTP: session ids grew without limit; a refused body left the connection open | LOW | Fixed |
| R3-6 | A failed open (wrong key) that was never closed left its log behind; after `Antopus.decrypt` the file no longer opened | LOW (availability) | Fixed |

**R3-1. Partial API key in error text (MEDIUM).** When a provider echoed the key in an error, the adapter
cut the message to 300 characters (200 for a body that was not JSON) and only then removed the key. If the
key crossed the cut, the remaining part no longer matched, so up to about 30 characters of it appeared in the
error message and in any log that recorded it. A generic `sk-…` pattern hid some of these cases, but not keys
in other formats such as Gemini's `AIza…`. This was measured with a stub provider: 22–29 characters of a
41-character key showed. **Fix:** the key is removed from the whole text first, and the text is cut after.
The test sends the key at eight offsets around both cuts through eight adapters (embedders and chat models),
plus an unreachable server and a key in the URL's query string. No prefix of 8 or more characters may appear.

**R3-2. Hostile scrypt settings (LOW).** The key block of an encrypted file stores its scrypt settings. The
existing check bounded memory (256 MB) but not total work. The most it allowed (2^20, r = 2, p = 16) took
16.9 s per open attempt, against 0.12 s for the default. Anyone who can change the file can also damage it, so
this is a denial of service against someone who opens a file they received. **Fix:** total work N·r·p is
capped at 16 times the default, about 2 s. Such a file is now refused with `UNSUPPORTED` at once.

**R3-3. Unterminated string literal (LOW).** `SELECT 'abc` ran and returned `abc`. Text built by string
concatenation with a quote missing ran as a different statement from the one written. Parameters were never
affected. **Fix:** an unterminated `'…` or `"…` is an error ("Unterminated string: the quote at position N is
never closed"), in `query`, `exec` and the statement splitter alike. A `/* …` comment with no end still runs to
the end of the text, as in SQLite.

**R3-4. Counter precision (LOW).** `kv.incr` on `Number.MAX_SAFE_INTEGER` returned 2^53, and the next
increment returned 2^53 again. **Fix:** an increment of whole numbers that would pass 2^53 − 1 is refused with
a `RangeError`.

**R3-5. MCP HTTP sessions (LOW, needs the token).** Each `initialize` added a session id to a set that was
never trimmed. **Fix:** the newest 1 000 are kept. A body over the 1 MB cap is answered with 413 and
`Connection: close`, because the rest of that body is never read.

**R3-6. Leftover log after a failed open.** An instance that failed to open (for example with a wrong key) and
was never closed kept its empty log registered. A later `Antopus.decrypt` sealed that log, and the plain file
it produced then refused to open: "…wal is the log of an encrypted database, but … is not encrypted". **Fix:**
a failed open releases its files at once, without waiting for `close()`. It never deletes a log that holds
records or that another open connection uses. `Antopus.encrypt` and `Antopus.decrypt` also remove an empty,
unused leftover log of the other kind. Regression tests are in `src/encryption.test.ts`.

### Attacks that were refused (no change needed)

- **Encryption:** wrong key, guessed passphrase, no key, a key for a plain file (`WRONG_KEY`, `KEY_REQUIRED`,
  `NOT_ENCRYPTED`, file unchanged). A flipped byte in every page of a file gave `TAMPERED` or a format error and
  never wrong rows. Two pages swapped, a page copied from another file with the same key, and a truncated file
  were all refused. No plaintext showed in the file or in the log, also while a transaction was open.
- **SQL injection through the new syntax:** hostile parameter values in `JOIN … ON`, CTEs, `IN (SELECT …)`,
  `EXISTS`, `ON CONFLICT … DO UPDATE SET ?`, `RETURNING` and views stayed data. `''` and `;` inside strings
  and comments never started a statement. Text after a statement is an error.
- **Limits:** infinite `WITH RECURSIVE` stops at `limits.recursion` or `limits.recursiveRows`. A three-way
  cross join stops at `limits.joinRows`. More than 1 000 `UNION`s is refused. Nesting deeper than 120 levels
  (parentheses, subqueries, 10 000 `NOT`s) is refused. `LIKE` with 18 wildcards stays linear.
- **Row-level security:** another tenant's rows never came back through joins, `LEFT JOIN`, CTEs,
  recursive CTEs, `IN` and scalar subqueries, `UNION`, derived tables or views. Its rows could not be updated
  or deleted, also with `RETURNING`.
- **Simple API:** unknown fields and operators (`$where`), SQL in field names, `sort`, `select` and `with`,
  `__proto__` / `constructor` / `prototype` keys in filters and data, filters on password fields, range
  filters on encrypted fields and a 5 000-deep `or` were all refused. No password hash or encrypted value
  came back.
- **Graph:** cycles in pushed JSON, 100 000-deep objects and lists, prototype keys and labels, a 2 000 000-item
  list, 150 000 children and 1 000-deep filters were refused. On a dense cycle bomb (40 records, every pair
  linked), neighbours at depth 32 returned each record once, and depths above 32 or 64 were refused.
- **Key-value:** oversized keys and values, NUL in a namespace, cyclic and 100 000-deep values, bad TTLs and
  non-numeric `incr` were refused. `__proto__` is an ordinary key, and prototype-shaped values stay values.
  Namespaces are sealed off from the root store and from each other.
- **AI tools and `db.ask`:** `sql_query` refused writes, including writes through CTEs (`WITH … DELETE`,
  `WITH x AS (DELETE … RETURNING *)`), statement tails, `EXPLAIN DELETE`, `CREATE VIEW`, internal tables and
  password or encrypted columns. Prototype keys in tool arguments, unknown tools, writes in read-only mode,
  oversized or deep arguments, and writing a password through a tool were refused. Tool calls that `db.ask`
  received from a hostile model were reported back to the model and never run.
- **MCP:** no token, a wrong token, a token one character short or long, a token without `Bearer`, a foreign
  Origin, `Origin: null`, `localhost.evil.example`, a wrong content type, broken JSON and a 2 MB body were all
  refused. No write tool is offered without `--write`. Malformed JSON-RPC messages get an error, never a throw.
- **Studio's new endpoints:** foreign `Host` (DNS rebinding), cross-origin and cross-site writes, `GET` on
  state-changing endpoints, EXPLAIN of anything but one `SELECT`, oversized or broken bodies, and
  injection in view and label names were refused. No CORS headers are sent. A locked Studio takes the key
  only from this machine and from its own page.
- **Release signatures:** a changed byte, an added file, a file hash forged into `SIGNATURE.json`, and a package
  signed with a key that is not a release key all fail `verify`.

### Known limits (open, documented)

- **Long statements block the process.** The limits bound the work a statement does, not its time. On this
  server, a cross join just under the default `joinRows` (9 million combinations) took about 7 s, and a
  recursive CTE that reached the default `recursiveRows` (1 million rows) took about 22 s. The engine runs on
  the main thread, so other work waits. `sql_query` from MCP or `db.ask` uses the database's limits. When the
  SQL comes from someone you do not trust, open the database with lower `limits`.
- `db.query` does not cap statement length (a 20 MB string literal took 7 s). The AI tools cap SQL at
  100 000 characters, and the Studio caps request bodies at 16 MB.
- The MCP HTTP transport checks the token and the Origin but not the Host header. DNS rebinding cannot help a
  page that does not know the token.
- A stored password hash may ask for up to about 4 s of scrypt work per check (its settings are bounded).
- A cross-origin `GET` to the Studio is answered, but without CORS headers, so the browser does not give the
  answer to the other site. Every request that changes something needs the same origin.

---

## Rounds 1 and 2: versions 0.2.5 to 0.2.7 (October 26, 2026)

**Project**: [@bigsur/antopus](https://www.npmjs.com/package/@bigsur/antopus) (fixes in v0.2.5–v0.2.7)
**Date**: October 26, 2026
**Audit Scope**: Embedded Database Core (SQL Parser & Executor, B+ Tree, Buffer Pool, WAL Engine, RLS, Blob Storage, Document Store, Full-text Search, Studio HTTP Server)
**Environment**: Node.js v24 / Linux x64 / TypeScript 5.7
**Method**: Adversarial / black-box + source review across 9 threat categories, run against the live build.

---

### 1. Executive Summary

An initial hardening pass reported "0 vulnerabilities." A follow-up **ruthless penetration test** — running each attack against the real engine rather than reasoning about the code — found that claim to be **premature**: **seven genuine issues** were present through v0.2.4, two of them capable of taking the whole engine down from a single query. **All seven are now fixed and verified** (v0.2.5–v0.2.7), and the full 41-vector adversarial suite plus the 157-test unit suite pass.

This report documents the real findings honestly. Two statements in the earlier report were factually wrong and are corrected here:

- The earlier report said the `LIKE` operator *"neutralizes algorithmic complexity attacks."* It did not — `LIKE` was exponentially vulnerable to ReDoS.
- The earlier report said `json_extract` on `$.__proto__` *"safely resolve[s] to null."* It did not — it returned the object's prototype.

#### Overall result (current build)

| Severity | Found (≤ v0.2.4) | Open now |
| :--- | :---: | :---: |
| **CRITICAL** | 0 | 0 |
| **HIGH** | 4 | **0 (all fixed)** |
| **MEDIUM / LOW** | 3 | **0 (all fixed)** |
| **TOTAL** | **7** | **0** |

---

### 2. Findings & Remediations

| # | Finding | Severity | Fixed in | Status |
| :-- | :-- | :-- | :-- | :-- |
| 1 | `LIKE` operator ReDoS (catastrophic backtracking → full DoS) | **HIGH** | 0.2.7 | ✅ Fixed |
| 2 | Full-text search wildcard ReDoS (`wildcard` query + `field.*` patterns) | **HIGH** | 0.2.7 | ✅ Fixed |
| 3 | Studio: SQL identifier injection on `/api/insert`, `/api/delete`, `/api/drop-table` | **HIGH** | 0.2.5 | ✅ Fixed |
| 4 | Studio: unauthenticated admin API + wildcard CORS (`Access-Control-Allow-Origin: *`) | **HIGH** | 0.2.6 | ✅ Fixed |
| 5 | `json_extract` prototype traversal (`$.__proto__` returned the prototype) | **MEDIUM** | 0.2.7 | ✅ Fixed |
| 6 | Blob storage: weak hashing — MD5 used for ETag/integrity | **LOW** | 0.2.5 | ✅ Fixed |
| 7 | Studio: unbounded request body (memory DoS) | **LOW** | 0.2.6 | ✅ Fixed |

#### 2.1 `LIKE` ReDoS — HIGH (fixed 0.2.7)
`LIKE` compiled the pattern into a RegExp, turning each `%` into `.*`. Adjacent `.*` caused catastrophic
backtracking: on a 41-character non-matching value, **8 `%` wildcards took ~4 seconds**, and ~15 would hang
the single-threaded engine indefinitely — a complete denial of service from one ordinary `WHERE col LIKE ?`.
**Fix:** replaced the regex with a linear greedy wildcard matcher (same `%`/`_` semantics, no regex). The
pathological pattern now completes in ~1 ms.

#### 2.2 Search wildcard ReDoS — HIGH (fixed 0.2.7)
The search `wildcard` query and the `field.*` field-pattern expansion performed the same `*`→`.*` regex
conversion on user-supplied input, with the same exponential blow-up. **Fix:** both now use the linear
wildcard matcher.

#### 2.3 Studio identifier injection — HIGH (fixed 0.2.5)
`/api/insert`, `/api/delete` and `/api/drop-table` interpolated the table and column names straight from the
request body into SQL. **Fix:** each resolves the table through the catalog (rejecting internal/unknown
tables) and uses the canonical schema name and validated column names — the same hardening `/api/update`
already had. Identifiers from the request can no longer alter the statement.

#### 2.4 Studio unauthenticated API + wildcard CORS — HIGH (fixed 0.2.6)
The Studio HTTP server has no authentication and sent `Access-Control-Allow-Origin: *` on every response, so
any website the user visited could drive its admin API from the browser — run arbitrary SQL, drop tables,
read/exfiltrate data, read/write blobs — against a Studio running on localhost. **Fix:** CORS is **off by
default** (the UI is same-origin and needs none; cross-origin is blocked), opt-in per-origin via
`StudioOptions.cors`; the server also warns when bound to a non-loopback host. Studio remains strictly
opt-in (`{ studio: true }` or the `antopus studio` CLI) and prints that it is unauthenticated when started.

#### 2.5 `json_extract` prototype traversal — MEDIUM (fixed 0.2.7)
`json_extract(data, '$.__proto__')` walked the JavaScript prototype chain and returned the prototype object
instead of `null`. **Fix:** path traversal follows own data keys only; `__proto__`, `constructor`,
`prototype` and any non-existent key resolve to `null`, matching JSON-path semantics. (No global prototype
pollution occurred either before or after.)

#### 2.6 Weak hashing (MD5) — LOW (fixed 0.2.5)
Blob content ETags and the integrity check used MD5. **Fix:** switched to **SHA-256** — the ETag is now
64-hex, the upload option is `sha256`, and the integrity header is `X-Content-SHA256`.

#### 2.7 Unbounded request body — LOW (fixed 0.2.6)
The Studio `readBody` buffered the whole request into memory with no limit. **Fix:** a 16 MB cap.

---

### 3. Areas tested and found robust

These vectors were attacked and **held**:

- **SQL injection (parameterized):** tautologies (`' OR '1'='1`), comment truncation (`admin' --`) and
  stacked queries (`'; DROP TABLE users; --`) are treated strictly as data; the target table stays intact.
- **Row-Level Security:** tenant isolation on `SELECT`, `UPDATE` and `DELETE`; a scoped tenant cannot read,
  update or delete another tenant's rows even with an explicit `WHERE`. Context tampering (prototype-poisoned
  context, `null` context) grants nothing — strict policies fail closed. No global prototype pollution.
- **Document store:** inserting `{"__proto__": …}` / `{"constructor": {"prototype": …}}` does not pollute
  `Object.prototype`.
- **Blob storage:** bucket names with `../`, `..\`, absolute paths, NUL bytes, or length > 63 are rejected;
  blob keys with NUL bytes are rejected; SHA-256 mismatches raise `CHECKSUM_MISMATCH`; malformed digests are
  rejected.
- **Studio:** internal tables (`_storage_*`, `_search_*`) are hidden from `/api/tables` and rejected on
  `/api/rows`; cross-origin requests receive no CORS headers (default); oversized bodies are rejected.
- **Resource safety:** a 5,000-level-deep document is rejected with a controlled error, and the engine stays
  responsive afterward.

---

### 4. Test Execution

- **41 adversarial vectors** across the 9 categories above, run against the live build — all pass.
- **157 unit/integration tests** (`npm test`, excluding the long-running scale benchmark) — all pass.
- The pen-test harnesses live in `test/` (gitignored); run with `npm run test:security` (plus the project's
  own security suite).

---

### 5. Conclusion

As of **v0.2.7**, the seven issues above are remediated and verified. The honest lesson of this engagement:
the first audit *reasoned* about the code and declared it clean; *testing it ruthlessly* — running the
attacks against the real engine — found two full-DoS ReDoS flaws and a prototype-traversal bug the reasoning
had missed. Security claims should be **measured, not asserted**, and this report reflects measured results.

No known vulnerabilities are open in the current build. Security testing is ongoing.
