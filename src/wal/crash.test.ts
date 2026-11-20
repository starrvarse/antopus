// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// What survives when the machine or the process stops in the middle: the log cut at any byte,
// and commits that share one sync to disk in 'full' mode (group commit).
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus } from '../index.js';

const child = fileURLToPath(new URL('./crash.child.ts', import.meta.url));

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-crash-'));
  file = path.join(dir, 'app.arifdb');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A copy of the database as a crash would leave it: the database file, and the log up to `logBytes` */
function crashCopy(name: string, logBytes: number, damage?: (log: Buffer) => Buffer): string {
  const target = path.join(dir, name);
  fs.copyFileSync(file, target);
  let log: Buffer = fs.readFileSync(file + '.wal').subarray(0, logBytes);
  if (damage) log = damage(Buffer.from(log));
  fs.writeFileSync(target + '.wal', log);
  return target;
}

const ACCOUNTS = 8;
const TOTAL = ACCOUNTS * 1000;

interface Snapshot {
  /** Size of the log once this state was committed */
  logSize: number;
  accounts: any[];
  ledger: number;
}

/** A bank: every transaction moves money between accounts and adds a ledger line, so every committed state adds up */
async function bank(options: Record<string, unknown>): Promise<{ db: Antopus; snapshots: Snapshot[] }> {
  const db = new Antopus({ path: file, ...options });
  const logSize = () => fs.statSync(file + '.wal').size;
  const snapshot = async (): Promise<Snapshot> => ({
    logSize: logSize(),
    accounts: (await db.query('SELECT id, owner, balance FROM accounts ORDER BY id')).rows,
    ledger: (await db.query('SELECT COUNT(*) AS n FROM ledger')).rows[0].n,
  });
  await db.initPromise;
  const snapshots: Snapshot[] = [{ logSize: logSize(), accounts: [], ledger: -1 }];
  await db.transaction(async () => {
    await db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, owner TEXT, balance INTEGER); CREATE INDEX accounts_owner ON accounts (owner)');
    await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER, to_id INTEGER, amount INTEGER, memo TEXT)');
    for (let i = 1; i <= ACCOUNTS; i++) await db.run('INSERT INTO accounts VALUES (?, ?, 1000)', [i, `owner ${i % 3}`]);
  });
  snapshots.push(await snapshot());
  const random = rng(7);
  for (let step = 0; step < 25; step++) {
    await db.transaction(async () => {
      const moves = 1 + Math.floor(random() * 3);
      for (let m = 0; m < moves; m++) {
        const from = 1 + Math.floor(random() * ACCOUNTS);
        const to = 1 + ((from + Math.floor(random() * (ACCOUNTS - 1))) % ACCOUNTS);
        const amount = 1 + Math.floor(random() * 50);
        await db.run('UPDATE accounts SET balance = balance - ? WHERE id = ?', [amount, from]);
        await db.run('UPDATE accounts SET balance = balance + ?, owner = ? WHERE id = ?', [amount, `owner ${Math.floor(random() * 3)}`, to]);
        // Now and then a line long enough to need pages of its own
        await db.run('INSERT INTO ledger (from_id, to_id, amount, memo) VALUES (?, ?, ?, ?)', [from, to, amount, step % 6 === 0 ? 'm'.repeat(3000) : `step ${step}`]);
      }
    });
    snapshots.push(await snapshot());
  }
  return { db, snapshots };
}

