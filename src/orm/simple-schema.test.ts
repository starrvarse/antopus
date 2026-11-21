// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { antopus, t, Field, Relation, OrmError } from '../index.js';
import { parseFieldString, parseSimpleSchema } from './simple-schema.js';

function field(text: string, name = 'f') {
  const parsed = parseFieldString('M', name, text);
  assert.ok('field' in parsed, `${text} should be a field`);
  return (parsed as { field: any }).field;
}

function schemaError(fn: () => unknown, ...parts: (string | RegExp)[]) {
  assert.throws(fn, (err: any) => {
    assert.ok(err instanceof OrmError, `expected an OrmError, got ${err}`);
    assert.strictEqual(err.code, 'SCHEMA');
    for (const p of parts) assert.match(err.message, typeof p === 'string' ? new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : p);
    return true;
  });
}

describe('Schema strings: types', () => {
  test('every type word maps to its kind', () => {
    const kinds: Record<string, string> = {
      string: 'string', text: 'text', int: 'int', float: 'float', number: 'float', bool: 'boolean', boolean: 'boolean',
      date: 'date', json: 'json', bytes: 'bytes', password: 'password',
    };
    for (const [word, kind] of Object.entries(kinds)) {
      const f = field(word);
      assert.strictEqual(f.kind, kind, word);
      assert.strictEqual(f.optional, false);
      assert.strictEqual(f.hasDefault, false);
    }
    const file = field('file(avatars)');
    assert.strictEqual(file.kind, 'file');
    assert.strictEqual(file.bucket, 'avatars');
  });

  test('uuid: the id switches to UUIDs; another uuid field is text with a random UUID', () => {
    assert.strictEqual(field('uuid', 'id').kind, 'uuid');
    assert.strictEqual(field('id', 'id').kind, 'id');
    assert.strictEqual(field('int', 'id').kind, 'id');
    const other = field('uuid', 'ref');
    assert.strictEqual(other.kind, 'string');
    assert.strictEqual(other.hasDefault, true);
    assert.match(other.default(), /^[0-9a-f-]{36}$/);
    assert.ok(other.validate.regex.test('123e4567-e89b-12d3-a456-426614174000'));
    schemaError(() => field('string', 'id'), "M.id: id must be 'id'");
    schemaError(() => field('uuid?', 'id'), 'M.id', 'takes no');
    schemaError(() => field('id', 'other'), 'only for the field named id');
  });

  test('? makes a field optional; = gives a default', () => {
    assert.strictEqual(field('string?').optional, true);
    const views = field('int = 0');
    assert.deepStrictEqual([views.hasDefault, views.default], [true, 0]);
    assert.strictEqual(field('int=7').default, 7);
    assert.strictEqual(field('number = -1.5').default, -1.5);
    assert.strictEqual(field('bool = true').default, true);
    assert.strictEqual(field('boolean = false').default, false);
    assert.strictEqual(field('date = now').default, 'now');
    assert.strictEqual(field('date = 2026-01-02T00:00:00Z').default.getTime(), Date.UTC(2026, 0, 2));
    assert.deepStrictEqual(field('json = {"a": [1, 2]}').default, { a: [1, 2] });
    assert.strictEqual(field('string = hello world').default, 'hello world');
    assert.strictEqual(field('string = "quoted = text"').default, 'quoted = text');
    assert.strictEqual(field("text = 'x'").default, 'x');
    assert.strictEqual(field('int? = null').default, null);
    const both = field('int? = 3');
    assert.deepStrictEqual([both.optional, both.default], [true, 3]);
  });

  test('enums, with any spacing, optional and with a default', () => {
    const role = field('admin | member = member');
    assert.deepStrictEqual([role.kind, role.values, role.default], ['enum', ['admin', 'member'], 'member']);
    assert.deepStrictEqual(field('a|b |c| d').values, ['a', 'b', 'c', 'd']);
    const opt = field('low | high?');
    assert.deepStrictEqual([opt.values, opt.optional], [['low', 'high'], true]);
    assert.strictEqual(field('a | b unique').unique, true);
    schemaError(() => field('a | b = c'), 'M.f', 'the default "c" is not one of a, b');
    schemaError(() => field('a | a'), 'listed twice');
    schemaError(() => field('a | '), 'cannot end with "|"');
    schemaError(() => field('a || b'), '"||"');
    schemaError(() => field('a | b$'), '"b$" is not a valid enum value');
  });

  test('modifiers', () => {
    const f = field('string unique index');
    assert.deepStrictEqual([f.unique, f.index], [true, true]);
    assert.deepStrictEqual(field('text search').search, { type: 'text' });
    const e = field('text embed');
    assert.deepStrictEqual([e.embed, e.search], [true, { type: 'text' }]);
    assert.deepStrictEqual(field('string encrypted').encrypted, { lookup: false });
    assert.deepStrictEqual(field('string? encrypted lookup unique').encrypted, { lookup: true });
    assert.deepStrictEqual(field('json encrypted').encrypted, { lookup: false });
  });

  test('validation keywords', () => {
    const v = field('string min(2) max(10) email').validate;
    assert.deepStrictEqual([v.min, v.max, v.email], [2, 10, true]);
    assert.strictEqual(field('string url').validate.url, true);
    assert.deepStrictEqual([field('int min(-5)').validate.min, field('float max(1.5)').validate.max], [-5, 1.5]);
    const r = field('string regex(/^[a-z ]+$/i) unique = abc');
    assert.strictEqual(r.validate.regex.source, '^[a-z ]+$');
    assert.strictEqual(r.validate.regex.flags, 'i');
    assert.deepStrictEqual([r.unique, r.default], [true, 'abc']);
    // A regex may hold spaces, ")", "=" and "/"
    const tricky = field('string regex(/^(a|b) = \\/x\\/$/)');
    assert.ok(tricky.validate.regex.test('a = /x/'));
    assert.strictEqual(field('password min(8)').validate.min, 8);
  });

  test('bad strings name the model, the field and the part not understood', () => {
    schemaError(() => field('string uniqe'), 'M.f', '"uniqe" is not understood');
    schemaError(() => field('strng!'), 'M.f', '"strng!" is not a type');
    schemaError(() => field(''), 'M.f', 'the type is missing');
    schemaError(() => field('int = abc'), 'M.f', 'not a whole number');
    schemaError(() => field('float = x'), 'not a number');
    schemaError(() => field('bool = yes'), 'true or false');
    schemaError(() => field('date = someday'), 'not a date');
    schemaError(() => field('json = {bad'), 'must be JSON');
    schemaError(() => field('int ='), '"=" needs a default value');
    schemaError(() => field('int = null'), '"= null" needs an optional field');
    schemaError(() => field('password = x'), 'cannot have a default');
    schemaError(() => field('bytes = x'), 'cannot have a default');
    schemaError(() => field('json unique'), 'cannot be unique');
    schemaError(() => field('password index'), 'cannot be indexed');
    schemaError(() => field('int search'), 'can be searched');
    schemaError(() => field('int embed'), 'can be embedded');
    schemaError(() => field('string lookup'), '"lookup" goes with "encrypted"');
    schemaError(() => field('int encrypted'), 'can be encrypted');
    schemaError(() => field('int email'), 'email, url and regex');
    schemaError(() => field('bool min(1)'), 'min and max');
    schemaError(() => field('string min(5) max(2)'), 'min(5) is above max(2)');
    schemaError(() => field('string min(3) = ab'), 'does not pass');
    schemaError(() => field('string regex(/a/g)'), 'regex flags');
    schemaError(() => field('string regex(/[/)'), 'does not compile');
    schemaError(() => field('string regex(/abc'), 'not closed');
    schemaError(() => field('string regex(abc)'), 'between slashes');
    schemaError(() => field('file'), 'needs a storage bucket');
    schemaError(() => field('file(no space)'), 'not a valid bucket name');
    schemaError(() => field('int(3)'), 'takes no');
    schemaError(() => field('string[]'), 'only models can be lists');
    schemaError(() => field('string (x'), '"(" is not closed');
    schemaError(() => field('string x)'), '")" without "("');
    schemaError(() => field('string ' + 'x'.repeat(1000)), 'longer than');
  });
});

