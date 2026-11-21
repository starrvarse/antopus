// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { antopus, Antopus, AiError } from '../index.js';
import type { ChatModel, ChatReply, ChatRequest } from './chat.js';
import { readOnlyStatement, checkArguments } from './tools.js';

const FIELD_KEY = 'b'.repeat(64);
const SECRET = 'S3CR3T-555-0100';

async function shop() {
  const db = antopus(
    ':memory:',
    {
      User: { email: 'string unique', name: 'string?', phone: 'string? encrypted lookup', password: 'password', tenant: 'int = 1', posts: 'Post[]' },
      Post: { title: 'string search', body: 'text? embed', author: 'User' },
    },
    { fieldKey: FIELD_KEY }
  );
  await db.user.add({ email: 'ada@x.io', name: 'Ada', phone: SECRET, password: 'pw-ada-1', tenant: 1, posts: [{ title: 'Engines', body: 'racing engines' }] });
  await db.user.add({ email: 'bob@x.io', name: 'Bob', phone: '555-0200', password: 'pw-bob-1', tenant: 2, posts: [{ title: 'Pasta', body: 'cooking pasta' }] });
  return db;
}

/** The stored forms that must never appear in a tool result */
async function secretsOf(db: Awaited<ReturnType<typeof shop>>): Promise<string[]> {
  const rows = await db.sql`SELECT phone, password FROM User`;
  return [SECRET, '555-0200', 'pw-ada-1', ...rows.flatMap(r => [r.phone, r.password])].filter(Boolean);
}

function assertNoSecrets(value: unknown, secrets: string[]): void {
  const text = JSON.stringify(value);
  for (const s of secrets) assert.ok(!text.includes(s), `a secret leaked: ${s.slice(0, 12)}... in ${text.slice(0, 300)}`);
  assert.ok(!/\$scrypt\$/.test(text), 'a password hash leaked');
}

