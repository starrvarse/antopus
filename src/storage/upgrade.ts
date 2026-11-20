// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HEADER_SIZE } from './constants.js';
import { HeaderState, peekHeader, stampHeader } from './header.js';
import type { VFS } from './vfs.js';
import type { FileWal } from '../wal/wal.js';

/**
 * Upgrade of a 0.2.x database (file format v1, log format v1) to format v2, in place and
 * automatically on open.
 *
 * Everything happens under the cross-process write lock, in this order:
 *
 *   1. recover   The v1 log is read with the v1 rules; its committed transactions are copied into
 *                the database file, both are synced, and the log is emptied (a normal checkpoint).
 *   2. back up   The database file, now complete and still v1, is copied to "<file>.v1.bak":
 *                first to "<file>.v1.bak.tmp", synced, then renamed. An existing backup is never
 *                touched, so the backup is always the file as it was before the first upgrade.
 *   3. new log   The empty log gets the v2 magic.
 *   4. stamp     Version 2, the flags word and the identity stamp are written into the header.
 *
 * Each step only looks at what is on disk, never at how far an earlier attempt got. A process
 * that dies at any point leaves one of these states, and opening the file again continues from it:
 *
 *   died during 1   v1 file + v1 log still holding the commits  -> the checkpoint runs again
 *                   (the log is only emptied after the file is synced, and copying twice is harmless)
 *   died during 2   v1 file + empty v1 log, maybe a ".tmp"       -> the .tmp is thrown away and
 *                   the copy is made again; nothing has been changed in the file yet
 *   died after 2    v1 file + backup                             -> the backup is kept, steps 3-4 run
 *   died after 3    v1 file + empty v2 log + backup              -> same as a v1 file that was
 *                   closed properly: only step 4 is left
 *   died during 4   the header change is 48 bytes inside the first disk sector, so the file has
 *                   either the v1 header or the complete v2 one
 *
 * Two processes opening the same v1 file: both wait for the lock; the second one finds the work
 * done (v2 header, v2 log), switches its log reader to the v2 rules and does nothing else. No
 * process reads or writes data before its own upgrade check has passed.
 */

/** Points a test can stop at to simulate a process dying mid-upgrade */
export type UpgradeStep = 'locked' | 'recovered' | 'backup-copied' | 'backed-up' | 'log-converted' | 'stamped';

/** Name of the backup made of a v1 file before it is upgraded */
export function v1BackupPath(dbPath: string): string {
  return `${path.resolve(dbPath)}.v1.bak`;
}

/** What the header of a database file on disk says ('blank' for a missing or empty file) */
export function peekFile(dbPath: string): HeaderState | 'other' {
  let fd: number;
  try {
    fd = fs.openSync(dbPath, 'r');
  } catch {
    return 'blank';
  }
  try {
    const head = Buffer.alloc(HEADER_SIZE);
    const read = fs.readSync(fd, head, 0, HEADER_SIZE, 0);
    if (read === 0) return 'blank';
    if (read < HEADER_SIZE) return 'other';
    return peekHeader(head);
  } finally {
    fs.closeSync(fd);
  }
}

function syncFolderOf(file: string): void {
  // Makes a rename survive power loss. Not possible on every platform (Windows): best effort.
  try {
    const fd = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

/**
 * Bring a database file to format v2 if it (or its log) is still v1. Cheap for v2 files: one
 * small read, no lock. Returns true if this call did any upgrade work.
 * @param onStep for tests: called after each step
 */
export async function upgradeIfNeeded(dbPath: string, log: FileWal, vfs: VFS, onStep?: (step: UpgradeStep) => void): Promise<boolean> {
  const file = path.resolve(dbPath);
  if (!log.legacy && peekFile(file) !== 'v1') return false;

  await log.lock();
  try {
    onStep?.('locked');
    let worked = false;

    // 1. Recover the v1 log with the v1 rules (lock() has switched to v2 rules if another
    //    process finished the upgrade while we waited)
    if (log.legacy) {
      await log.checkpoint(vfs, () => null, true);
      worked = true;
      onStep?.('recovered');
    }

    const backup = v1BackupPath(file);
    const partial = `${backup}.tmp`;
    const stillV1 = peekFile(file) === 'v1';

    // 2. Keep a copy of the v1 file, once
    if (stillV1) {
      fs.rmSync(partial, { force: true });
      if (!fs.existsSync(backup)) {
        fs.copyFileSync(file, partial);
        const fd = fs.openSync(partial, 'r+');
        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        onStep?.('backup-copied');
        fs.renameSync(partial, backup);
        syncFolderOf(backup);
      }
      onStep?.('backed-up');
    }

    // 3. From here on the log is a v2 log
    if (log.legacy) {
      log.adoptCurrentFormat();
      onStep?.('log-converted');
    }

    // 4. Stamp the header. Only bytes 8..11 and 20..55 change, all inside the first sector.
    if (stillV1) {
      const fd = fs.openSync(file, 'r+');
      try {
        const head = Buffer.alloc(HEADER_SIZE);
        fs.readSync(fd, head, 0, HEADER_SIZE, 0);
        stampHeader(head);
        fs.writeSync(fd, head, 0, HEADER_SIZE, 0);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      worked = true;
      onStep?.('stamped');
    }
    return worked;
  } finally {
    log.unlock();
  }
}
