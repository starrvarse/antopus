// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import { SQLParser } from './sql.js';

describe('SQL Parser', () => {
  const parser = new SQLParser();

  test('parses CREATE TABLE with constraints', () => {
    const ast = parser.parse(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        profile JSON
      );
    `);

    assert.strictEqual(ast.type, 'CREATE_TABLE');
    if (ast.type === 'CREATE_TABLE') {
      assert.strictEqual(ast.tableName, 'users');
      assert.strictEqual(ast.ifNotExists, true);
      assert.strictEqual(ast.columns.length, 4);
      assert.strictEqual(ast.columns[0].isPrimaryKey, true);
      assert.strictEqual(ast.columns[0].isAutoIncrement, true);
      assert.strictEqual(ast.columns[1].isNotNull, true);
      assert.strictEqual(ast.columns[2].isUnique, true);
    }
  });

  test('parses INSERT with parameter bindings', () => {
    const ast = parser.parse(`
      INSERT INTO users (name, email, profile) VALUES (?, ?, ?);
    `);

    assert.strictEqual(ast.type, 'INSERT');
    if (ast.type === 'INSERT') {
      assert.strictEqual(ast.tableName, 'users');
      assert.deepStrictEqual(ast.columns, ['name', 'email', 'profile']);
      assert.deepStrictEqual(ast.values, [['?', '?', '?']]);
    }
  });

  test('parses SELECT with WHERE, json_extract, ORDER BY and LIMIT', () => {
    const ast = parser.parse(`
      SELECT id, name FROM users 
      WHERE json_extract(profile, '$.role') = 'admin' AND id > 10
      ORDER BY id DESC
      LIMIT 25 OFFSET 50;
    `);

    assert.strictEqual(ast.type, 'SELECT');
    if (ast.type === 'SELECT') {
      assert.strictEqual(ast.tableName, 'users');
      assert.deepStrictEqual(ast.columns, ['id', 'name']);
      assert.strictEqual(ast.where?.length, 2);
      assert.strictEqual(ast.where?.[0].isJsonExtract, true);
      assert.strictEqual(ast.where?.[0].jsonPath, '$.role');
      assert.strictEqual(ast.where?.[0].value, 'admin');
      assert.strictEqual(ast.orderBy?.column, 'id');
      assert.strictEqual(ast.orderBy?.direction, 'DESC');
      assert.strictEqual(ast.limit, 25);
      assert.strictEqual(ast.offset, 50);
    }
  });
});
