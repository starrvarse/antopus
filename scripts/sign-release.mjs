// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Last step of `npm run build`: sign dist/ with the release key, writing dist/SIGNATURE.json
 * (the SHA-256 of every built file and an Ed25519 signature over that list). Run with tsx, so
 * it uses the very code `npx antopus verify` checks with (src/release/signature.ts).
 *
 * The private key never lives in the repository. It is read from ANTOPUS_SIGNING_KEY (a file
 * path) or ~/.antopus/release-signing-key.pem. Without it (anyone building from source) the
 * build still succeeds and is simply not signed; this prints one line saying so.
 *
 * After signing, the result is verified with the public keys embedded in the package, so a
 * wrong key fails the build here instead of shipping a signature that never verifies.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReleaseSignature, verifyRelease, SIGNATURE_FILE } from '../src/release/signature.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.resolve(process.argv[2] ?? path.join(root, 'dist'));
const keyFile = process.env.ANTOPUS_SIGNING_KEY || path.join(os.homedir(), '.antopus', 'release-signing-key.pem');
const target = path.join(dist, SIGNATURE_FILE);

// A signature left from an earlier build would describe other files
fs.rmSync(target, { force: true });

if (!fs.existsSync(keyFile)) {
  console.log(`SIGN not signed: no release key at ${keyFile} (fine for a build from source)`);
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const doc = createReleaseSignature(dist, fs.readFileSync(keyFile, 'utf8'), { package: pkg.name, packageVersion: pkg.version });
fs.writeFileSync(target, JSON.stringify(doc, null, 2) + '\n', { mode: 0o644 });

const check = verifyRelease(dist);
if (check.status !== 'valid') {
  fs.rmSync(target, { force: true });
  console.error(`SIGN failed: the signature does not verify with the embedded release keys (${check.problems.join('; ')})`);
  process.exit(1);
}
console.log(`SIGN ${check.files} files signed, key ${check.keyId} -> ${path.relative(process.cwd(), target)}`);
