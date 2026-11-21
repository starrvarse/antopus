// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Release signatures: dist/SIGNATURE.json lists the SHA-256 of every file of the built package
 * and an Ed25519 signature over that list, made with the release key (kept off the repository).
 * `npx antopus verify` checks the installed files against it with the public key(s) embedded
 * here, so a package that was changed after the release (or a rebuilt clone passed off as the
 * release) is told apart from the real one.
 *
 * This file holds both halves: createReleaseSignature (run by the release build) and
 * verifyRelease (run by the CLI). scripts/sign-release.mjs runs createReleaseSignature as the
 * last step of `npm run build` when the release key is on the machine; a build made without it
 * (anyone building from source) carries no SIGNATURE.json, and verify says it is not signed.
 *
 * The signed bytes are a canonical text (see signedText): a fixed order of fields, and the
 * files sorted by path, one "<sha256>  <path>" line each, so the signature does not depend on
 * how JSON happens to be formatted.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The name of the signature file in the package folder (dist/) */
export const SIGNATURE_FILE = 'SIGNATURE.json';
export const SIGNATURE_FORMAT = 'antopus-release-signature';
export const SIGNATURE_FORMAT_VERSION = 1;

/**
 * Public keys (PEM, Ed25519, SPKI) that may sign releases. A key is never removed from here once
 * a release was signed with it (old releases must keep verifying); a new key is added next to it.
 * The private half is kept off the repository, on the release machine only.
 */
export const RELEASE_PUBLIC_KEYS: readonly string[] = [
  // Release key 1 (0.3.0 onwards)
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAffp2GTCEHh8rfEg8oN/fI2pin9+dlNX5/xmMhwy5Dqc=\n-----END PUBLIC KEY-----\n',
];

/** Bounds, so a hostile signature file or folder cannot make verify run long or fill memory */
const MAX_SIGNATURE_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;

export interface ReleaseSignature {
  format: typeof SIGNATURE_FORMAT;
  version: typeof SIGNATURE_FORMAT_VERSION;
  /** npm package name and version this signature is for */
  package: string;
  packageVersion: string;
  algorithm: 'ed25519';
  hash: 'sha256';
  /** First 16 bytes (hex) of SHA-256 over the signing key's SPKI DER: which key signed */
  keyId: string;
  /** ISO time of signing */
  createdAt: string;
  /** Path relative to the package folder (forward slashes) → hex SHA-256 of the file */
  files: Record<string, string>;
  /** base64 Ed25519 signature over signedText(this) */
  signature: string;
}

export type VerifyStatus = 'valid' | 'invalid' | 'unsigned';

export interface VerifyResult {
  status: VerifyStatus;
  /** The folder that was checked */
  dir: string;
  keyId: string | null;
  packageVersion: string | null;
  /** Files listed in the signature */
  files: number;
  /** What is wrong (empty when valid); for unsigned, why */
  problems: string[];
}

/** The exact bytes that are signed */
export function signedText(doc: Omit<ReleaseSignature, 'signature'>): Buffer {
  const lines = [
    `${doc.format} ${doc.version}`,
    `package ${doc.package}@${doc.packageVersion}`,
    `algorithm ${doc.algorithm} ${doc.hash}`,
    `key ${doc.keyId}`,
    `created ${doc.createdAt}`,
  ];
  for (const file of Object.keys(doc.files).sort()) lines.push(`${doc.files[file]}  ${file}`);
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

/** The key id of a public (or private) Ed25519 key */
export function keyIdOf(key: crypto.KeyObject | string): string {
  const k = typeof key === 'string' ? crypto.createPublicKey(key) : key.type === 'private' ? crypto.createPublicKey(key) : key;
  return crypto.createHash('sha256').update(k.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32);
}

/** SHA-256 of every file under dir (not following links), the signature file left out */
export function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(folder, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) throw new Error(`${rel} is a symbolic link; a release folder holds plain files only`);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || rel === SIGNATURE_FILE) continue;
      if (++count > MAX_FILES) throw new Error(`More than ${MAX_FILES} files under ${dir}`);
      if (fs.statSync(full).size > MAX_FILE_BYTES) throw new Error(`${rel} is larger than ${MAX_FILE_BYTES} bytes`);
      out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

/**
 * Sign a built package folder: hash every file and sign the list with the release's private
 * key (PEM, Ed25519). Returns the document; write it as <dir>/SIGNATURE.json.
 */
