// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, EncryptionError, OrmError, t, isEncryptedValue, isPasswordHash } from '../index.js';
import { keyFilePath } from '../crypto/keys.js';

// Automatic key files go to a folder of this test run, never to the real per-user folder
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-ormenc-home-'));
process.env.ANTOPUS_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const FIELD_KEY = '5e'.repeat(32);
const DB_KEY = 'a7'.repeat(32);
const SECRET = 'ZXQ_FIELD_SECRET_5521';

const schema = {
  User: {
    id: t.id(),
    email: t.string().unique(),
    phone: t.string().encrypted({ lookup: true }).optional(),
    taxId: t.string().encrypted({ lookup: true }).unique().optional(),
    notes: t.text().encrypted().optional(),
    card: t.json<{ number: string; cvv: number }>().encrypted().optional(),
    tags: t.json<string[]>().encrypted({ lookup: true }).optional(),
    password: t.password(),
    pin: t.password().optional(),
    posts: t.hasMany('Post'),
  },
  Post: { id: t.id(), title: t.string(), secret: t.string().encrypted().default('none'), author: t.belongsTo('User') },
};

async function failure(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected the operation to fail');
}
const validation = async (promise: Promise<unknown>, pattern: RegExp) => {
  const err = await failure(promise);
  assert.ok(err instanceof OrmError && err.code === 'VALIDATION', String(err?.stack ?? err));
  assert.match(err.message, pattern);
  assert.ok(!err.message.includes(SECRET), 'a secret value in an error message');
};

