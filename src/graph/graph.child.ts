// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for graph-process.test.ts: opens the database and runs one scenario
import { Antopus } from '../index.js';

const [file, mode, arg] = process.argv.slice(2);
const db = new Antopus(file);

if (mode === 'push') {
  // Many small pushes, interleaved with the parent's; each adds a person with a company and links to a shared tag
  const tag = (await db.graph.find({ labels: 'Tag', where: { name: 'shared' } }))[0];
  for (let i = 0; i < Number(arg); i++) {
    const p = (await db.graph.push('Person', { who: 'child', i, company: { name: `c${i % 5}` } })) as any;
    await db.graph.link(p.$id, tag.$id, 'TAGGED');
  }
  await db.close();
} else if (mode === 'crash-mid') {
  // Die in the middle of one big push: after `arg` records were written, inside the transaction
  let written = 0;
  db.graph.addHook({
    changed: async () => {
      if (++written === Number(arg)) {
        process.stdout.write('mid\n');
        await new Promise(() => {});
      }
    },
  });
  await db.graph.push('Crash', Array.from({ length: 20_000 }, (_, i) => ({ i, text: 'payload '.repeat(20), kid: { j: i } })));
} else if (mode === 'crash-before-commit') {
  // The whole push is done, the transaction is not committed yet
  await db.transaction(async () => {
    await db.graph.push('Crash', Array.from({ length: 5000 }, (_, i) => ({ i, kid: { j: i } })));
    process.stdout.write('pushed\n');
    await new Promise(() => {});
  });
}
