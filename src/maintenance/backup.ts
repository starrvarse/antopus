// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * File work for db.backup() and Antopus.restore(): copying a database file in chunks, telling
 * whether a database file is open somewhere, and putting a backup in place.
 *
 * Why a byte copy is a backup: between checkpoints, commits only append to the log; the
 * database file itself changes only while a checkpoint copies the log into it (and grows at its
 * end when pages are added, which never touches the bytes before). So right after a checkpoint
 * the file alone holds every committed transaction, and its first `size` bytes stay exactly so
 * until the next checkpoint begins. A checkpoint is announced in the log header (its
 * generation number changes), so a copy that saw no new generation is a consistent snapshot.
 *
 * An encrypted database copies as an encrypted database: same file id, same wrapped data key,
 * the same key opens it. A database encrypted with an automatic key (encryption: true) needs its
 * key file "<data folder>/keys/<id>.key" too; the backup never holds the key (that would defeat
 * the encryption), so back the key file up separately (db.backup() says where it is).
 */
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { EncryptionError } from '../crypto/errors.js';
import { KeySource, inspectFile, parsePreamble, unwrapDataKey } from '../crypto/preamble.js';
import { createKeyFile, keyFilePath, parseKeyFileText, readKeyFile, wipe } from '../crypto/keys.js';
import { inspectHeader } from '../storage/header.js';

/** Bytes copied per step (the event loop gets a turn in between) */
const CHUNK = 1024 * 1024;

const pause = () => new Promise<void>(resolve => setImmediate(resolve));

/** Copy the first `size` bytes of a file into a new file (created or truncated) */
export async function copyPrefix(from: string, to: string, size: number, stillValid?: () => boolean): Promise<boolean> {
  const src = fs.openSync(from, 'r');
  let dst: number | null = null;
  try {
    dst = fs.openSync(to, 'w', 0o600);
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(size, 1)));
    let at = 0;
    while (at < size) {
      const want = Math.min(buf.length, size - at);
      const n = fs.readSync(src, buf, 0, want, at);
      if (n <= 0) throw new Error(`"${from}" is shorter than expected (${at} of ${size} bytes)`);
      fs.writeSync(dst, buf, 0, n, at);
      at += n;
      // Stop early when the copy can no longer be consistent (a checkpoint started)
      if (stillValid && !stillValid()) return false;
      if (at < size) await pause();
    }
    fs.fsyncSync(dst);
    return true;
  } finally {
    fs.closeSync(src);
    if (dst !== null) fs.closeSync(dst);
  }
}

/** Make a rename (or new file) in a folder survive power loss (not possible on every platform) */
export function syncFolder(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/**
 * Whether another process has the database open: its connection list ("<file>.conns") or its
 * write lock names a process that is still running. (Connections of this process are told by
 * the caller, which knows which databases it has open.)
 */
export function openElsewhere(file: string): number | null {
  for (const side of [`${file}.conns`, `${file}.lock`]) {
    let text = '';
    try {
      text = fs.readFileSync(side, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const pid = Number(line.split(':')[0]);
      if (pid !== process.pid && pidAlive(pid)) return pid;
    }
  }
  return null;
}

export interface RestoreOptions {
  /**
   * For a backup of a database encrypted with an automatic key (encryption: true) restored on a
   * machine that does not have its key file: a copy of that key file. It is checked against the
   * backup and installed as "<data folder>/keys/<id>.key".
   */
  keyFile?: string;
}

/**
 * Check that a file is an Antopus database (and, for an automatic key, that its key is here or
 * given); returns the key file it needs, if any.
 */
export function checkBackupFile(backup: string, opts: RestoreOptions): { encrypted: boolean; keyFile: string | null } {
  if (!fs.existsSync(backup)) throw new Error(`Backup "${backup}" does not exist`);
  const info = inspectFile(backup);
  if (info.state === 'blank') throw new Error(`Backup "${backup}" is empty: it is not a database`);
  if (info.state === 'other') throw new Error(`"${backup}" is not an Antopus database (or it is damaged)`);
  if (!info.encrypted) {
    const head = Buffer.alloc(128);
    const fd = fs.openSync(backup, 'r');
    try {
      fs.readSync(fd, head, 0, 128, 0);
    } finally {
      fs.closeSync(fd);
    }
    inspectHeader(head, backup);
    return { encrypted: false, keyFile: null };
  }
  const preamble = parsePreamble(info.block!, backup);
  if (preamble.source !== KeySource.KeyFile) return { encrypted: true, keyFile: null };
  const target = keyFilePath(preamble.id);
  if (opts.keyFile !== undefined) {
    const key = parseKeyFileText(fs.readFileSync(opts.keyFile, 'utf8'), opts.keyFile);
    try {
      // The key must open this backup (WRONG_KEY otherwise), before anything is installed
      wipe(unwrapDataKey(preamble, key, backup));
      const existing = readKeyFile(preamble.id);
      if (existing) {
        const same = existing.equals(key);
        wipe(existing);
        if (!same) throw new EncryptionError('KEY_FILE', `"${target}" is there already and holds another key`);
      } else {
        createKeyFile(preamble.id, key);
      }
    } finally {
      wipe(key);
    }
  } else if (!readKeyFile(preamble.id)) {
    throw new EncryptionError('KEY_REQUIRED', `Backup "${backup}" is encrypted with an automatic key, and its key file "${target}" is not on this machine. Pass a copy of the key file: Antopus.restore(backup, target, { keyFile })`);
  }
  return { encrypted: true, keyFile: target };
}

/**
 * Put a backup in place of a database file (which must not be open anywhere). The copy is
 * written next to the target and renamed over it, so the target is the old file or the backup,
 * never a mix. The old file's log is removed first: its pages belong to the old file and would
 * otherwise be replayed onto the restored one.
 */
export async function restoreFile(backup: string, target: string): Promise<number> {
  const size = fs.statSync(backup).size;
  fs.mkdirSync(nodePath.dirname(target), { recursive: true });
  const tmp = `${target}.restore`;
  fs.rmSync(tmp, { force: true });
  try {
    await copyPrefix(backup, tmp, size);
    for (const side of [`${target}.wal`, `${target}.conns`, `${target}.lock-wait`]) fs.rmSync(side, { force: true });
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  syncFolder(nodePath.dirname(target));
  return size;
}
