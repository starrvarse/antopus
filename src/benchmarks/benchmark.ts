// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { Antopus } from '../index.js';

async function runBenchmark() {
  console.log(`
============================================================
⚡ Antopus High-Performance Benchmark Suite
============================================================
`);

  const db = new Antopus(':memory:');

  await db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE,
      age INT,
      profile JSON
    );
  `);

  const N = 10_000;
  console.log(`🚀 Benchmark 1: Inserting ${N.toLocaleString()} Relational Rows...`);
  const t0 = performance.now();
  for (let i = 1; i <= N; i++) {
    await db.run('INSERT INTO users (name, email, age, profile) VALUES (?, ?, ?, ?);', [
      `User_${i}`,
      `user_${i}@example.com`,
      20 + (i % 50),
      { role: i % 10 === 0 ? 'admin' : 'member', score: i * 2.5 }
    ]);
  }
  const t1 = performance.now();
  const insertDuration = t1 - t0;
  const insertOps = Math.round((N / insertDuration) * 1000);
  const insertLatencyUs = ((insertDuration / N) * 1000).toFixed(2);
  console.log(`  ⏱️  Total Time: ${insertDuration.toFixed(2)} ms`);
  console.log(`  ⚡ Throughput: ${insertOps.toLocaleString()} inserts/sec`);
  console.log(`  🎯 Avg Latency: ${insertLatencyUs} µs per insert\n`);

  console.log(`🔍 Benchmark 2: ${N.toLocaleString()} Primary Key Point Lookups...`);
  const t2 = performance.now();
  for (let i = 1; i <= N; i++) {
    await db.query('SELECT * FROM users WHERE id = ?;', [i]);
  }
  const t3 = performance.now();
  const readDuration = t3 - t2;
  const readOps = Math.round((N / readDuration) * 1000);
  const readLatencyUs = ((readDuration / N) * 1000).toFixed(2);
  console.log(`  ⏱️  Total Time: ${readDuration.toFixed(2)} ms`);
  console.log(`  ⚡ Throughput: ${readOps.toLocaleString()} queries/sec`);
  console.log(`  🎯 Avg Latency: ${readLatencyUs} µs per point lookup\n`);

  console.log(`📦 Benchmark 3: Document Store (5,000 JSON Document Inserts & Finds)...`);
  const docs = db.collection('orders');
  const DOC_N = 5_000;
  const t4 = performance.now();
  for (let i = 1; i <= DOC_N; i++) {
    await docs.insert({
      orderId: i,
      customer: `Cust_${i % 100}`,
      total: (i * 1.5) % 500,
      items: [{ sku: `item_${i % 20}`, qty: (i % 3) + 1 }]
    });
  }
  const t5 = performance.now();
  const docInsertDuration = t5 - t4;
  console.log(`  ⏱️  Total Time: ${docInsertDuration.toFixed(2)} ms`);
  console.log(`  ⚡ Throughput: ${Math.round((DOC_N / docInsertDuration) * 1000).toLocaleString()} docs/sec\n`);

  console.log(`⚡ Benchmark 4: Complex SQL with json_extract & Filter Pushdown...`);
  const t6 = performance.now();
  const result = await db.query(
    "SELECT id, name, age FROM users WHERE json_extract(profile, '$.role') = ? AND age > ? LIMIT 10;",
    ['admin', 30]
  );
  const t7 = performance.now();
  console.log(`  ⏱️  Query Time: ${(t7 - t6).toFixed(3)} ms`);
  console.log(`  📊 Results Count: ${result.rows.length}`);
  console.log(`  Sample Row: ${JSON.stringify(result.rows[0])}\n`);

  await db.close();
  console.log(`============================================================`);
  console.log(`✅ Benchmark Finished Successfully!`);
  console.log(`============================================================\n`);
}

runBenchmark().catch(console.error);
