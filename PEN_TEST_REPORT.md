# Antopus Database Penetration Testing & Security Audit Report

**Project**: [@bigsur/antopus](https://www.npmjs.com/package/@bigsur/antopus) (fixes in v0.2.5–v0.2.7)
**Date**: October 26, 2026
**Audit Scope**: Embedded Database Core (SQL Parser & Executor, B+ Tree, Buffer Pool, WAL Engine, RLS, Blob Storage, Document Store, Full-text Search, Studio HTTP Server)
**Environment**: Node.js v24 / Linux x64 / TypeScript 5.7
**Method**: Adversarial / black-box + source review across 9 threat categories, run against the live build.

---

## 1. Executive Summary

An initial hardening pass reported "0 vulnerabilities." A follow-up **ruthless penetration test** — running each attack against the real engine rather than reasoning about the code — found that claim to be **premature**: **seven genuine issues** were present through v0.2.4, two of them capable of taking the whole engine down from a single query. **All seven are now fixed and verified** (v0.2.5–v0.2.7), and the full 41-vector adversarial suite plus the 157-test unit suite pass.

This report documents the real findings honestly. Two statements in the earlier report were factually wrong and are corrected here:

- The earlier report said the `LIKE` operator *"neutralizes algorithmic complexity attacks."* It did not — `LIKE` was exponentially vulnerable to ReDoS.
- The earlier report said `json_extract` on `$.__proto__` *"safely resolve[s] to null."* It did not — it returned the object's prototype.

### Overall result (current build)

| Severity | Found (≤ v0.2.4) | Open now |
| :--- | :---: | :---: |
| **CRITICAL** | 0 | 0 |
| **HIGH** | 4 | **0 (all fixed)** |
| **MEDIUM / LOW** | 3 | **0 (all fixed)** |
| **TOTAL** | **7** | **0** |

---

## 2. Findings & Remediations

| # | Finding | Severity | Fixed in | Status |
| :-- | :-- | :-- | :-- | :-- |
| 1 | `LIKE` operator ReDoS (catastrophic backtracking → full DoS) | **HIGH** | 0.2.7 | ✅ Fixed |
| 2 | Full-text search wildcard ReDoS (`wildcard` query + `field.*` patterns) | **HIGH** | 0.2.7 | ✅ Fixed |
| 3 | Studio: SQL identifier injection on `/api/insert`, `/api/delete`, `/api/drop-table` | **HIGH** | 0.2.5 | ✅ Fixed |
| 4 | Studio: unauthenticated admin API + wildcard CORS (`Access-Control-Allow-Origin: *`) | **HIGH** | 0.2.6 | ✅ Fixed |
| 5 | `json_extract` prototype traversal (`$.__proto__` returned the prototype) | **MEDIUM** | 0.2.7 | ✅ Fixed |
| 6 | Blob storage: weak hashing — MD5 used for ETag/integrity | **LOW** | 0.2.5 | ✅ Fixed |
| 7 | Studio: unbounded request body (memory DoS) | **LOW** | 0.2.6 | ✅ Fixed |

### 2.1 `LIKE` ReDoS — HIGH (fixed 0.2.7)
`LIKE` compiled the pattern into a RegExp, turning each `%` into `.*`. Adjacent `.*` caused catastrophic
backtracking: on a 41-character non-matching value, **8 `%` wildcards took ~4 seconds**, and ~15 would hang
the single-threaded engine indefinitely — a complete denial of service from one ordinary `WHERE col LIKE ?`.
**Fix:** replaced the regex with a linear greedy wildcard matcher (same `%`/`_` semantics, no regex). The
pathological pattern now completes in ~1 ms.

### 2.2 Search wildcard ReDoS — HIGH (fixed 0.2.7)
The search `wildcard` query and the `field.*` field-pattern expansion performed the same `*`→`.*` regex
conversion on user-supplied input, with the same exponential blow-up. **Fix:** both now use the linear
wildcard matcher.

### 2.3 Studio identifier injection — HIGH (fixed 0.2.5)
`/api/insert`, `/api/delete` and `/api/drop-table` interpolated the table and column names straight from the
request body into SQL. **Fix:** each resolves the table through the catalog (rejecting internal/unknown
tables) and uses the canonical schema name and validated column names — the same hardening `/api/update`
already had. Identifiers from the request can no longer alter the statement.

### 2.4 Studio unauthenticated API + wildcard CORS — HIGH (fixed 0.2.6)
The Studio HTTP server has no authentication and sent `Access-Control-Allow-Origin: *` on every response, so
any website the user visited could drive its admin API from the browser — run arbitrary SQL, drop tables,
read/exfiltrate data, read/write blobs — against a Studio running on localhost. **Fix:** CORS is **off by
default** (the UI is same-origin and needs none; cross-origin is blocked), opt-in per-origin via
`StudioOptions.cors`; the server also warns when bound to a non-loopback host. Studio remains strictly
opt-in (`{ studio: true }` or the `antopus studio` CLI) and prints that it is unauthenticated when started.

### 2.5 `json_extract` prototype traversal — MEDIUM (fixed 0.2.7)
`json_extract(data, '$.__proto__')` walked the JavaScript prototype chain and returned the prototype object
instead of `null`. **Fix:** path traversal follows own data keys only; `__proto__`, `constructor`,
`prototype` and any non-existent key resolve to `null`, matching JSON-path semantics. (No global prototype
pollution occurred either before or after.)

### 2.6 Weak hashing (MD5) — LOW (fixed 0.2.5)
Blob content ETags and the integrity check used MD5. **Fix:** switched to **SHA-256** — the ETag is now
64-hex, the upload option is `sha256`, and the integrity header is `X-Content-SHA256`.

### 2.7 Unbounded request body — LOW (fixed 0.2.6)
The Studio `readBody` buffered the whole request into memory with no limit. **Fix:** a 16 MB cap.

---

## 3. Areas tested and found robust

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

## 4. Test Execution

- **41 adversarial vectors** across the 9 categories above, run against the live build — all pass.
- **157 unit/integration tests** (`npm test`, excluding the long-running scale benchmark) — all pass.
- The pen-test harnesses live in `test/` (gitignored); run with `npm run test:security` (plus the project's
  own security suite).

---

## 5. Conclusion

As of **v0.2.7**, the seven issues above are remediated and verified. The honest lesson of this engagement:
the first audit *reasoned* about the code and declared it clean; *testing it ruthlessly* — running the
attacks against the real engine — found two full-DoS ReDoS flaws and a prototype-traversal bug the reasoning
had missed. Security claims should be **measured, not asserted**, and this report reflects measured results.

No known vulnerabilities are open in the current build. Security testing is ongoing.
