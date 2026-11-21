// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The `@bigsur/antopus/studio` entry point: the Studio web console as a server you start
 * yourself (`new StudioServer(db, opts)`), or `startStudio({ path })`, which also handles an
 * encrypted file whose key is not given: the page then asks for it.
 */
import * as nodePath from 'node:path';
import { Antopus, type AntopusOptions } from '../index.js';
import { EncryptionError } from '../crypto/errors.js';
import type { KeyInput } from '../crypto/keys.js';
import { StudioServer, type StudioOptions } from './server.js';

export { StudioServer };
export type { StudioOptions };

export interface StartStudioOptions extends Omit<StudioOptions, 'unlock' | 'lockedFile'> {
  /** The database file */
  path: string;
  /** Key or passphrase of an encrypted database. Without it, an encrypted file opens locked and the page asks for the key */
  encryptionKey?: KeyInput;
  /** Other options for the database (synchronous, ai ...) */
  database?: Omit<AntopusOptions, 'path' | 'encryptionKey' | 'studio'>;
}

export interface RunningStudio {
  /** Where the page is */
  url: string;
  server: StudioServer;
  /** The open database (null while the page waits for the key) */
  readonly db: Antopus | null;
  /** Whether the page waits for the key of an encrypted database */
  readonly locked: boolean;
  /** Stop the server and close the database */
  close(): Promise<void>;
}

/**
 * Open a database file and serve the Studio for it. A wrong key, or a file that is not a
 * database, is an error here. An encrypted file without a key (and no automatic key file for
 * it) is not: the Studio starts locked and its page asks for the key, which the browser sends
 * once to this server (only from this machine) and does not keep.
 */
export async function startStudio(opts: StartStudioOptions): Promise<RunningStudio> {
  if (!opts || typeof opts.path !== 'string' || opts.path === '') throw new TypeError('startStudio({ path }): path must be a database file');
  const { path, encryptionKey, database, ...studioOpts } = opts;
  const file = path === ':memory:' ? path : nodePath.resolve(path);
  const open = async (key?: KeyInput): Promise<Antopus> => {
    const db = new Antopus({ ...database, path: file, ...(key !== undefined ? { encryptionKey: key } : {}) });
    try {
      await db.initPromise;
      return db;
    } catch (err) {
      await db.close().catch(() => {});
      throw err;
    }
  };
  let db: Antopus | null = null;
  try {
    db = await open(encryptionKey);
  } catch (err) {
    if (!(err instanceof EncryptionError && err.code === 'KEY_REQUIRED' && encryptionKey === undefined)) throw err;
  }
  const server = new StudioServer(db, db ? studioOpts : { ...studioOpts, unlock: key => open(key), lockedFile: file });
  let url: string;
  try {
    url = await server.start();
  } catch (err) {
    await db?.close().catch(() => {});
    throw err;
  }
  return {
    url,
    server,
    get db() {
      return server.database;
    },
    get locked() {
      return server.locked;
    },
    async close() {
      await server.stop();
      await server.database?.close();
    },
  };
}