describe('ORM: encrypted fields and passwords', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-ormenc-'));
    file = path.join(dir, 'app.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const open = (options: Record<string, unknown> = {}) => {
    const db = new Antopus({ path: file, fieldKey: FIELD_KEY, ...options });
    return { db, orm: db.orm(schema) };
  };

  test('reads return the plain value; the database, SQL and the file only ever hold ciphertext', async () => {
    const { db, orm } = open();
    const created = await orm.user.create({
      data: { email: 'ada@x.io', phone: `${SECRET}-phone`, taxId: 'TAX-1', notes: `${SECRET} notes`, card: { number: `${SECRET}-4111`, cvv: 123 }, tags: ['vip', SECRET], password: 'pw-one' },
    });
    assert.strictEqual(created.phone, `${SECRET}-phone`);
    assert.deepStrictEqual(created.card, { number: `${SECRET}-4111`, cvv: 123 });
    assert.deepStrictEqual(created.tags, ['vip', SECRET]);
    assert.strictEqual(created.notes, `${SECRET} notes`);

    const raw = (await db.query('SELECT * FROM User;')).rows[0];
    for (const column of ['phone', 'taxId', 'notes', 'card', 'tags']) assert.ok(isEncryptedValue(raw[column]), `${column} is stored as ${raw[column]}`);
    for (const column of ['phone__bidx', 'taxId__bidx', 'tags__bidx']) assert.match(raw[column], /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!('notes__bidx' in raw) && !('card__bidx' in raw), 'no fingerprint without lookup');
    assert.ok(!JSON.stringify(raw).includes(SECRET));
    assert.strictEqual(raw.email, 'ada@x.io', 'other fields are stored as before');

    const found = await orm.user.findMany({});
    assert.strictEqual(found[0].phone, `${SECRET}-phone`);
    assert.deepStrictEqual((await orm.user.findUnique({ where: { id: 1 }, select: { notes: true, card: true } })), { notes: `${SECRET} notes`, card: { number: `${SECRET}-4111`, cvv: 123 } });

    // Null stays null, defaults are encrypted too
    const bare = await orm.user.create({ data: { email: 'bob@x.io', password: 'pw-two' } });
    assert.strictEqual(bare.phone, null);
    assert.strictEqual(bare.card, null);
    const post = await orm.post.create({ data: { title: 'hello', authorId: bare.id } });
    assert.strictEqual(post.secret, 'none');
    assert.ok(isEncryptedValue((await db.query('SELECT secret FROM Post;')).rows[0].secret));
    // Through a relation
    const withPosts = await orm.user.findUnique({ where: { id: bare.id }, include: { posts: true } });
    assert.strictEqual(withPosts!.posts[0].secret, 'none');

    await db.close();
    assert.ok(!fs.readFileSync(file).includes(SECRET), 'the secret is in the (unencrypted) database file');
    assert.ok(fs.readFileSync(file).includes('ada@x.io'), 'this file is not encrypted as a whole: plain fields are readable');
  });

  test('the same value is stored differently on every write', async () => {
    const { db, orm } = open();
    for (let i = 0; i < 5; i++) await orm.user.create({ data: { email: `u${i}@x.io`, phone: 'same phone', notes: 'same notes', password: 'pw' } });
    await orm.user.update({ where: { id: 1 }, data: { notes: 'same notes' } });
    const rows = (await db.query('SELECT phone, notes, phone__bidx FROM User;')).rows;
    assert.strictEqual(new Set(rows.map(r => r.phone)).size, 5);
    assert.strictEqual(new Set(rows.map(r => r.notes)).size, 5);
    assert.strictEqual(new Set(rows.map(r => r.phone__bidx)).size, 1, 'the fingerprint is what makes lookup possible');
    await db.close();
  });

  test('lookup: exact-match filters work (through the fingerprint index), also after updates', async () => {
    const { db, orm } = open();
    for (let i = 0; i < 30; i++) await orm.user.create({ data: { email: `u${i}@x.io`, phone: `555-${i % 3}`, taxId: `TAX-${i}`, tags: [`group-${i % 2}`], password: 'pw' } });
    assert.strictEqual((await orm.user.findMany({ where: { phone: '555-1' } })).length, 10);
    assert.strictEqual((await orm.user.findMany({ where: { phone: { equals: '555-2' } } })).length, 10);
    assert.strictEqual(await orm.user.count({ where: { phone: '555-9' } }), 0);
    assert.strictEqual((await orm.user.findUnique({ where: { taxId: 'TAX-7' } }))!.email, 'u7@x.io');
    assert.strictEqual((await orm.user.findFirst({ where: { phone: '555-0', email: 'u3@x.io' } }))!.id, 4);
    assert.strictEqual((await orm.user.findMany({ where: { OR: [{ phone: '555-0' }, { taxId: 'TAX-1' }] } })).length, 11);
    assert.strictEqual((await orm.user.findMany({ where: { NOT: { phone: '555-0' } } })).length, 20);
    assert.strictEqual((await orm.user.findMany({ where: { tags: ['group-1'] as any } })).length, 15);
    assert.strictEqual((await orm.user.findMany({ where: { phone: null } })).length, 0);
    assert.strictEqual((await orm.user.findMany({ where: { notes: null } })).length, 30, 'empty can be asked without lookup');

    await orm.user.update({ where: { taxId: 'TAX-7' }, data: { phone: '555-moved', taxId: 'TAX-700' } });
    assert.strictEqual((await orm.user.findMany({ where: { phone: '555-1' } })).length, 9);
    assert.strictEqual((await orm.user.findMany({ where: { phone: '555-moved' } }))[0].taxId, 'TAX-700');
    assert.strictEqual(await orm.user.findUnique({ where: { taxId: 'TAX-7' } }), null);
    await orm.user.update({ where: { id: 1 }, data: { phone: null } });
    assert.strictEqual((await orm.user.findMany({ where: { phone: null } })).length, 1);
    assert.strictEqual((await db.query('SELECT phone__bidx FROM User WHERE id = 1;')).rows[0].phone__bidx, null);
    assert.deepStrictEqual(await orm.user.deleteMany({ where: { phone: '555-2' } }), { count: 10 });
    assert.strictEqual(await orm.user.count(), 20);

    // The filter is answered from the fingerprint index, not by decrypting every row
    const table = (await db.getTableSchema('User'))!;
    assert.ok(table.indexes.has('phone__bidx') && table.indexes.has('taxId__bidx'));
    assert.ok(table.indexes.get('taxId__bidx')!.isUnique);
    assert.ok(!table.indexes.has('phone') && !table.indexes.has('taxId') && !table.indexes.has('notes'));
    await db.close();
  });

  test('unique on an encrypted field is enforced, and the error does not show the value', async () => {
    const { db, orm } = open();
    await orm.user.create({ data: { email: 'a@x.io', taxId: SECRET, password: 'pw' } });
    const err = await failure(orm.user.create({ data: { email: 'b@x.io', taxId: SECRET, password: 'pw' } }));
    assert.ok(err instanceof OrmError && err.code === 'UNIQUE', String(err));
    assert.match(err.message, /User\.taxId/);
    assert.ok(!err.message.includes(SECRET) && !/[A-Za-z0-9_-]{43}/.test(err.message));
    // Two empty values do not collide
    await orm.user.create({ data: { email: 'c@x.io', password: 'pw' } });
    await orm.user.create({ data: { email: 'd@x.io', password: 'pw' } });
    assert.strictEqual(await orm.user.count(), 3);
    await db.close();
  });

  test('anything but an exact match on an encrypted field is a VALIDATION error', async () => {
    const { db, orm } = open();
    await orm.user.create({ data: { email: 'a@x.io', phone: '555', notes: 'n', password: 'pw' } });
    const where = (w: any) => orm.user.findMany({ where: w });
    for (const filter of [{ contains: SECRET }, { startsWith: SECRET }, { gt: SECRET }, { in: [SECRET] }, { not: SECRET }, { equals: SECRET, mode: 'insensitive' }]) {
      await validation(where({ phone: filter }), /User\.phone is encrypted: it can only be filtered by exact match/);
    }
    await validation(where({ notes: SECRET }), /User\.notes is encrypted without lookup/);
    await validation(where({ card: { number: SECRET, cvv: 1 } }), /User\.card is encrypted without lookup/);
    await validation(where({ OR: [{ email: 'a@x.io' }, { notes: { equals: SECRET } }] }), /without lookup/);
    await validation(orm.post.findMany({ where: { author: { notes: SECRET } } }), /without lookup/);
    await validation(where({ phone: 12345 }), /Invalid value for User\.phone: expected a string, got a value of type number/);
    await validation(orm.user.findMany({ orderBy: { phone: 'asc' } }), /User\.phone is encrypted and cannot be ordered by/);
    await validation(orm.user.findMany({ distinct: ['phone'] }), /cannot be used in distinct/);
    await validation(orm.user.findMany({ cursor: { taxId: SECRET } as any }), /cannot be used as a cursor/);
    await validation(orm.user.groupBy({ by: ['phone'], _count: true }), /cannot be grouped by/);
    await validation(orm.user.aggregate({ _max: { phone: true } }), /cannot be aggregated/);
    await validation(orm.user.create({ data: { email: 'b@x.io', phone: { secret: SECRET } as any, password: 'pw' } }), /expected a string, got a value of type object/);
    // A missing record is reported without the value that was looked for
    const err = await failure(orm.user.findUniqueOrThrow({ where: { taxId: SECRET } }));
    assert.strictEqual(err.code, 'NOT_FOUND');
    assert.ok(!err.message.includes(SECRET), err.message);
    assert.match(err.message, /\[hidden\]/);
    const err2 = await failure(orm.user.update({ where: { taxId: SECRET }, data: { phone: '1' } }));
    assert.ok(err2.code === 'NOT_FOUND' && !err2.message.includes(SECRET));
    await db.close();
  });

  test('schema mistakes are caught when the schema is declared', () => {
    const db = new Antopus(':memory:');
    const bad = (fields: Record<string, any>, pattern: RegExp) => assert.throws(() => db.orm({ M: { id: t.id(), ...fields } }), (err: any) => err instanceof OrmError && err.code === 'SCHEMA' && pattern.test(err.message));
    bad({ a: t.string().encrypted().search() }, /encrypted and cannot be searchable/);
    bad({ a: t.string().encrypted().index() }, /encrypted and cannot be indexed/);
    bad({ a: t.string().encrypted().unique() }, /\.unique\(\) needs \.encrypted\(\{ lookup: true \}\)/);
    bad({ a: t.string().encrypted({ lookup: true }), a__bidx: t.string() }, /needs the column a__bidx/);
    bad({ a: t.password().unique() }, /is a password/);
    bad({ a: t.password().search() }, /is a password/);
    bad({ a: t.password().default('x') }, /is a password/);
    for (const make of [() => t.int().encrypted(), () => t.boolean().encrypted(), () => t.date().encrypted(), () => t.bytes().encrypted(), () => t.file('b').encrypted(), () => t.id().encrypted(), () => (t.password() as any).encrypted()]) {
      assert.throws(make, /encrypted\(\) is for string, text and json fields/);
    }
  });

  test('passwords: only a hash is stored, nothing is ever returned, verifyPassword checks them', async () => {
    const { db, orm } = open();
    const created = await orm.user.create({ data: { email: 'ada@x.io', password: `${SECRET}-pw`, pin: '4321' } });
    assert.ok(!('password' in created) && !('pin' in created));
    assert.ok(!JSON.stringify(created).includes(SECRET));
    const raw = (await db.query('SELECT password, pin FROM User;')).rows[0];
    assert.ok(isPasswordHash(raw.password) && isPasswordHash(raw.pin));
    assert.ok(!raw.password.includes(SECRET));

    for (const row of [await orm.user.findFirst(), (await orm.user.findMany({ include: { posts: true } }))[0], await orm.user.update({ where: { id: 1 }, data: { email: 'ada@y.io' } })]) {
      assert.deepStrictEqual(Object.keys(row!).filter(k => k === 'password' || k === 'pin'), []);
    }
    await validation(orm.user.findMany({ select: { password: true } as any }), /is a password and is never returned/);
    await validation(orm.user.findMany({ where: { password: `${SECRET}-pw` } as any }), /is a password and cannot be used in a filter/);
    await validation(orm.user.findMany({ orderBy: { password: 'asc' } as any }), /is a password and cannot be ordered by/);
    await validation(orm.user.create({ data: { email: 'b@x.io', password: '' } }), /expected a non-empty string/);
    await validation(orm.user.create({ data: { email: 'b@x.io', password: 12345678 as any } }), /got a value of type number/);
    const missing = await failure(orm.user.create({ data: { email: 'b@x.io' } as any }));
    assert.match(missing.message, /Missing required field User\.password/);

    // This model has two password fields, so the one to check has to be named
    await validation(orm.user.verifyPassword({ id: 1 }, 'x'), /User has several password fields; name the one to check/);
    assert.strictEqual(await orm.user.verifyPassword({ email: 'ada@y.io' }, `${SECRET}-pw`, 'password'), true);
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, `${SECRET}-pw`, 'password'), true);
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, '4321', 'pin'), true);
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, '4321', 'password'), false);
    assert.strictEqual(await orm.user.verifyPassword({ email: 'ada@y.io' }, 'wrong', 'password'), false);
    assert.strictEqual(await orm.user.verifyPassword({ email: 'ada@y.io' }, '', 'password'), false);
    assert.strictEqual(await orm.user.verifyPassword({ email: 'nobody@x.io' }, `${SECRET}-pw`, 'password'), false, 'unknown user');
    await validation(orm.user.verifyPassword({ id: 1 }, 'x', 'email'), /User\.email is not a password field/);
    await validation(orm.post.verifyPassword({ id: 1 }, 'x'), /Post has no password field/);

    // Changing it
    await orm.user.update({ where: { id: 1 }, data: { password: 'new password', pin: null } });
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, `${SECRET}-pw`, 'password'), false);
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, 'new password', 'password'), true);
    assert.strictEqual(await orm.user.verifyPassword({ id: 1 }, '4321', 'pin'), false, 'a removed password matches nothing');
    await db.close();
    assert.ok(!fs.readFileSync(file).includes(SECRET));
  });

  test('a user that does not exist takes as long to refuse as a wrong password', async () => {
    // (with one password field in the model, it does not have to be named)
    const db = new Antopus(file);
    const orm = db.orm({ User: { id: t.id(), email: t.string().unique(), password: t.password() } });
    await orm.user.create({ data: { email: 'ada@x.io', password: 'pw' } });
    assert.strictEqual(await orm.user.verifyPassword({ email: 'ada@x.io' }, 'pw'), true);
    const time = async (fn: () => Promise<boolean>) => {
      const started = process.hrtime.bigint();
      assert.strictEqual(await fn(), false);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const wrong = await time(() => orm.user.verifyPassword({ email: 'ada@x.io' }, 'nope'));
    const unknown = await time(() => orm.user.verifyPassword({ email: 'ghost@x.io' }, 'nope'));
    assert.ok(unknown > wrong / 3, `unknown user answered in ${unknown}ms, wrong password in ${wrong}ms`);
    await db.close();
  });

  describe('where the field key comes from', () => {
    const seed = async (options: Record<string, unknown>) => {
      const { db, orm } = open(options);
      await orm.user.create({ data: { email: 'ada@x.io', phone: '555', notes: SECRET, password: 'pw' } });
      await db.close();
    };
    const read = async (options: Record<string, unknown>) => {
      const { db, orm } = open(options);
      try {
        return await orm.user.findMany({ where: { phone: '555' } });
      } finally {
        await db.close().catch(() => {});
      }
    };

    test('fieldKey option: the same key reads, another is WRONG_KEY, none is KEY_REQUIRED', async () => {
      await seed({});
      assert.strictEqual((await read({}))[0].notes, SECRET);
      assert.strictEqual((await read({ fieldKey: Buffer.from(FIELD_KEY, 'hex') }))[0].notes, SECRET);
      const wrong = await failure(read({ fieldKey: 'b1'.repeat(32) }));
      assert.ok(wrong instanceof EncryptionError && wrong.code === 'WRONG_KEY', String(wrong?.stack ?? wrong));
      const none = await failure(read({ fieldKey: undefined }));
      assert.ok(none instanceof EncryptionError && none.code === 'KEY_REQUIRED', String(none?.stack ?? none));
      assert.match(none.message, /pass the same fieldKey/);
      assert.strictEqual((await read({}))[0].notes, SECRET, 'failed attempts changed nothing');
    });

    test('fieldKey as a passphrase: its salt is kept with the database', async () => {
      await seed({ fieldKey: 'a field passphrase' });
      assert.strictEqual((await read({ fieldKey: 'a field passphrase' }))[0].notes, SECRET);
      assert.strictEqual((await failure(read({ fieldKey: 'another passphrase' }))).code, 'WRONG_KEY');
      const db = new Antopus(file);
      const record = JSON.parse((await db.query('SELECT value FROM _antopus_keys WHERE name = ?;', ['field-key'])).rows[0].value);
      await db.close();
      assert.strictEqual(record.source, 'option');
      assert.ok(Buffer.from(record.salt, 'base64').length === 32 && record.scrypt.logN === 15);
      assert.ok(!JSON.stringify(record).includes('passphrase'));
    });

    test('no fieldKey on an encrypted database: derived from its key, with one warning that the layers share a secret', async () => {
      const warnings: Error[] = [];
      const listen = (w: Error) => warnings.push(w);
      process.on('warning', listen);
      try {
        await seed({ fieldKey: undefined, encryptionKey: DB_KEY });
        assert.strictEqual((await read({ fieldKey: undefined, encryptionKey: DB_KEY }))[0].notes, SECRET);
        assert.strictEqual((await read({ fieldKey: undefined, encryptionKey: DB_KEY }))[0].notes, SECRET);
        await new Promise(resolve => setImmediate(resolve));
      } finally {
        process.off('warning', listen);
      }
      const shared = warnings.filter(w => (w as any).code === 'ANTOPUS_SHARED_FIELD_KEY');
      assert.strictEqual(shared.length, 1, 'once per process');
      assert.match(shared[0].message, /share one secret/);
      assert.strictEqual(shared[0].name, 'AntopusWarning');
      assert.ok(!fs.readFileSync(file).includes('ada@x.io'), 'here the whole file is encrypted too');
    });

    test('with a separate fieldKey on an encrypted database there is no warning, and the database key alone does not read the fields', async () => {
      const warnings: Error[] = [];
      const listen = (w: Error) => warnings.push(w);
      process.on('warning', listen);
      try {
        await seed({ encryptionKey: DB_KEY });
        assert.strictEqual((await read({ encryptionKey: DB_KEY }))[0].notes, SECRET);
        await new Promise(resolve => setImmediate(resolve));
      } finally {
        process.off('warning', listen);
      }
      assert.strictEqual(warnings.filter(w => (w as any).code === 'ANTOPUS_SHARED_FIELD_KEY').length, 0);
      assert.strictEqual((await failure(read({ encryptionKey: DB_KEY, fieldKey: undefined }))).code, 'KEY_REQUIRED');
      // The stored ciphertext is there for anyone with the database key, the value is not
      const db = new Antopus({ path: file, encryptionKey: DB_KEY });
      const raw = (await db.query('SELECT notes FROM User;')).rows[0].notes;
      await db.close();
      assert.ok(isEncryptedValue(raw) && !raw.includes(SECRET));
    });

    test('no key at all on a plain database: an automatic key file under the data folder', async () => {
      await seed({ fieldKey: undefined });
      const db = new Antopus(file);
      const record = JSON.parse((await db.query('SELECT value FROM _antopus_keys WHERE name = ?;', ['field-key'])).rows[0].value);
      await db.close();
      assert.strictEqual(record.source, 'file');
      const keyFile = keyFilePath(record.id);
      assert.ok(keyFile.startsWith(home) && fs.existsSync(keyFile));
      assert.strictEqual((await read({ fieldKey: undefined }))[0].notes, SECRET);
      assert.ok(!fs.readFileSync(file).includes(SECRET));

      // Without the key file (the database copied to another machine) the fields are closed
      const saved = fs.readFileSync(keyFile, 'utf8');
      fs.rmSync(keyFile);
      const err = await failure(read({ fieldKey: undefined }));
      assert.strictEqual(err.code, 'KEY_REQUIRED');
      assert.ok(err.message.includes(keyFile));
      // ...unless the key is passed by hand
      assert.strictEqual((await read({ fieldKey: saved.trim().split(':')[1] }))[0].notes, SECRET);
    });

    test('rekey, compact and decrypt keep fields readable when their key came from the database key', async () => {
      await seed({ fieldKey: undefined, encryptionKey: DB_KEY });
      let db = new Antopus({ path: file, encryptionKey: DB_KEY });
      await db.rekey('a new passphrase');
      await db.close();
      assert.strictEqual((await read({ fieldKey: undefined, encryptionKey: 'a new passphrase' }))[0].notes, SECRET);

      await Antopus.compact(file, { encryptionKey: 'a new passphrase' });
      assert.strictEqual((await read({ fieldKey: undefined, encryptionKey: 'a new passphrase' }))[0].notes, SECRET);

      await Antopus.decrypt(file, 'a new passphrase');
      // The whole-file layer is gone; the field layer is still there, its key now in a key file
      assert.ok(!fs.readFileSync(file).includes(SECRET));
      assert.ok(fs.readFileSync(file).includes('ada@x.io'));
      assert.strictEqual((await read({ fieldKey: undefined }))[0].notes, SECRET);
      db = new Antopus(file);
      const record = JSON.parse((await db.query('SELECT value FROM _antopus_keys WHERE name = ?;', ['field-key'])).rows[0].value);
      await db.close();
      assert.strictEqual(record.source, 'file');

      // And encrypting the file again changes nothing for the fields
      await Antopus.encrypt(file, DB_KEY);
      assert.strictEqual((await read({ fieldKey: undefined, encryptionKey: DB_KEY }))[0].notes, SECRET);
    });

    test(':memory: databases encrypt fields too (with a key that lives as long as the process)', async () => {
      const db = new Antopus(':memory:');
      const orm = db.orm(schema);
      await orm.user.create({ data: { email: 'ada@x.io', phone: '555', notes: SECRET, password: 'pw' } });
      assert.strictEqual((await orm.user.findMany({ where: { phone: '555' } }))[0].notes, SECRET);
      assert.ok(isEncryptedValue((await db.query('SELECT notes FROM User;')).rows[0].notes));
      await db.close();
    });
  });

  test('a stored value that was changed, or swapped between columns or rows\' columns, is TAMPERED on read', async () => {
    const { db, orm } = open();
    await orm.user.create({ data: { email: 'a@x.io', phone: '555', notes: SECRET, password: 'pw' } });
    const raw = (await db.query('SELECT phone, notes FROM User;')).rows[0];
    // The ciphertext of one column put into another
    await db.run('UPDATE User SET notes = ? WHERE id = 1;', [raw.phone]);
    let err = await failure(orm.user.findMany());
    assert.ok(err instanceof EncryptionError && err.code === 'TAMPERED', String(err));
    assert.match(err.message, /User\.notes/);
    // Plain text written around the ORM is not taken for a value
    await db.run('UPDATE User SET notes = ? WHERE id = 1;', ['planted plain text']);
    err = await failure(orm.user.findMany());
    assert.strictEqual(err.code, 'TAMPERED');
    assert.ok(!err.message.includes('planted'));
    await db.run('UPDATE User SET notes = ? WHERE id = 1;', [raw.notes]);
    assert.strictEqual((await orm.user.findMany())[0].notes, SECRET);
    await db.close();
  });

  test('adding lookup to a field that already has values gives the old values their fingerprint', async () => {
    let db = new Antopus({ path: file, fieldKey: FIELD_KEY });
    const before = db.orm({ Doc: { id: t.id(), owner: t.string().encrypted(), kind: t.string() } });
    for (let i = 0; i < 6; i++) await before.doc.create({ data: { owner: `owner-${i % 2}`, kind: 'k' } });
    await db.close();
    db = new Antopus({ path: file, fieldKey: FIELD_KEY });
    const now = db.orm({ Doc: { id: t.id(), owner: t.string().encrypted({ lookup: true }), kind: t.string(), stamp: t.string().encrypted().default('fresh') } });
    assert.strictEqual((await now.doc.findMany({ where: { owner: 'owner-1' } })).length, 3);
    assert.strictEqual((await now.doc.findFirst())!.stamp, 'fresh', 'a new encrypted field with a default is filled in, encrypted');
    assert.ok(isEncryptedValue((await db.query('SELECT stamp FROM Doc;')).rows[0].stamp));
    await db.close();
  });

  test('transactions roll back encrypted writes like any other', async () => {
    const { db, orm } = open();
    await orm.user.create({ data: { email: 'a@x.io', phone: '555', password: 'pw' } });
    await assert.rejects(
      orm.$transaction(async tx => {
        await tx.user.update({ where: { id: 1 }, data: { phone: '777' } });
        await tx.user.create({ data: { email: 'b@x.io', phone: '888', password: 'pw' } });
        throw new Error('undo');
      })
    );
    assert.strictEqual((await orm.user.findMany({ where: { phone: '555' } })).length, 1);
    assert.strictEqual(await orm.user.count({ where: { phone: '777' } }), 0);
    assert.strictEqual(await orm.user.count(), 1);
    await db.close();
  });
});
