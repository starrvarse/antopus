import * as os from 'node:os';
import * as path from 'node:path';

/** File name used when no database path is given */
export const DEFAULT_DB_FILE = 'default.db';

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

function safeHomedir(): string {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}
