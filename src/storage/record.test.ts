// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import { RecordCodec, Value } from './record.js';

describe('RecordCodec Binary Serialization', () => {
  test('encodes and decodes diverse column types faithfully', () => {
    const input: Value[] = [
      42,
      3.14159,
      9007199254740993n,
      'Hello Antopus, zero dependencies!',
      true,
      false,
      null,
      { title: 'Engineer', tags: ['ts', 'database', 'fast'], meta: { active: true } },
      new Uint8Array([1, 2, 3, 254, 255])
    ];

    const encoded = RecordCodec.encode(input);
    const decoded = RecordCodec.decode(encoded);

    assert.strictEqual(decoded.length, input.length);
    assert.strictEqual(decoded[0], 42);
    assert.ok(Math.abs((decoded[1] as number) - 3.14159) < 0.00001);
    assert.strictEqual(decoded[2], 9007199254740993n);
    assert.strictEqual(decoded[3], 'Hello Antopus, zero dependencies!');
    assert.strictEqual(decoded[4], true);
    assert.strictEqual(decoded[5], false);
    assert.strictEqual(decoded[6], null);
    assert.deepStrictEqual(decoded[7], { title: 'Engineer', tags: ['ts', 'database', 'fast'], meta: { active: true } });
    assert.deepStrictEqual(decoded[8], new Uint8Array([1, 2, 3, 254, 255]));
  });
});
