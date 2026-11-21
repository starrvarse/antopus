// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Child process for the step-7 tests (live queries, key-value, TTL, backup, close on exit).
// Usage: node --import tsx everyday.child.ts <file> <mode> [arg]
// The encryption key, if any, comes from ANTOPUS_TEST_KEY.
import { Antopus, antopus } from './index.js';

const [file, mode, arg = ''] = process.argv.slice(2);
const key = process.env.ANTOPUS_TEST_KEY;
const options = { path: file, ...(key ? { encryptionKey: key } : {}) };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main(): Promise<void> {
  switch (mode) {
    // Insert `arg` rows into t (id, name, n), one transaction each
    case 'write': {
      const db = new Antopus(options);
      await db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
      for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO t (name, n) VALUES (?, ?)', [`child ${i}`, i]);
      await db.run("UPDATE t SET n = -1 WHERE name = 'child 0'");
      await db.run("DELETE FROM t WHERE name = 'child 1'");
      await db.close();
      return;
    }
    // Write for `arg` ms without pause (a busy writer next to a backup)
    case 'write-loop': {
      const db = new Antopus(options);
      await db.exec('CREATE TABLE IF NOT EXISTS loop (id INTEGER PRIMARY KEY AUTOINCREMENT, pad TEXT)');
      const end = Date.now() + Number(arg);
      let n = 0;
      while (Date.now() < end) {
        await db.run('INSERT INTO loop (pad) VALUES (?)', ['x'.repeat(500)]);
        if (++n % 50 === 0) await db.checkpoint();
      }
      await db.close();
      console.log(`wrote ${n}`);
      return;
    }
    // kv.incr('counter') `arg` times
    case 'incr': {
      const db = new Antopus(options);
      for (let i = 0; i < Number(arg); i++) await db.kv.incr('counter');
      await db.close();
      return;
    }
    // Watch table t; print every event as a JSON line; stop after `arg` events
    case 'watch': {
      const db = new Antopus(options);
      const want = Number(arg);
      let seen = 0;
      // Watch timers never keep a process alive (by design): this process waits on purpose
      const keepAlive = setInterval(() => {}, 1000);
      await new Promise<void>(resolve => {
        const off = db.watch('t', e => {
          console.log(JSON.stringify({ type: e.type, name: e.row.name, n: e.row.n, old: e.old?.n ?? null }));
          if (++seen >= want) {
            off();
            resolve();
          }
        }, { pollMs: 20 });
        // Registered once the poll timer is running and the registration committed
        void db.refresh().then(async () => {
          await sleep(100);
          console.log('ready');
        });
      });
      clearInterval(keepAlive);
      await db.close();
      return;
    }
    // Open, write, and end without close(): the beforeExit hook closes the database
    case 'no-close': {
      const db = antopus(file, { Item: { name: 'string' } }, key ? { encryptionKey: key } : {});
      for (let i = 0; i < Number(arg); i++) await db.item.add({ name: `item ${i}` });
      // A watcher and the sweep timer must not keep the process alive either
      db.$db.watch('Item', () => {});
      console.log('written');
      return;
    }
    // Close twice, and close a closed database again, at exit
    case 'close-twice': {
      const db = new Antopus(options);
      await db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
      await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['once', 1]);
      await Promise.all([db.close(), db.close()]);
      await db.close();
      console.log('closed');
      return;
    }
    // Delete expired rows of model Session as fast as possible, in parallel with the parent
    case 'sweep': {
      const db = antopus(file, { Session: { token: 'string', expiresAt: 'date?', $ttl: 'expiresAt' } }, { sweepInterval: 0, ...(key ? { encryptionKey: key } : {}) });
      await db.ready;
      let n = 0;
      for (let i = 0; i < 5; i++) n += await db.$db.sweepExpired();
      await db.close();
      console.log(`swept ${n}`);
      return;
    }
    // Write `arg` rows into t, say "open", and keep the database open until killed
    case 'hold': {
      const db = new Antopus(options);
      await db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
      for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO t (name, n) VALUES (?, ?)', [`held ${i}`, i]);
      setInterval(() => {}, 1000);
      console.log('open');
      return;
    }
    default:
      throw new Error(`unknown mode ${mode}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