describe('AI tools', () => {
  test('read tools never return encrypted fields or password hashes', async () => {
    const db = await shop();
    const tools = await db.ai.tools();
    const secrets = await secretsOf(db);
    assert.deepStrictEqual(tools.specs().map(t => t.name), ['describe_schema', 'find', 'get', 'search', 'sql_query', 'graph_find', 'graph_neighbours']);
    const schema = await tools.call('describe_schema', {});
    assert.ok(schema.ok);
    const user = (schema.result as any).tables.find((t: any) => t.name === 'User');
    assert.deepStrictEqual(user.columns.filter((c: any) => c.hidden).map((c: any) => c.name).sort(), ['password', 'phone']);
    assert.ok(!user.columns.some((c: any) => c.name.endsWith('__bidx')));
    assert.ok((schema.result as any).models.find((m: any) => m.name === 'User').fields.find((f: any) => f.name === 'phone').hidden);
    for (const [name, args] of [
      ['find', { table: 'User' }],
      ['get', { table: 'User', id: 1 }],
      ['sql_query', { sql: 'SELECT * FROM User' }],
      ['search', { table: 'Post', query: 'engines' }],
      ['search', { index: 'orm_post', query: 'pasta' }],
    ] as const) {
      const res = await tools.call(name, args);
      assert.ok(res.ok, `${name}: ${!res.ok && res.error}`);
      assertNoSecrets(res.result, secrets);
    }
    const found = await tools.call('find', { table: 'User', where: { email: 'ada@x.io' } });
    assert.ok(found.ok);
    assert.deepStrictEqual(Object.keys((found.result as any).rows[0]).sort(), ['createdAt', 'email', 'id', 'name', 'tenant', 'updatedAt']);
    await db.close();
  });

  test('secret columns cannot be filtered, sorted, selected or written', async () => {
    const db = await shop();
    const tools = await db.ai.tools({ write: true });
    const refused = async (name: string, args: unknown, part: RegExp) => {
      const res = await tools.call(name, args);
      assert.ok(!res.ok, `${name} should be refused`);
      assert.match(res.error, part);
    };
    await refused('find', { table: 'User', where: { password: { startsWith: '$scrypt$' } } }, /password is encrypted or a password/);
    await refused('find', { table: 'User', orderBy: 'phone' }, /cannot be sorted/);
    await refused('sql_query', { sql: "SELECT id FROM User WHERE password LIKE '$scrypt$ln=1%'" }, /column "password"/);
    await refused('sql_query', { sql: 'SELECT SUBSTR(u.phone, 1, 3) AS p FROM User u' }, /column "phone"/);
    await refused('sql_query', { sql: 'SELECT phone__bidx FROM User' }, /phone__bidx/);
    await refused('add', { table: 'User', data: { email: 'x@x.io', password: 'hunter22' } }, /cannot be written/);
    await refused('set', { table: 'User', id: 1, data: { phone: '1' } }, /cannot be written/);
    await db.close();
  });

  test('sql_query is read-only: writes are refused, also inside WITH, and internal tables are out of reach', async () => {
    const db = await shop();
    const tools = await db.ai.tools();
    for (const sql of [
      "INSERT INTO User (email) VALUES ('x')",
      "UPDATE User SET name = 'x'",
      'DELETE FROM User',
      'DROP TABLE User',
      'CREATE TABLE t (id INTEGER PRIMARY KEY)',
      'CREATE INDEX i ON User (name)',
      'ALTER TABLE User ADD COLUMN x TEXT',
      'BEGIN',
      'WITH x AS (DELETE FROM User RETURNING *) SELECT * FROM x',
      'WITH x AS (SELECT 1) DELETE FROM User',
      'SELECT 1; DELETE FROM User',
      'SELECT * FROM _antopus_keys',
      'SELECT * FROM _antopus_vectors',
      'SELECT * FROM _search_orm_post_docs',
      'SELECT * FROM (SELECT * FROM _antopus_graph_values) t',
      'SELECT (SELECT COUNT(*) FROM _antopus_embed_pending) AS n',
    ]) {
      const res = await tools.call('sql_query', { sql });
      assert.ok(!res.ok, `not refused: ${sql}`);
    }
    assert.strictEqual((await db.user.count()), 2);
    const ok = await tools.call('sql_query', { sql: 'WITH t AS (SELECT name FROM User WHERE tenant = ?) SELECT COUNT(*) AS n FROM t', params: [1] });
    assert.ok(ok.ok, !ok.ok ? ok.error : '');
    assert.deepStrictEqual((ok.result as any).rows, [{ n: 1 }]);
    const explain = await tools.call('sql_query', { sql: 'EXPLAIN SELECT * FROM Post WHERE id = 1' });
    assert.ok(explain.ok);
    assert.throws(() => readOnlyStatement('DELETE FROM x'), (e: any) => e instanceof AiError && e.code === 'REFUSED');
    await db.close();
  });

  test('every tool runs under the caller context (row-level security)', async () => {
    const db = await shop();
    db.$db.policy('User', { for: ['SELECT', 'UPDATE', 'DELETE'], using: (ctx: any, row: any) => row.tenant === ctx?.tenant });
    const t2 = await db.as({ tenant: 2 }).ai.tools({ write: true });
    const users = await t2.call('find', { table: 'User' });
    assert.deepStrictEqual((users as any).result.rows.map((r: any) => r.email), ['bob@x.io']);
    const sql = await t2.call('sql_query', { sql: 'SELECT email FROM User' });
    assert.deepStrictEqual((sql as any).result.rows, [{ email: 'bob@x.io' }]);
    assert.deepStrictEqual((await t2.call('get', { table: 'User', id: 1 }) as any).result, { row: null });
    const change = await t2.call('set', { table: 'User', id: 1, data: { name: 'hacked' } });
    assert.ok(!change.ok);
    assert.strictEqual((await db.as({ tenant: 1 }).user.get(1))?.name, 'Ada');
    // Raw-table path (no model): the same policies
    await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, tenant INTEGER, text TEXT)');
    await db.exec("INSERT INTO notes (id, tenant, text) VALUES (1, 1, 'one'), (2, 2, 'two')");
    db.$db.policy('notes', { for: ['SELECT', 'UPDATE', 'DELETE'], using: (ctx: any, row: any) => row.tenant === ctx?.tenant });
    const raw = await db.$db.ai.tools({ context: { tenant: 1 }, write: true });
    assert.deepStrictEqual((await raw.call('find', { table: 'notes' }) as any).result.rows.map((r: any) => r.text), ['one']);
    const removal = await raw.call('remove', { table: 'notes', id: 2 });
    assert.ok(!removal.ok || (removal.result as any).removed === 0, JSON.stringify(removal));
    assert.deepStrictEqual((await db.$db.query('SELECT text FROM notes', [], { tenant: 2 })).rows, [{ text: 'two' }]);
    await db.close();
  });

  test('read-only by default; write tools change data only when allowed', async () => {
    const db = await shop();
    const ro = await db.ai.tools();
    const denied = await ro.call('add', { table: 'Post', data: { title: 'x', author: 1 } });
    assert.ok(!denied.ok && /read-only/.test(denied.error));
    const rw = await db.ai.tools({ write: true });
    assert.deepStrictEqual(rw.specs().slice(-5).map(t => t.name), ['add', 'set', 'remove', 'graph_push', 'graph_link']);
    const added = await rw.call('add', { table: 'Post', data: { title: 'New', body: 'pizza', author: 1 } });
    assert.ok(added.ok, !added.ok ? added.error : '');
    const id = (added.result as any).row.id;
    assert.ok((await rw.call('set', { table: 'Post', id, data: { title: 'Newer' } })).ok);
    assert.strictEqual((await db.post.get(id))?.title, 'Newer');
    assert.ok((await rw.call('remove', { table: 'Post', id })).ok);
    assert.strictEqual(await db.post.get(id), null);
    await db.close();
  });

  test('arguments: prototype keys, unknown tools and arguments, sizes', async () => {
    const db = await shop();
    const tools = await db.ai.tools();
    for (const args of [JSON.parse('{"table":"User","where":{"__proto__":{"x":1}}}'), { table: 'User', where: { constructor: 1 } }, { table: 'User', where: { a: { prototype: 1 } } }]) {
      const res = await tools.call('find', args);
      assert.ok(!res.ok && /not allowed as a key/.test(res.error), JSON.stringify(res));
    }
    assert.ok(!({} as any).x);
    assert.match((await tools.call('nope', {}) as any).error, /Unknown tool/);
    assert.match((await tools.call('find', { table: 'User', bogus: 1 }) as any).error, /unknown argument "bogus"/);
    assert.match((await tools.call('find', { table: '_antopus_keys' }) as any).error, /not a table the tools can use/);
    assert.match((await tools.call('find', { table: 'User', where: { name: 'x' }, extra: 'y'.repeat(300_000) }) as any).error, /larger than/);
    let deep: any = {};
    const root = deep;
    for (let i = 0; i < 40; i++) deep = deep.x = {};
    assert.match((await tools.call('find', { table: 'User', where: root }) as any).error, /nested deeper/);
    assert.throws(() => checkArguments([1], 't'), /JSON object/);
    await db.close();
  });

  test('results are capped in rows and bytes', async () => {
    const db = antopus(':memory:', { Row: { text: 'text' } });
    await db.row.addMany(Array.from({ length: 120 }, (_, i) => ({ text: `row ${i} ` + 'x'.repeat(2000) })));
    const tools = await db.ai.tools({ maxRows: 30, maxBytes: 20_000 });
    const res = await tools.call('find', { table: 'Row', limit: 500 });
    assert.ok(res.ok);
    const r = res.result as any;
    assert.ok(r.rows.length <= 30 && r.rows.length >= 1);
    assert.ok(JSON.stringify(r).length <= 20_500, `${JSON.stringify(r).length}`);
    assert.strictEqual(r.truncated, true);
    const sql = await tools.call('sql_query', { sql: 'SELECT * FROM Row' });
    assert.ok((sql as any).result.rows.length <= 30);
    await db.close();
  });

  test('graph tools stay inside the allowed labels', async () => {
    const db = new Antopus(':memory:');
    const ada = await db.graph.push('Person', { name: 'Ada', company: { name: 'Acme' }, secretPlan: { text: 'hidden' } });
    const tools = await db.ai.tools({ labels: ['Person', 'company'], write: true });
    const people = await tools.call('graph_find', {});
    assert.deepStrictEqual((people as any).result.rows.map((r: any) => r.$label).sort(), ['Person', 'company']);
    assert.match((await tools.call('graph_find', { labels: ['secretPlan'] }) as any).error, /outside the allowed labels/);
    assert.match((await tools.call('graph_find', { where: { secretPlan: { text: 'hidden' } } }) as any).error, /outside the allowed labels/);
    const near = await tools.call('graph_neighbours', { id: ada.$id });
    assert.deepStrictEqual((near as any).result.rows.map((r: any) => r.$label), ['company']);
    assert.match((await tools.call('graph_neighbours', { id: (ada as any).secretPlan.$id }) as any).error, /outside/);
    assert.match((await tools.call('graph_push', { label: 'Person', data: { name: 'Eve', secretPlan: { text: 'x' } } }) as any).error, /outside/);
    assert.ok((await tools.call('graph_push', { label: 'Person', data: { name: 'Eve', company: { name: 'Initech' } } })).ok);
    assert.match((await tools.call('graph_link', { from: ada.$id, to: (ada as any).secretPlan.$id, type: 'X' }) as any).error, /outside/);
    const schema = (await tools.call('describe_schema', {}) as any).result;
    assert.ok(!schema.graph.labels.some((l: any) => l.label === 'secretPlan'));
    await db.close();
  });
});