describe('Schema strings: relations', () => {
  const rel = (text: string) => {
    const parsed = parseFieldString('M', 'r', text);
    assert.ok('relation' in parsed);
    return (parsed as { relation: any }).relation;
  };

  test('belongs-to, optional, lists and (by field)', () => {
    assert.deepStrictEqual(rel('User'), { target: 'User', list: false, optional: false });
    assert.deepStrictEqual(rel('User?'), { target: 'User', list: false, optional: true });
    assert.deepStrictEqual(rel('Post[]'), { target: 'Post', list: true, optional: false });
    assert.deepStrictEqual(rel('Post[](by editor)'), { target: 'Post', list: true, optional: false, by: 'editor' });
    assert.deepStrictEqual(rel('Post[]( by  editor )'), { target: 'Post', list: true, optional: false, by: 'editor' });
    schemaError(() => rel('Post[]?'), 'always optional');
    schemaError(() => rel('Post(by x)[]'), 'after the list brackets');
    schemaError(() => rel('Post[](editor)'), 'write (by fieldName)');
    schemaError(() => rel('User unique'), 'relations take no modifiers');
    schemaError(() => rel('User = 1'), 'cannot have a default');
  });

  test('a list pairs with a belongs-to (has many) or with a list (many-to-many)', () => {
    const { schema } = parseSimpleSchema({
      User: { posts: 'Post[]', groups: 'Group[]' },
      Post: { author: 'User', tags: 'Tag[]' },
      Tag: { label: 'string unique' },
      Group: { members: 'User[]' },
    });
    const kind = (m: string, f: string) => (schema[m][f] as Relation<any, any, any>).config;
    assert.deepStrictEqual([kind('User', 'posts').kind, kind('User', 'posts').by], ['hasMany', 'author']);
    assert.deepStrictEqual([kind('Post', 'author').kind, kind('Post', 'author').optional], ['belongsTo', false]);
    assert.deepStrictEqual([kind('User', 'groups').kind, kind('User', 'groups').by], ['manyToMany', 'members']);
    assert.deepStrictEqual([kind('Group', 'members').kind, kind('Group', 'members').by], ['manyToMany', 'groups']);
    // No relation back: a one-sided many-to-many
    assert.deepStrictEqual([kind('Post', 'tags').kind, kind('Post', 'tags').by], ['manyToMany', undefined]);
  });

  test('two relations to the same model are told apart with (by field)', () => {
    const ambiguous = { User: { posts: 'Post[]' }, Post: { author: 'User', editor: 'User?' } };
    schemaError(() => parseSimpleSchema(ambiguous), 'User.posts', 'several relations back to User (author, editor)', "'Post[](by author)'");
    const { schema } = parseSimpleSchema({ User: { written: 'Post[](by author)', edited: 'Post[](by editor)' }, Post: { author: 'User', editor: 'User?' } });
    assert.strictEqual((schema.User.written as Relation<any, any, any>).config.by, 'author');
    assert.strictEqual((schema.User.edited as Relation<any, any, any>).config.by, 'editor');
    schemaError(() => parseSimpleSchema({ User: { posts: 'Post[](by writer)' }, Post: { author: 'User' } }), 'User.posts', 'no relation "writer" back to User');
    // A self-relation pairs two lists (followers / following)
    const self = parseSimpleSchema({ User: { followers: 'User[]', following: 'User[]' } }).schema;
    assert.strictEqual((self.User.followers as Relation<any, any, any>).config.by, 'following');
  });

  test('unknown models are reported', () => {
    schemaError(() => parseSimpleSchema({ Post: { author: 'Usr' } }), 'Post.author', '"Usr" is not a type or a model');
    schemaError(() => parseSimpleSchema({ Post: { tags: 'Tagz[]' } }), 'Post.tags', '"Tagz"');
  });
});