export function createReleaseSignature(dir: string, privateKeyPem: string, meta: { package: string; packageVersion: string; createdAt?: string }): ReleaseSignature {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`The release key must be an Ed25519 key, not ${key.asymmetricKeyType}`);
  const doc: Omit<ReleaseSignature, 'signature'> = {
    format: SIGNATURE_FORMAT,
    version: SIGNATURE_FORMAT_VERSION,
    package: meta.package,
    packageVersion: meta.packageVersion,
    algorithm: 'ed25519',
    hash: 'sha256',
    keyId: keyIdOf(key),
    createdAt: meta.createdAt ?? new Date().toISOString(),
    files: hashTree(dir),
  };
  return { ...doc, signature: crypto.sign(null, signedText(doc), key).toString('base64') };
}

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._@+\-/]{1,300}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Read and check the shape of a signature file; throws with what is wrong */
function readSignature(file: string): ReleaseSignature {
  const size = fs.statSync(file).size;
  if (size > MAX_SIGNATURE_BYTES) throw new Error(`${SIGNATURE_FILE} is larger than ${MAX_SIGNATURE_BYTES} bytes`);
  let doc: any;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'), (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
  } catch {
    throw new Error(`${SIGNATURE_FILE} is not valid JSON`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`${SIGNATURE_FILE} is not an object`);
  if (doc.format !== SIGNATURE_FORMAT) throw new Error(`${SIGNATURE_FILE} is not an Antopus release signature (format ${JSON.stringify(doc.format)})`);
  if (doc.version !== SIGNATURE_FORMAT_VERSION) throw new Error(`${SIGNATURE_FILE} has version ${JSON.stringify(doc.version)}; this Antopus reads version ${SIGNATURE_FORMAT_VERSION}`);
  if (doc.algorithm !== 'ed25519' || doc.hash !== 'sha256') throw new Error(`${SIGNATURE_FILE} uses ${doc.algorithm}/${doc.hash}; only ed25519/sha256 is accepted`);
  for (const k of ['package', 'packageVersion', 'keyId', 'createdAt', 'signature']) {
    if (typeof doc[k] !== 'string' || doc[k].length === 0 || doc[k].length > 1000) throw new Error(`${SIGNATURE_FILE}: "${k}" is missing or not valid`);
  }
  if (!doc.files || typeof doc.files !== 'object' || Array.isArray(doc.files)) throw new Error(`${SIGNATURE_FILE}: "files" is missing`);
  const names = Object.keys(doc.files);
  if (names.length === 0 || names.length > MAX_FILES) throw new Error(`${SIGNATURE_FILE}: "files" must list 1 to ${MAX_FILES} files`);
  for (const name of names) {
    if (!SAFE_PATH.test(name) || name === SIGNATURE_FILE) throw new Error(`${SIGNATURE_FILE}: the path ${JSON.stringify(name.slice(0, 100))} is not allowed`);
    if (typeof doc.files[name] !== 'string' || !HEX64.test(doc.files[name])) throw new Error(`${SIGNATURE_FILE}: the hash of ${name} is not a SHA-256`);
  }
  return doc as ReleaseSignature;
}

/**
 * Check a package folder against its SIGNATURE.json: the signature must be made by one of the
 * public keys (default: RELEASE_PUBLIC_KEYS), and every file must be there with the listed
 * hash, with no file left out of the list.
 */
export function verifyRelease(dir: string, opts: { publicKeys?: readonly string[] } = {}): VerifyResult {
  const folder = path.resolve(dir);
  const file = path.join(folder, SIGNATURE_FILE);
  const base = { dir: folder, keyId: null, packageVersion: null, files: 0 };
  if (!fs.existsSync(file)) {
    return { ...base, status: 'unsigned', problems: [`This build is not signed: ${file} does not exist`] };
  }
  let doc: ReleaseSignature;
  try {
    doc = readSignature(file);
  } catch (err) {
    return { ...base, status: 'invalid', problems: [(err as Error).message] };
  }
  const result: VerifyResult = { ...base, status: 'invalid', keyId: doc.keyId, packageVersion: doc.packageVersion, files: Object.keys(doc.files).length, problems: [] };
  const keys = (opts.publicKeys ?? RELEASE_PUBLIC_KEYS).map(pem => crypto.createPublicKey(pem));
  const key = keys.find(k => keyIdOf(k) === doc.keyId);
  if (!key) {
    result.problems.push(keys.length === 0 ? 'This Antopus has no release key to check signatures with' : `Signed with an unknown key (${doc.keyId}): not an Antopus release key`);
    return result;
  }
  const { signature, ...unsigned } = doc;
  let good = false;
  try {
    good = crypto.verify(null, signedText(unsigned), key, Buffer.from(signature, 'base64'));
  } catch {
    good = false;
  }
  if (!good) {
    result.problems.push('The signature does not match the list of files (the signature file was changed)');
    return result;
  }
  let actual: Record<string, string>;
  try {
    actual = hashTree(folder);
  } catch (err) {
    result.problems.push((err as Error).message);
    return result;
  }
  for (const [name, hash] of Object.entries(doc.files)) {
    if (!(name in actual)) result.problems.push(`Missing: ${name}`);
    else if (actual[name] !== hash) result.problems.push(`Changed: ${name}`);
  }
  for (const name of Object.keys(actual)) if (!(name in doc.files)) result.problems.push(`Not part of the release: ${name}`);
  if (result.problems.length === 0) result.status = 'valid';
  return result;
}
