// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Pen-test round 3 as committed tests (see security.test-cases.ts and PEN_TEST_REPORT.md).
 * Runs on the source; with ANTOPUS_SECURITY_TARGET=dist it runs the same checks on the built
 * package in dist/ (test/pentest3.mts does both).
 */
import { describe, test, after } from 'node:test';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CASES, caseFolder, type Lib } from './security.test-cases.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.ANTOPUS_SECURITY_TARGET === 'dist' ? 'dist' : 'src';

async function load(): Promise<Lib> {
  if (target === 'src') {
    return { index: await import('./index.js'), studio: await import('./studio/index.js'), ai: await import('./ai/index.js'), signature: await import('./release/signature.js'), dist: path.join(here, '..', 'dist') };
  }
  const dist = path.join(here, '..', 'dist');
  const from = (f: string) => import(pathToFileURL(path.join(dist, f)).href);
  // The built package does not export the signature module; its checks use the source's
  return { index: await from('index.js'), studio: await from('studio.js'), ai: await from('ai.js'), signature: await import('./release/signature.js'), dist };
}

const lib = await load();
const { tmp, cleanup } = caseFolder();
after(cleanup);

describe(`pen-test round 3 (${target})`, () => {
  const areas = [...new Set(CASES.map(c => c.area))];
  for (const area of areas) {
    describe(area, () => {
      for (const c of CASES.filter(x => x.area === area)) test(c.name, { timeout: 120_000 }, () => c.run(lib, tmp));
    });
  }
});
