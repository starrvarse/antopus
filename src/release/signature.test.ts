// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReleaseSignature, keyIdOf, signedText, verifyRelease, RELEASE_PUBLIC_KEYS, SIGNATURE_FILE } from './signature.js';

/** Key id of the release key embedded in this version (release key 1) */
const RELEASE_KEY_ID = '5e5ef03a3bbf6e93e5dc757b04991865';

describe('release signatures (dist/SIGNATURE.json)', () => {
  let dir: string;
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const meta = { package: '@bigsur/antopus', packageVersion: '0.3.0', createdAt: '2026-11-21T00:00:00.000Z' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-sig-'));
    fs.mkdirSync(path.join(dir, 'chunks'));
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'chunks', 'a.js'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(dir, 'index.d.ts'), 'export declare const x: number;\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sign = () => {
    const doc = createReleaseSignature(dir, priv, meta);
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify(doc, null, 2));
    return doc;
  };

  test('no signature file: unsigned, with the reason', () => {
    const r = verifyRelease(dir, { publicKeys: [pub] });
    assert.equal(r.status, 'unsigned');
    assert.match(r.problems[0], /not signed/);
  });

  test('a signed folder verifies; the document lists every file with its SHA-256', () => {
    const doc = sign();
    assert.deepEqual(Object.keys(doc.files).sort(), ['chunks/a.js', 'index.d.ts', 'index.js']);
    assert.equal(doc.files['index.js'], crypto.createHash('sha256').update('export const x = 1;\n').digest('hex'));
    assert.equal(doc.keyId, keyIdOf(pub));
    assert.equal(doc.algorithm, 'ed25519');
    const r = verifyRelease(dir, { publicKeys: [pub] });
    assert.equal(r.status, 'valid', r.problems.join('; '));
    assert.equal(r.files, 3);
    assert.equal(r.packageVersion, '0.3.0');
  });

  test('a changed, removed or added file is found', () => {
    sign();
    fs.appendFileSync(path.join(dir, 'chunks', 'a.js'), '// changed\n');
    fs.rmSync(path.join(dir, 'index.d.ts'));
    fs.writeFileSync(path.join(dir, 'extra.js'), 'evil()');
    const r = verifyRelease(dir, { publicKeys: [pub] });
    assert.equal(r.status, 'invalid');
    assert.deepEqual(r.problems.sort(), ['Changed: chunks/a.js', 'Missing: index.d.ts', 'Not part of the release: extra.js']);
  });

  test('a signature file changed after signing (new hash written in) fails the signature', () => {
    const doc = sign();
    fs.appendFileSync(path.join(dir, 'index.js'), 'evil()');
    doc.files['index.js'] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'index.js'))).digest('hex');
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify(doc));
    const r = verifyRelease(dir, { publicKeys: [pub] });
    assert.equal(r.status, 'invalid');
    assert.match(r.problems[0], /signature does not match/);
  });

  test('signed by another key: refused, also when that key id is written in', () => {
    const other = crypto.generateKeyPairSync('ed25519');
    const doc = createReleaseSignature(dir, other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), meta);
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify(doc));
    assert.match(verifyRelease(dir, { publicKeys: [pub] }).problems[0], /unknown key/);
    // Pretending to be the release key: the id matches, the signature does not
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify({ ...doc, keyId: keyIdOf(pub) }));
    assert.match(verifyRelease(dir, { publicKeys: [pub] }).problems[0], /signature does not match/);
  });

  test('the release key is embedded: one Ed25519 public key; a folder signed with any other key does not verify', () => {
    assert.equal(RELEASE_PUBLIC_KEYS.length, 1);
    const key = crypto.createPublicKey(RELEASE_PUBLIC_KEYS[0]);
    assert.equal(key.asymmetricKeyType, 'ed25519');
    assert.equal(keyIdOf(key), RELEASE_KEY_ID);
    sign();
    const r = verifyRelease(dir);
    assert.equal(r.status, 'invalid');
    assert.match(r.problems[0], /unknown key/);
    // No public key at all: nothing can verify as valid
    const none = verifyRelease(dir, { publicKeys: [] });
    assert.equal(none.status, 'invalid');
    assert.match(none.problems[0], /no release key/);
  });

  test('the built package (when dist/ is built) is either signed by the release key and valid, or not signed', t => {
    const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist');
    if (!fs.existsSync(path.join(dist, 'index.js'))) return t.skip('dist/ is not built');
    const r = verifyRelease(dist);
    if (r.status === 'unsigned') return t.skip('dist/ was built without the release key');
    assert.equal(r.status, 'valid', r.problems.join('; '));
    assert.equal(r.keyId, RELEASE_KEY_ID);
  });

  test('hostile signature files are refused with a reason, never followed', () => {
    const cases: [unknown, RegExp][] = [
      ['not json', /not valid JSON/],
      [[1, 2], /not an object/],
      [{ format: 'other' }, /not an Antopus release signature/],
      [{ format: 'antopus-release-signature', version: 9 }, /version 9/],
      [{ format: 'antopus-release-signature', version: 1, algorithm: 'rsa', hash: 'md5' }, /only ed25519/],
    ];
    const good = createReleaseSignature(dir, priv, meta);
    for (const name of ['../outside.js', '/etc/passwd', 'a/../../b', './x', 'SIGNATURE.json']) {
      cases.push([{ ...good, files: { [name]: good.files['index.js'] } }, /not allowed/]);
    }
    cases.push([{ ...good, files: { 'index.js': 'zz' } }, /not a SHA-256/]);
    cases.push([{ ...good, files: {} }, /must list/]);
    cases.push([JSON.parse('{"__proto__": {"polluted": true}, "format": "x"}'), /not an Antopus/]);
    for (const [doc, why] of cases) {
      fs.writeFileSync(path.join(dir, SIGNATURE_FILE), typeof doc === 'string' ? doc : JSON.stringify(doc));
      const r = verifyRelease(dir, { publicKeys: [pub] });
      assert.equal(r.status, 'invalid', JSON.stringify(doc).slice(0, 80));
      assert.match(r.problems[0], why);
    }
    assert.equal(({} as any).polluted, undefined);
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), Buffer.alloc(5 * 1024 * 1024, 32));
    assert.match(verifyRelease(dir, { publicKeys: [pub] }).problems[0], /larger than/);
  });

  test('a symbolic link in the folder is refused (it could point anywhere)', t => {
    sign();
    try {
      fs.symlinkSync('/etc/hostname', path.join(dir, 'link.js'));
    } catch {
      return t.skip('cannot make links here');
    }
    const r = verifyRelease(dir, { publicKeys: [pub] });
    assert.equal(r.status, 'invalid');
    assert.match(r.problems[0], /symbolic link/);
  });

  test('the signed text is canonical: file order and JSON layout do not matter', () => {
    const doc = createReleaseSignature(dir, priv, meta);
    const { signature, ...rest } = doc;
    const reordered = { ...rest, files: Object.fromEntries(Object.entries(rest.files).reverse()) };
    assert.deepEqual(signedText(reordered), signedText(rest));
    assert.ok(crypto.verify(null, signedText(reordered), publicKey, Buffer.from(signature, 'base64')));
    assert.throws(() => createReleaseSignature(dir, crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), meta), /Ed25519/);
  });
});
