// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for encryption.test.ts: opens the database (with the key in ANTOPUS_TEST_KEY,
// if set) and runs one scenario
import { Antopus, EncryptionError } from './index.js';

const [file, mode, arg] = process.argv.slice(2);
const key = process.env.ANTOPUS_TEST_KEY;
// (a small page cache where a test wants a transaction to spill into the log)
const db = new Antopus({ path: file, busyTimeout: 30000, ...(mode === 'die-mid-transaction' ? { bufferPoolSize: 64 } : {}), ...(key ? { encryptionKey: key } : {}), ...(process.env.ANTOPUS_TEST_AUTO ? { encryption: true } : {}) });

try {
  if (mode === 'insert') {
    // Interleave with the parent: many small transactions
    for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO shared (who, n, note) VALUES (?, ?, ?);', ['child', i, `MARKER-child-${i}`]);
    await db.close();
  } else if (mode === 'count') {
    const n = (await db.query('SELECT COUNT(*) AS n FROM shared;')).rows[0].n;
    process.stdout.write(`rows=${n}\n`);
    await db.close();
  } else if (mode === 'commit-then-die') {
    // Committed work that only exists in the log, then death without any cleanup
    await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT);');
    for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [i, `MARKER-ledger-${i}`]);
    process.kill(process.pid, 'SIGKILL');
  } else if (mode === 'die-mid-transaction') {
    // One committed row, then a transaction bigger than the page cache (so its pages are parked
    // in the log) that never commits
    await db.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, memo TEXT);');
    await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [1, 'MARKER-committed']);
    await db.transaction(async () => {
      for (let i = 2; i < 2500; i++) await db.run('INSERT INTO ledger (id, memo) VALUES (?, ?);', [i, `MARKER-uncommitted-${'y'.repeat(400)}`]);
      process.kill(process.pid, 'SIGKILL');
    });
  } else if (mode === 'create') {
    // Two processes creating the same new encrypted database at the same moment
    await db.exec('CREATE TABLE IF NOT EXISTS shared (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT, n INTEGER, note TEXT);');
    for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO shared (who, n, note) VALUES (?, ?, ?);', [`p${process.pid}`, i, 'x']);
    await db.close();
  }
} catch (err) {
  // The parent reads the error code from stderr
  process.stderr.write(err instanceof EncryptionError ? `EncryptionError:${err.code}:${err.message}\n` : `Error:${(err as Error)?.stack}\n`);
  await db.close().catch(() => {});
  process.exit(7);
}