/** Open a crash copy and check that it is exactly the last state whose commit fits in what is left of the log */
async function checkRecovery(copy: string, logBytes: number, snapshots: Snapshot[], options: Record<string, unknown>, label: string): Promise<void> {
  let expected = snapshots[0];
  for (const s of snapshots) if (s.logSize <= logBytes) expected = s;
  const db = new Antopus({ path: copy, ...options });
  try {
    if (expected.ledger < 0) {
      // Cut before the first commit ended: an empty database, not half a schema
      assert.deepStrictEqual(await db.getTables(), [], label);
      return;
    }
    assert.deepStrictEqual((await db.query('SELECT id, owner, balance FROM accounts ORDER BY id')).rows, expected.accounts, label);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM ledger')).rows[0].n, expected.ledger, label);
    assert.strictEqual((await db.query('SELECT SUM(balance) AS total FROM accounts')).rows[0].total, TOTAL, label);
    // The index agrees with the rows
    for (let o = 0; o < 3; o++) {
      const viaIndex = (await db.query('SELECT id FROM accounts WHERE owner = ?', [`owner ${o}`])).rows.map(r => r.id).sort((a, b) => a - b);
      assert.deepStrictEqual(viaIndex, expected.accounts.filter(a => a.owner === `owner ${o}`).map(a => a.id), label);
    }
    // And it is a working database: it takes a write and keeps it through a reopen
    await db.run("INSERT INTO ledger (from_id, to_id, amount, memo) VALUES (0, 0, 0, 'after the crash')");
  } finally {
    await db.close();
  }
  if (expected.ledger >= 0) {
    const again = new Antopus({ path: copy, ...options });
    assert.strictEqual((await again.query('SELECT COUNT(*) AS n FROM ledger')).rows[0].n, expected.ledger + 1, label);
    await again.close();
  }
}

describe('The log cut at random offsets', () => {
  for (const [name, options] of [
    ['plain', {}],
    // (A 32-byte key, not a passphrase: opening the many copies then needs no key stretching)
    ['encrypted', { encryptionKey: '5a'.repeat(32) }],
  ] as [string, Record<string, unknown>][]) {
    test(`${name}: the database opens with exactly the transactions whose commit is in what is left`, async () => {
      const { db, snapshots } = await bank(options);
      const full = fs.statSync(file + '.wal').size;
      // The log only grew (no checkpoint in between), so a prefix of it is what a crash at that moment leaves
      for (let i = 1; i < snapshots.length; i++) assert.ok(snapshots[i].logSize > snapshots[i - 1].logSize);
      assert.strictEqual(snapshots[snapshots.length - 1].logSize, full);

      const random = rng(name.length);
      const cuts = new Set<number>([snapshots[0].logSize, full, full - 1, snapshots[1].logSize, snapshots[1].logSize - 1, snapshots[5].logSize + 1]);
      // Right at, just before and just after commit boundaries, and anywhere in between
      for (const s of snapshots.slice(2, 9)) for (const d of [-17, -1, 0, 1, 4096]) cuts.add(Math.min(full, s.logSize + d));
      while (cuts.size < 70) cuts.add(snapshots[0].logSize + Math.floor(random() * (full - snapshots[0].logSize)));
      let n = 0;
      for (const cut of cuts) {
        await checkRecovery(crashCopy(`cut-${n++}.arifdb`, cut), cut, snapshots, options, `${name}: log cut at byte ${cut} of ${full}`);
      }

      // A torn write: the last bytes that made it to disk are not what was written
      for (let i = 0; i < 12; i++) {
        const cut = snapshots[3].logSize + Math.floor(random() * (full - snapshots[3].logSize));
        let boundary = 0;
        for (const s of snapshots) if (s.logSize <= cut) boundary = s.logSize;
        if (cut - boundary < 2) continue;
        const copy = crashCopy(`torn-${i}.arifdb`, cut, log => {
          // Scramble part of the record that was being written when the power went
          const from = boundary + Math.floor(random() * (cut - boundary - 1));
          for (let at = from; at < cut; at++) log[at] = Math.floor(random() * 256);
          return log;
        });
        await checkRecovery(copy, boundary, snapshots, options, `${name}: torn write after byte ${boundary}`);
      }
      // Garbage after a complete log is ignored too
      const junk = crashCopy('junk.arifdb', full, log => Buffer.concat([log, Buffer.from(Array.from({ length: 5000 }, () => Math.floor(random() * 256)))]));
      await checkRecovery(junk, full, snapshots, options, `${name}: garbage after the last commit`);
      await db.close();
    });
  }
});

