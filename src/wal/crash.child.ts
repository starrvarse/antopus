// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for crash.test.ts: writes rows from several writers at once in 'full' sync
// mode and prints "ack <n>" once the commit of row n has returned. The parent kills it.
import { Antopus } from '../index.js';

const [file, writers] = process.argv.slice(2);
const db = new Antopus({ path: file, synchronous: 'full' });
await db.exec('CREATE TABLE IF NOT EXISTS log (n INTEGER PRIMARY KEY, writer INTEGER, body TEXT)');
process.stdout.write('ready\n');
let next = 0;
const write = async (writer: number): Promise<never> => {
  for (;;) {
    const n = ++next;
    // Two statements in one transaction: both rows or neither
    await db.transaction(async () => {
      await db.run('INSERT INTO log (n, writer, body) VALUES (?, ?, ?)', [n, writer, `row ${n}`]);
      await db.run('INSERT INTO log (n, writer, body) VALUES (?, ?, ?)', [-n, writer, `twin of ${n}`]);
    });
    process.stdout.write(`ack ${n}\n`);
  }
};
await Promise.all(Array.from({ length: Number(writers) }, (_, i) => write(i)));
