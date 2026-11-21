// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** File name used when no database path is given */
export const DEFAULT_DB_FILE = 'default.arifdb';
/** The default file name before 0.3.0; renamed to DEFAULT_DB_FILE on first use */
export const LEGACY_DEFAULT_DB_FILE = 'default.db';

/**
 * Per-user folder where Antopus keeps databases when no path is given:
 *
 *   Windows        %LOCALAPPDATA%\antopus          (C:\Users\<you>\AppData\Local\antopus)
 *   macOS          ~/Library/Application Support/antopus
 *   Linux/Android  $XDG_DATA_HOME/antopus          (default ~/.local/share/antopus)
 *
 * Set ANTOPUS_HOME to use a different folder on any platform.
 */
export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = safeHomedir()
): string {
  if (env.ANTOPUS_HOME) return path.resolve(env.ANTOPUS_HOME);

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '');
    if (localAppData) return path.win32.join(localAppData, 'antopus');
  } else if (platform === 'darwin') {
    if (home) return path.posix.join(home, 'Library', 'Application Support', 'antopus');
  } else {
    // Linux, Android (Termux etc.), BSDs: XDG base directory spec; relative values must be ignored
    const xdg = env.XDG_DATA_HOME && path.posix.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : '';
    const dataHome = xdg || (home ? path.posix.join(home, '.local', 'share') : '');
    if (dataHome) return path.posix.join(dataHome, 'antopus');
  }

  // No home directory (some embedded/mobile runtimes): fall back to the temp folder
  return path.join(os.tmpdir(), 'antopus');
}

/** Database file used when no path is given */
export function defaultDatabasePath(): string {
  return path.join(defaultDataDir(), DEFAULT_DB_FILE);
}

/** Whether the process named in a lock or connection entry ("pid:token") is running */
function ownerAlive(entry: string): boolean {
  const pid = Number(entry.split(':')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function inUse(dbFile: string): boolean {
  for (const side of ['.lock', '.conns']) {
    let text = '';
    try {
      text = fs.readFileSync(dbFile + side, 'utf8');
    } catch {}
    if (text.split('\n').some(line => line && ownerAlive(line))) return true;
  }
  return false;
}

/**
 * The default database file, ready to open. Until 0.3.0 it was called default.db: if that file
 * is there and default.arifdb is not, it is renamed, together with the files that belong to it
 * (its log, and the backup of an earlier format upgrade). Only this one default file is ever
 * renamed; a path you pass yourself is used exactly as given.
 *
 * Safe to interrupt and to run from two processes at once: the files that belong to the database
 * move first and the database file last, so a half-done rename is simply finished next time.
 * If an older Antopus still has default.db open, nothing is renamed and that file is used as it is.
 */
export function adoptDefaultDatabase(dir: string = defaultDataDir()): string {
  const target = path.join(dir, DEFAULT_DB_FILE);
  const old = path.join(dir, LEGACY_DEFAULT_DB_FILE);
  if (fs.existsSync(target) || !fs.existsSync(old)) return target;
  if (inUse(old)) return old;

  const moved: string[] = [];
  const move = (suffix: string): boolean => {
    try {
      fs.renameSync(old + suffix, target + suffix);
      moved.push(suffix);
      return true;
    } catch (err: any) {
      // Not there, or another process moved it a moment ago
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
  };
  try {
    for (const suffix of ['.wal', '.v1.bak']) move(suffix);
    move('');
  } catch {
    // Could not finish (permissions, a file held open on Windows): put back what moved and keep
    // using the old name, rather than start an empty database under the new one
    for (const suffix of moved.reverse()) {
      try {
        fs.renameSync(target + suffix, old + suffix);
      } catch {}
    }
    return fs.existsSync(old) ? old : target;
  }
  // Leftovers of processes that are gone; a new connection makes its own
  for (const suffix of ['.lock', '.lock-wait', '.conns']) fs.rmSync(old + suffix, { force: true });
  return target;
}

function safeHomedir(): string {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}
