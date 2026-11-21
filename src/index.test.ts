// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import { Antopus } from './index.js';

describe('Antopus End-to-End Suite', () => {
  test('Relational SQL: tables, inserts, point lookups, updates and json_extract', async () => {
    const db = new Antopus(':memory:');

    await db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        profile JSON
      );
    `);

    // Insert records
    const res1 = await db.run(
      'INSERT INTO users (name, email, profile) VALUES (?, ?, ?);',
      ['Alice', 'alice@corp.com', { role: 'admin', age: 32 }]
    );
    assert.strictEqual(res1.insertId, 1);

    const res2 = await db.run(
      'INSERT INTO users (name, email, profile) VALUES (?, ?, ?);',
      ['Bob', 'bob@corp.com', { role: 'developer', age: 25 }]
    );
    assert.strictEqual(res2.insertId, 2);

    // Point lookup by PK
    const aliceLookup = await db.query('SELECT * FROM users WHERE id = ?;', [1]);
    assert.strictEqual(aliceLookup.rows.length, 1);
    assert.strictEqual(aliceLookup.rows[0].name, 'Alice');
    assert.deepStrictEqual(aliceLookup.rows[0].profile, { role: 'admin', age: 32 });

    // Filter using json_extract
    const admins = await db.query("SELECT * FROM users WHERE json_extract(profile, '$.role') = ?;", ['admin']);
    assert.strictEqual(admins.rows.length, 1);
    assert.strictEqual(admins.rows[0].name, 'Alice');

    // Update
    await db.run('UPDATE users SET name = ? WHERE id = ?;', ['Alice Smith', 1]);
    const updated = await db.query('SELECT name FROM users WHERE id = ?;', [1]);
    assert.strictEqual(updated.rows[0].name, 'Alice Smith');

    // Enforce Zero Duplicates (Unique Email)
    await assert.rejects(
      async () => {
        await db.run('INSERT INTO users (name, email) VALUES (?, ?);', ['Imposter', 'bob@corp.com']);
      },
      /Unique constraint violation/
    );

    await db.close();
  });

  test('Row-Level Security (RLS): isolates tenant rows automatically', async () => {
    const db = new Antopus(':memory:');

    await db.exec(`
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        tenant_id TEXT NOT NULL
      );
    `);

    // Define RLS Policy: Users can only see/modify their own tenant's data
    db.policy('projects', {
      name: 'tenant_isolation',
      for: ['SELECT', 'UPDATE', 'DELETE'],
      using: (context, row) => !context || context.role === 'admin' || row.tenant_id === context.tenantId
    });

    // Seed data across two tenants
    await db.run('INSERT INTO projects (title, tenant_id) VALUES (?, ?);', ['Project Alpha', 'tenant_1']);
    await db.run('INSERT INTO projects (title, tenant_id) VALUES (?, ?);', ['Project Beta', 'tenant_1']);
    await db.run('INSERT INTO projects (title, tenant_id) VALUES (?, ?);', ['Project Secret', 'tenant_2']);

    // Admin without context (sees all or unrestricted)
    const all = await db.query('SELECT * FROM projects;');
    assert.strictEqual(all.rows.length, 3);

    // Tenant 1 Scoped DB
    const tenant1Db = db.as({ tenantId: 'tenant_1' });
    const tenant1Projects = await tenant1Db.query('SELECT * FROM projects;');
    assert.strictEqual(tenant1Projects.rows.length, 2);
    assert.strictEqual(tenant1Projects.rows[0].title, 'Project Alpha');
    assert.strictEqual(tenant1Projects.rows[1].title, 'Project Beta');

    // Tenant 2 Scoped DB
    const tenant2Db = db.as({ tenantId: 'tenant_2' });
    const tenant2Projects = await tenant2Db.query('SELECT * FROM projects;');
    assert.strictEqual(tenant2Projects.rows.length, 1);
    assert.strictEqual(tenant2Projects.rows[0].title, 'Project Secret');

    await db.close();
  });

  test('Document / Object-Store API: CRUD with JSON nesting & queries', async () => {
    const db = new Antopus(':memory:');
    const orders = db.collection('orders');

    // Insert documents
    const doc1 = await orders.insert({
      customer: 'Charlie',
      total: 89.99,
      tags: ['electronics', 'gadgets'],
      shipping: { city: 'Tokyo', status: 'shipped' }
    });
    assert.ok(doc1._id);

    await orders.insert({
      customer: 'Dave',
      total: 199.50,
      tags: ['furniture'],
      shipping: { city: 'London', status: 'pending' }
    });

    // Query by ID in O(1)
    const fetched = await orders.findById(doc1._id);
    assert.deepStrictEqual(fetched?.customer, 'Charlie');
    assert.deepStrictEqual(fetched?.shipping.city, 'Tokyo');

    // Query with filter
    const pendingOrders = await orders.find({ 'shipping.status': 'pending' });
    assert.strictEqual(pendingOrders.length, 1);
    assert.strictEqual(pendingOrders[0].customer, 'Dave');

    // Comparison operators
    const expensiveOrders = await orders.find({ total: { $gt: 100 } });
    assert.strictEqual(expensiveOrders.length, 1);
    assert.strictEqual(expensiveOrders[0].customer, 'Dave');

    // Count
    assert.strictEqual(await orders.count(), 2);

    // Delete
    const deleted = await orders.delete({ customer: 'Charlie' });
    assert.strictEqual(deleted, 1);
    assert.strictEqual(await orders.count(), 1);

    await db.close();
  });
});
