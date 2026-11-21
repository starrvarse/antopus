// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for multiprocess.test.ts: opens the database and runs one scenario
import { Antopus } from './index.js';

const [file, mode, arg] = process.argv.slice(2);
const db = new Antopus(file);

if (mode === 'create') {
  await db.exec('CREATE TABLE ent_invoices (id INTEGER PRIMARY KEY, total REAL);');
  await db.run('INSERT INTO ent_invoices (total) VALUES (?), (?);', [9.5, 20]);
} else if (mode === 'insert') {
  // Interleave with the parent: many small transactions
  for (let i = 0; i < Number(arg); i++) await db.run('INSERT INTO shared (who, n) VALUES (?, ?);', ['child', i]);
} else if (mode === 'big') {
  // Enough data to make the log checkpoint while the parent reads
  const body = 'x'.repeat(1500);
  for (let batch = 0; batch < Number(arg); batch++) {
    await db.transaction(async () => {
      for (let i = 0; i < 500; i++) await db.run('INSERT INTO big (body) VALUES (?);', [body]);
    });
  }
}
await db.close();
