// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import * as crypto from 'node:crypto';
import { PAGE_SIZE } from '../storage/constants.js';
import { sameBytes } from '../identity.js';
import { deriveKey, wipe } from './keys.js';
import { FILE_ID_SIZE, NONCE_SIZE, SEALED_PAGE_SIZE, TAG_SIZE } from './preamble.js';

/**
 * Encrypts and decrypts 4096-byte pages with AES-256-GCM.
 *
 * - Every page number has its own key: HMAC-SHA256(root key, page number). A key therefore only
 *   ever encrypts the versions of one page, and the random nonces (new for every write) cannot
 *   realistically repeat under one key.
 * - The data that is authenticated but not stored (AAD) names the job (database file or log),
 *   the file id, the page number and, in the log, the transaction. A page copied to another
 *   position, into the log, or into another database fails to decrypt.
 *
 * One instance serves one job; the database file and the log use different root keys.
 */
export class PageCipher {
  private aad: Buffer;
  private keys = new Map<number, Buffer>();
  private nonces = Buffer.alloc(NONCE_SIZE * 256);
  private nonceAt = this.nonces.length;
  private pageNo = Buffer.alloc(4);

  /**
   * @param root this job's root key (derived from the data key; this object keeps its own copy)
   * @param domain 1 = pages in the database file, 2 = pages in the log
   */
  constructor(private root: Buffer, fileId: Uint8Array, domain: 1 | 2) {
    this.root = Buffer.from(root);
    // AAD: "antopus-page/1" | domain | file id | page number | transaction
    const label = Buffer.from('antopus-page/1', 'latin1');
    this.aad = Buffer.alloc(label.length + 1 + FILE_ID_SIZE + 8);
    label.copy(this.aad, 0);
    this.aad[label.length] = domain;
    this.aad.set(fileId, label.length + 1);
  }

  private keyFor(pageId: number): Buffer {
    let key = this.keys.get(pageId);
    if (!key) {
      this.pageNo.writeUInt32BE(pageId >>> 0, 0);
      key = crypto.createHmac('sha256', this.root).update(this.pageNo).digest();
      // Bounded: page keys are cheap to make again
      if (this.keys.size >= 8192) this.keys.clear();
      this.keys.set(pageId, key);
    }
    return key;
  }

  private aadFor(pageId: number, txId: number): Buffer {
    const at = this.aad.length - 8;
    this.aad.writeUInt32BE(pageId >>> 0, at);
    this.aad.writeUInt32BE(txId >>> 0, at + 4);
    return this.aad;
  }

  /** A fresh random nonce (random bytes are drawn 256 nonces at a time; none is ever reused) */
  private nextNonce(): Buffer {
    if (this.nonceAt >= this.nonces.length) {
      crypto.randomFillSync(this.nonces);
      this.nonceAt = 0;
    }
    const nonce = this.nonces.subarray(this.nonceAt, this.nonceAt + NONCE_SIZE);
    this.nonceAt += NONCE_SIZE;
    return nonce;
  }

  /**
   * Encrypt one page into out[at .. at + 4124): nonce, ciphertext, tag.
   * @param txId log only: the transaction the record belongs to
   */
  seal(pageId: number, page: Uint8Array, out: Buffer, at = 0, txId = 0): void {
    const nonce = this.nextNonce();
    const cipher = crypto.createCipheriv('aes-256-gcm', this.keyFor(pageId), nonce);
    cipher.setAAD(this.aadFor(pageId, txId));
    out.set(nonce, at);
    const body = cipher.update(page.byteLength === PAGE_SIZE ? page : page.subarray(0, PAGE_SIZE));
    cipher.final();
    if (body.length !== PAGE_SIZE) throw new Error('PageCipher: a page must be 4096 bytes');
    out.set(body, at + NONCE_SIZE);
    out.set(cipher.getAuthTag(), at + NONCE_SIZE + PAGE_SIZE);
  }

  /**
   * Decrypt the page stored in block[at .. at + 4124). Returns null when it does not pass its
   * integrity check (changed, moved, or written with another key); never partial data.
   */
  open(pageId: number, block: Buffer, at = 0, txId = 0): Uint8Array | null {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.keyFor(pageId), block.subarray(at, at + NONCE_SIZE), { authTagLength: TAG_SIZE });
      decipher.setAAD(this.aadFor(pageId, txId));
      decipher.setAuthTag(block.subarray(at + NONCE_SIZE + PAGE_SIZE, at + SEALED_PAGE_SIZE));
      const page = decipher.update(block.subarray(at + NONCE_SIZE, at + NONCE_SIZE + PAGE_SIZE));
      decipher.final();
      if (page.length !== PAGE_SIZE) return null;
      // A buffer of its own (Node may hand out slices of a shared pool for small results)
      const out = new Uint8Array(PAGE_SIZE);
      out.set(page);
      return out;
    } catch {
      return null;
    }
  }

  destroy(): void {
    wipe(this.root, ...this.keys.values());
    this.keys.clear();
  }
}

/** Size of the authentication code that follows a COMMIT record in an encrypted log */
export const COMMIT_MAC_SIZE = 32;

/**
 * Encryption of the log: page images are sealed like pages of the database file (with the log's
 * own keys, and tied to their transaction), and every COMMIT record carries an authentication
 * code over the transaction's page records. Without the key nobody can make a transaction count
 * as committed, or drop or swap single pages of one.
 */
export class LogCipher {
  readonly pages: PageCipher;
  private macKey: Buffer;
  private head: Buffer;

  constructor(dataKey: Uint8Array, private fileId: Uint8Array) {
    const root = deriveKey(dataKey, fileId, 'log-pages/v1');
    this.pages = new PageCipher(root, fileId, 2);
    wipe(root);
    this.macKey = deriveKey(dataKey, fileId, 'log-commit/v1');
    this.head = Buffer.alloc(4);
  }

  /** Start the running authentication code of one transaction */
  begin(txId: number): crypto.Hmac {
    this.head.writeUInt32BE(txId >>> 0, 0);
    return crypto.createHmac('sha256', this.macKey).update('antopus-commit/1').update(this.fileId).update(this.head);
  }

  /**
   * Add one page record of the transaction: the first 12 bytes of its header (type, transaction,
   * page number) and the authentication tag of its sealed page
   */
  static add(mac: crypto.Hmac, head: Uint8Array, tag: Uint8Array): void {
    mac.update(head).update(tag);
  }

  /**
   * The code stored after the COMMIT record (ends the running code).
   * @param head the first 12 bytes of the COMMIT record's header
   * @param records how many page records the transaction has
   */
  static finish(mac: crypto.Hmac, head: Uint8Array, records: number): Buffer {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(records >>> 0, 0);
    return mac.update(head).update(n).digest();
  }

  static matches(expected: Uint8Array, stored: Uint8Array): boolean {
    return sameBytes(expected, stored);
  }

  destroy(): void {
    this.pages.destroy();
    wipe(this.macKey);
  }
}

/** The cipher for the pages of the database file */
export function databaseCipher(dataKey: Uint8Array, fileId: Uint8Array): PageCipher {
  const root = deriveKey(dataKey, fileId, 'db-pages/v1');
  const cipher = new PageCipher(root, fileId, 1);
  wipe(root);
  return cipher;
}