describe('Schema strings: models', () => {
  test('id, createdAt and updatedAt are added unless the model has them', () => {
    const { schema } = parseSimpleSchema({ A: { name: 'string' }, B: { id: 'uuid', createdAt: 'date?', updatedAt: 'date?' }, C: { key: t.uuid() } });
    assert.deepStrictEqual(Object.keys(schema.A), ['id', 'name', 'createdAt', 'updatedAt']);
    assert.strictEqual((schema.A.id as Field<any>).config.kind, 'id');
    assert.strictEqual((schema.A.updatedAt as Field<any>).config.updatedAt, true);
    assert.strictEqual((schema.B.id as Field<any>).config.kind, 'uuid');
    assert.strictEqual((schema.B.createdAt as Field<any>).config.optional, true);
    // A t.uuid() under another name is the primary key: no id is added
    assert.deepStrictEqual(Object.keys(schema.C), ['key', 'createdAt', 'updatedAt']);
  });

  test('$softDelete, $history and $ttl', () => {
    const { schema, options } = parseSimpleSchema({
      A: { name: 'string', $softDelete: true, $history: true },
      B: { $ttl: 'expiresAt' },
      C: { until: 'date', $ttl: 'until' },
    });
    assert.deepStrictEqual(options.A, { softDelete: true, history: true });
    assert.deepStrictEqual(options.B, { ttl: 'expiresAt' });
    const deletedAt = (schema.A.deletedAt as Field<any>).config;
    assert.deepStrictEqual([deletedAt.kind, deletedAt.optional, deletedAt.index], ['date', true, true]);
    assert.strictEqual((schema.B.expiresAt as Field<any>).config.index, true);
    assert.strictEqual((schema.C.until as Field<any>).config.index, true);
    schemaError(() => parseSimpleSchema({ A: { $softDelete: 'yes' } }), 'A.$softDelete must be true or false');
    schemaError(() => parseSimpleSchema({ A: { $ttl: 5 } }), 'A.$ttl must name a date field');
    schemaError(() => parseSimpleSchema({ A: { until: 'string', $ttl: 'until' } }), 'must be a date field');
    schemaError(() => parseSimpleSchema({ A: { $cache: true } }), 'A: "$cache" is not a model option');
  });

  test('reserved and invalid names', () => {
    for (const name of ['Graph', 'kv', 'Sql', 'exec', 'Query', 'Watch', 'backup', 'As', 'about', 'Check', 'close', 'Storage', 'Search', 'ask', 'AI', 'Ready']) {
      if (name === 'AI') continue; // aI is not reserved (the first letter is lower-cased only)
      schemaError(() => parseSimpleSchema({ [name]: {} }), `"${name}" cannot be a model name`);
    }
    schemaError(() => parseSimpleSchema({ Ai: {} }), 'db.ai is taken');
    schemaError(() => parseSimpleSchema({ $Model: {} }), 'names starting with $ are reserved');
    schemaError(() => parseSimpleSchema({ 'Bad-Name': {} }), 'Invalid model name "Bad-Name"');
    schemaError(() => parseSimpleSchema({ string: {} }), 'it is a type word');
    schemaError(() => parseSimpleSchema({ User: {}, user: {} }), 'would both be db.user');
    schemaError(() => parseSimpleSchema({ User: { or: 'string' } }), 'User.or', 'filter word');
    schemaError(() => parseSimpleSchema({ User: { 'my-field': 'string' } }), 'Invalid field name "User.my-field"');
    schemaError(() => parseSimpleSchema({ User: { n: 5 } }), 'User.n must be a schema string');
    schemaError(() => parseSimpleSchema({ User: 'string' }), 'Model User must be an object');
    schemaError(() => parseSimpleSchema('User'), 'The schema must be an object');
  });

  test('t.* fields and relations mix with strings', () => {
    const { schema } = parseSimpleSchema({
      User: { name: t.string().unique(), posts: t.hasMany('Post') },
      Post: { title: 'string', author: t.belongsTo('User', { onDelete: 'cascade' }), extra: 'User[]' },
    });
    assert.ok(schema.User.name instanceof Field);
    assert.strictEqual((schema.Post.author as Relation<any, any, any>).config.onDelete, 'cascade');
    // Post.extra pairs with nothing on User that is a list or belongs-to back... User.posts is t.hasMany: one-sided list
    assert.strictEqual((schema.Post.extra as Relation<any, any, any>).config.kind, 'manyToMany');
  });

  test('embed is recorded on the field and implies search', async () => {
    const db = antopus(':memory:', { Doc: { body: 'text embed' } });
    await db.ready;
    const results = await db.doc.search('anything');
    assert.deepStrictEqual(results, []);
    const parsed = parseSimpleSchema({ Doc: { body: 'text embed' } });
    const body = (parsed.schema.Doc.body as Field<any>).config;
    assert.deepStrictEqual([body.embed, body.search?.type], [true, 'text']);
    await db.close();
  });
});
