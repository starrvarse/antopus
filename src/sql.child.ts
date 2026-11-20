// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
// Helper process for the SQL tests: opens the database, runs the statements given as a JSON
// list and prints the rows of the last one.
import { Antopus } from './index.js';

const [file, json] = process.argv.slice(2);
const db = new Antopus(file);
let rows: unknown[] = [];
for (const sql of JSON.parse(json) as string[]) rows = (await db.query(sql)).rows;
await db.close();
process.stdout.write(JSON.stringify(rows));