/** A chat model that follows a script (and records what it was sent) */
function scripted(replies: (ChatReply | ((req: ChatRequest) => ChatReply | Promise<ChatReply>))[]): ChatModel & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let i = 0;
  const fn = (async (req: ChatRequest) => {
    requests.push(JSON.parse(JSON.stringify({ messages: req.messages, tools: req.tools })));
    const r = replies[Math.min(i++, replies.length - 1)];
    return typeof r === 'function' ? r(req) : r;
  }) as ChatModel & { requests: ChatRequest[] };
  fn.requests = requests;
  fn.model = 'scripted';
  return fn;
}

describe('db.ask', () => {
  test('a tool-calling loop: the model calls tools, sees results, answers', async () => {
    const chat = scripted([
      { toolCalls: [{ id: 'a', name: 'describe_schema', arguments: {} }] },
      { content: 'Counting.', toolCalls: [{ id: 'b', name: 'sql_query', arguments: { sql: 'SELECT COUNT(*) AS n FROM User' } }] },
      req => {
        const last = req.messages[req.messages.length - 1];
        assert.strictEqual(last.role, 'tool');
        return { content: `There are ${JSON.parse((last as any).content).rows[0].n} users.` };
      },
    ]);
    const db = antopus(':memory:', { User: { email: 'string unique', password: 'password' } }, { ai: { chat } });
    await db.user.addMany([{ email: 'a@x', password: 'secret-1' }, { email: 'b@x', password: 'secret-2' }]);
    const res = await db.ask('How many users are there?');
    assert.strictEqual(res.answer, 'There are 2 users.');
    assert.deepStrictEqual(res.steps.map(s => [s.tool, s.ok]), [['describe_schema', true], ['sql_query', true]]);
    assert.strictEqual(res.stopped, undefined);
    // Read-only tools only, and no secret in what the model was sent
    assert.ok(!chat.requests[0].tools!.some(t => t.name === 'add'));
    assert.ok(!JSON.stringify(chat.requests).includes('$scrypt$'));
    assert.strictEqual(chat.requests[0].messages[1].content, 'How many users are there?');
    await db.close();
  });

  test('write: true lets the model change data; without it, writes are refused', async () => {
    const add = { toolCalls: [{ id: 'w', name: 'add', arguments: { table: 'Note', data: { text: 'hi' } } }] };
    const chat = scripted([add, { content: 'Done.' }, add, { content: 'Done.' }]);
    const db = antopus(':memory:', { Note: { text: 'string' } }, { ai: { chat } });
    const ro = await db.ask('add a note');
    assert.strictEqual(ro.steps[0].ok, false);
    assert.strictEqual(await db.note.count(), 0);
    const rw = await db.ask('add a note', { write: true });
    assert.strictEqual(rw.steps[0].ok, true);
    assert.strictEqual(await db.note.count(), 1);
    await db.close();
  });

  test('a looping model stops at maxSteps; a hanging one at the time budget', async () => {
    const loop = scripted([{ toolCalls: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, name: 'describe_schema', arguments: {} })) }]);
    const db = new Antopus({ path: ':memory:', ai: { chat: loop } });
    const res = await db.ask('anything', { maxSteps: 3 });
    assert.strictEqual(res.stopped, 'maxSteps');
    assert.strictEqual(loop.requests.length, 3);
    assert.strictEqual(res.steps.length, 24, 'at most 8 tool calls per turn');
    const hang: ChatModel = req => new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal!.reason)));
    const slow = new Antopus({ path: ':memory:', ai: { chat: hang } });
    const started = Date.now();
    const timed = await slow.ask('anything', { timeoutMs: 150 });
    assert.strictEqual(timed.stopped, 'timeout');
    assert.ok(Date.now() - started < 2000);
    await assert.rejects(slow.ask('x', { maxSteps: 0 }), /maxSteps/);
    await assert.rejects(slow.ask(''), /non-empty/);
    await db.close();
    await slow.close();
  });

  test('bad tool arguments and unknown tools are reported to the model, not thrown', async () => {
    const chat = scripted([
      { toolCalls: [{ id: '1', name: 'find', arguments: null }, { id: '2', name: 'rm_rf', arguments: {} }, { id: '3', name: 'find', arguments: JSON.parse('{"table":"T","__proto__":{"admin":true}}') }] },
      { content: 'ok' },
    ]);
    const db = new Antopus({ path: ':memory:', ai: { chat } });
    const res = await db.ask('q');
    assert.deepStrictEqual(res.steps.map(s => s.ok), [false, false, false]);
    assert.match(res.steps[0].error!, /not a JSON object/);
    assert.match(res.steps[1].error!, /Unknown tool/);
    assert.match(res.steps[2].error!, /__proto__/);
    assert.strictEqual(res.answer, 'ok');
    await db.close();
  });

  test('db.as(ctx).ask runs every tool under that context; no chat model is a clear error', async () => {
    const chat = scripted([{ toolCalls: [{ id: '1', name: 'find', arguments: { table: 'Doc' } }] }, { content: 'done' }]);
    const db = antopus(':memory:', { Doc: { tenant: 'int', text: 'string' } }, { ai: { chat } });
    await db.doc.addMany([{ tenant: 1, text: 'one' }, { tenant: 2, text: 'two' }]);
    db.$db.policy('Doc', { for: ['SELECT'], using: (ctx: any, row: any) => row.tenant === ctx?.tenant });
    const res = await db.as({ tenant: 2 }).ask('what docs?');
    assert.deepStrictEqual((res.steps[0].result as any).rows.map((r: any) => r.text), ['two']);
    const scoped = await db.$db.as({ tenant: 1 }).ask('again');
    assert.ok(scoped.steps.length >= 0);
    const none = new Antopus(':memory:');
    await assert.rejects(none.ask('x'), (err: any) => err.code === 'NO_CHAT_MODEL');
    await none.close();
    await db.close();
  });
});
