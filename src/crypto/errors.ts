// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved

/**
 * What went wrong with encryption:
 * - KEY_REQUIRED       the database (or its log) is encrypted and no key was given or found
 * - WRONG_KEY          the key does not open this database (or this database's encrypted fields)
 * - NOT_ENCRYPTED      a key was given, but the database is not encrypted
 * - ALREADY_ENCRYPTED  Antopus.encrypt() was called on a file that is encrypted already
 * - TAMPERED           encrypted data failed its integrity check: it was changed, moved, cut
 *                      short, or belongs to another database. Nothing of it is ever returned
 * - BAD_KEY            the key itself is not usable (wrong length, empty, wrong type)
 * - KEY_FILE           an automatic key file could not be read or written
 * - UNSUPPORTED        written by a newer Antopus (unknown cipher, envelope or parameters)
 */
export type EncryptionErrorCode =
  | 'KEY_REQUIRED'
  | 'WRONG_KEY'
  | 'NOT_ENCRYPTED'
  | 'ALREADY_ENCRYPTED'
  | 'TAMPERED'
  | 'BAD_KEY'
  | 'KEY_FILE'
  | 'UNSUPPORTED';

/** Thrown for every encryption failure. Messages never contain key material or decrypted data. */
export class EncryptionError extends Error {
  constructor(public readonly code: EncryptionErrorCode, message: string) {
    super(message);
    this.name = 'EncryptionError';
  }
}