describe("Group commit in synchronous: 'full'", () => {
  /**
   * Stand in for the disk: what a power loss would leave of the log is its content up to the
   * size it had when the last finished sync STARTED. Syncs are slowed down, so writers pile up
   * behind one.
   */
  function watchSyncs(walPath: string, failAt?: number) {
    const real = { fsync: fs.fsync, fsyncSync: fs.fsyncSync };
    const isLog = (fd: number) => {
      try {
        const a = fs.fstatSync(fd);
        const b = fs.statSync(walPath);
        return a.ino === b.ino && a.dev === b.dev;
      } catch {
        return false;
      }
    };
    const state = { durable: 0, syncs: 0, restore: () => {} };
    (fs as any).fsync = (fd: number, cb: (err: NodeJS.ErrnoException | null) => void) => {
      if (!isLog(fd)) return real.fsync(fd, cb);
      const sizeAtStart = fs.fstatSync(fd).size;
      const nth = ++state.syncs;
      setTimeout(() => {
        if (nth === failAt) return cb(Object.assign(new Error('EIO: the disk said no'), { code: 'EIO' }));
        real.fsync(fd, err => {
          if (!err) state.durable = Math.max(state.durable, sizeAtStart);
          cb(err);
        });
      }, 8);
    };
    (fs as any).fsyncSync = (fd: number) => {
      const log = isLog(fd);
      const size = log ? fs.fstatSync(fd).size : 0;
      real.fsyncSync(fd);
      if (log) {
        state.syncs++;
        state.durable = Math.max(state.durable, size);
      }
    };
    syncBuiltinESMExports();
    state.restore = () => {
      fs.fsync = real.fsync;
      fs.fsyncSync = real.fsyncSync;
      syncBuiltinESMExports();
    };
    return state;
  }

  test('a commit returns only after a sync that covers it, and writers share syncs', async () => {
    const db = new Antopus({ path: file, synchronous: 'full' });
    await db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY, body TEXT)');
    const disk = watchSyncs(file + '.wal');
    const returned: { n: number; durable: number }[] = [];
    try {
      const before = disk.syncs;
      // 40 writers at once, then explicit transactions and BEGIN ... COMMIT, each noting what was safely on disk when it returned
      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          db.run('INSERT INTO t (n, body) VALUES (?, ?)', [i, `row ${i}`]).then(() => {
            returned.push({ n: i, durable: disk.durable });
          })
        )
      );
      const shared = disk.syncs - before;
      assert.ok(shared >= 1 && shared <= 10, `40 commits took ${shared} syncs`);
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          db
            .transaction(async () => {
              await db.run('INSERT INTO t (n, body) VALUES (?, ?)', [100 + i, 'in a transaction']);
              await db.run('UPDATE t SET body = ? WHERE n = ?', [`row ${i} again`, i]);
            })
            .then(() => {
              returned.push({ n: 100 + i, durable: disk.durable });
            })
        )
      );
      await db.exec('BEGIN');
      await db.run('INSERT INTO t (n, body) VALUES (200, ?)', ['explicit']);
      await db.exec('COMMIT');
      returned.push({ n: 200, durable: disk.durable });
      // One writer alone is not held up waiting for others: one sync per commit
      const alone = disk.syncs;
      await db.run('INSERT INTO t (n, body) VALUES (300, ?)', ['alone']);
      returned.push({ n: 300, durable: disk.durable });
      assert.strictEqual(disk.syncs - alone, 1);
    } finally {
      disk.restore();
    }
    assert.strictEqual(returned.length, 52);

    // Power loss right after each commit returned: only the synced part of the log is left.
    // The row of that commit must be in it.
    let checked = 0;
    for (const r of returned) {
      // (Several commits returned at the same synced size: check each size once, for all of them)
      if (returned.find(o => o.durable === r.durable) !== r) continue;
      const copy = new Antopus(crashCopy(`power-${r.n}.arifdb`, r.durable));
      const present = new Set((await copy.query('SELECT n FROM t')).rows.map(row => row.n));
      for (const other of returned.filter(o => o.durable === r.durable)) {
        assert.ok(present.has(other.n), `commit of row ${other.n} returned with only ${r.durable} bytes of the log synced, and the row is not in them`);
        checked++;
      }
      await copy.close();
    }
    assert.strictEqual(checked, 52);
    assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM t')).rows[0].n, 52);
    await db.close();
  });

  test("the same check on synchronous: 'normal' does find commits that are not on disk (so the check is real)", async () => {
    const db = new Antopus({ path: file, synchronous: 'normal' });
    await db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY, body TEXT)');
    const disk = watchSyncs(file + '.wal');
    try {
      await db.run('INSERT INTO t (n, body) VALUES (1, ?)', ['normal mode does not sync per commit']);
      const copy = new Antopus(crashCopy('normal.arifdb', disk.durable));
      // 'normal' promises to survive the app crashing, not a power loss: the commit is not in the synced part
      assert.deepStrictEqual(await copy.getTables(), []);
      await copy.close();
    } finally {
      disk.restore();
    }
    await db.close();
  });

  test('a sync that fails is reported by every commit that was waiting for it, and later commits work', async () => {
    const db = new Antopus({ path: file, synchronous: 'full' });
    await db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
    const disk = watchSyncs(file + '.wal', 1);
    try {
      const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => db.run('INSERT INTO t (n) VALUES (?)', [i])));
      const failed = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
      // The first sync covered the first writer (the others queued behind it for the second sync)
      assert.strictEqual(failed.length, 1);
      assert.match(failed[0].reason.message, /was written to the log of ".*app\.arifdb" but could not be synced to disk, so it may not survive a power loss: EIO/);
      await db.run('INSERT INTO t (n) VALUES (99)');
      assert.strictEqual((await db.query('SELECT COUNT(*) AS n FROM t')).rows[0].n, 7);
    } finally {
      disk.restore();
    }
    await db.close();
    const reopened = new Antopus(file);
    assert.strictEqual((await reopened.query('SELECT COUNT(*) AS n FROM t')).rows[0].n, 7);
    await reopened.close();
  });

  test('closing while commits wait for their sync does not lose or hang them', async () => {
    const db = new Antopus({ path: file, synchronous: 'full' });
    await db.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
    const disk = watchSyncs(file + '.wal');
    try {
      const writes = Array.from({ length: 8 }, (_, i) => db.run('INSERT INTO t (n) VALUES (?)', [i]));
      const closing = db.close();
      const results = await Promise.allSettled(writes);
      await closing;
      const done = results.filter(r => r.status === 'fulfilled').length;
      const reopened = new Antopus(file);
      // Whatever was reported as committed is there (close synced the log before letting go of it)
      assert.ok((await reopened.query('SELECT COUNT(*) AS n FROM t')).rows[0].n >= done);
      assert.ok(done >= 1);
      await reopened.close();
    } finally {
      disk.restore();
    }
  });

  test('a process killed while several writers commit: every acknowledged transaction is there, whole', async () => {
    for (const delay of [150, 320]) {
      const target = path.join(dir, `killed-${delay}.arifdb`);
      const acked: number[] = [];
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(process.execPath, ['--import', 'tsx', child, target, '6'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        let timer: NodeJS.Timeout | null = null;
        proc.stderr.on('data', d => (err += d));
        proc.stdout.on('data', d => {
          out += d;
          const lines = out.split('\n');
          out = lines.pop()!;
          for (const line of lines) {
            if (line === 'ready' && !timer) timer = setTimeout(() => proc.kill('SIGKILL'), delay);
            else if (line.startsWith('ack ')) acked.push(Number(line.slice(4)));
          }
        });
        proc.on('error', reject);
        proc.on('exit', (code, signal) => (signal === 'SIGKILL' ? resolve() : reject(new Error(`child ended by itself (${code}): ${err}`))));
      });
      assert.ok(acked.length > 0, 'the child committed something before it was killed');
      const db = new Antopus(target);
      const present = new Set((await db.query('SELECT n FROM log')).rows.map(r => r.n));
      for (const n of acked) assert.ok(present.has(n) && present.has(-n), `acknowledged transaction ${n} is missing after the kill`);
      // Never half a transaction: each row has its twin
      for (const n of present) assert.ok(present.has(-n), `row ${n} is there without its twin`);
      await db.run("INSERT INTO log (n, writer, body) VALUES (0, 0, 'after')");
      await db.close();
    }
  });
});
