// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for upgrade.test.ts
import * as fs from 'node:fs';
import { Antopus } from './index.js';
import { FileVFS } from './storage/vfs.js';
import { FileWal } from './wal/wal.js';
import { upgradeIfNeeded } from './storage/upgrade.js';

const [file, mode, arg] = process.argv.slice(2);

if (mode === 'die-at') {
  // Run the upgrade exactly as opening the database does, and die (no cleanup of any kind, like
  // a power cut or kill -9) right after the named step
  const log = new FileWal(file);
  const vfs = new FileVFS(file);
  await upgradeIfNeeded(file, log, vfs, step => {
    if (step === arg) process.kill(process.pid, 'SIGKILL');
  });
  // Not reached when the step exists
  process.exit(3);
} else if (mode === 'pause-at') {
  // Stop for a while in the middle of the upgrade, holding the write lock, so the test can open
  // the same file from another process at exactly that moment
  const log = new FileWal(file);
  const vfs = new FileVFS(file);
  await upgradeIfNeeded(file, log, vfs, step => {
    if (step !== arg) return;
    fs.writeFileSync(file + '.paused', '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
  });
  await vfs.close();
  log.close();
} else if (mode === 'open-insert') {
  // Open the (v1) file like any app would, read what is there, add rows
  const db = new Antopus({ path: file, busyTimeout: 30000 });
  const before = (await db.query('SELECT COUNT(*) AS n FROM items;')).rows[0].n;
  if (before < 35) throw new Error(`rows lost: saw ${before}`);
  for (let i = 0; i < 25; i++) await db.run('INSERT INTO items (label, qty) VALUES (?, ?);', [`${arg}-${i}`, i]);
  await db.close();
}
