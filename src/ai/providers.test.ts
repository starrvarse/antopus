// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { embedders, toEmbedder, basicVector } from './embedders.js';
import { chatModels } from './chat.js';
import { AiError } from './errors.js';
import { stubServer } from './stub.test-helper.js';

const KEY = 'sk-test-SECRET-KEY-0123456789abcdef';
const fast = { retries: 3, backoffMs: 5, timeoutMs: 2000 };

async function rejectsWith(p: Promise<unknown>, code: string, ...parts: (string | RegExp)[]): Promise<AiError> {
  try {
    await p;
  } catch (err: any) {
    assert.ok(err instanceof AiError, `expected AiError, got ${err?.stack ?? err}`);
    assert.strictEqual(err.code, code, err.message);
    for (const part of parts) assert.match(err.message, typeof part === 'string' ? new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : part);
    assert.ok(!err.message.includes(KEY), `the key leaked into: ${err.message}`);
    return err;
  }
  assert.fail('expected a rejection');
}

const vec = (n: number, x = 1) => Array.from({ length: n }, (_, i) => (i === 0 ? x : 0.1));

describe('basic() embedder', () => {
  test('256 dims, unit length, the same every time; similar wording is closer', async () => {
    const e = embedders.basic();
    assert.strictEqual(e.model, 'basic:v1:256');
    assert.strictEqual(e.dims, 256);
    assert.strictEqual(e.local, true);
    const [a, b, c] = await e(['Fast racing cars', 'racing car', 'tomato garden']);
    assert.strictEqual(a.length, 256);
    assert.ok(Math.abs(Math.hypot(...a) - 1) < 1e-9);
    assert.deepStrictEqual(basicVector('Fast racing cars'), a);
    const cos = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    assert.ok(cos(a, b) > cos(a, c) + 0.2, `${cos(a, b)} vs ${cos(a, c)}`);
    // Empty text: a zero vector (it is never stored: empty texts are not embedded)
    assert.ok(basicVector('').every(v => v === 0));
    assert.throws(() => embedders.basic({ dims: 3 }), /dims/);
  });

  test('toEmbedder: functions with or without metadata, objects, and bad input', async () => {
    const plain = toEmbedder(async (texts: string[]) => texts.map(() => [1, 0]));
    assert.match(plain.model, /^custom:[0-9a-f]{12}$/);
    assert.deepStrictEqual(await plain(['a', 'b']), [[1, 0], [1, 0]]);
    const named = Object.assign(async (texts: string[]) => texts.map(() => [0, 1]), { model: 'mine', dims: 2 });
    assert.strictEqual(toEmbedder(named).model, 'mine');
    const obj = toEmbedder({ embed: async texts => texts.map(() => [1, 1, 1]), model: 'obj', dims: 3 });
    assert.strictEqual(obj.model, 'obj');
    await rejectsWith(obj(['x']).then(() => toEmbedder({ embed: async () => [[1, 2]], model: 'obj', dims: 3 })(['x'])), 'DIMS');
    assert.throws(() => toEmbedder({ embed: async () => [], model: '' } as any), /model name/);
    assert.throws(() => toEmbedder(42 as any), /ai.embed must be/);
    await rejectsWith(toEmbedder(async () => [[1], [2]])(['only one']), 'BAD_RESPONSE', 'expected 1 vectors');
    await rejectsWith(toEmbedder(async () => [[NaN]])(['x']), 'BAD_RESPONSE', 'finite numbers');
  });
});

describe('remote embedders (local stub servers)', () => {
  test('openaiCompatible: request shape, batching, order by index', async () => {
    const s = await stubServer(req => ({ body: { data: [...req.body.input].map((_: string, i: number) => ({ index: i, embedding: vec(3, i + 1) })).reverse() } }));
    try {
      const e = embedders.openaiCompatible({ baseUrl: s.url + '/v1/', model: 'nomic', apiKey: KEY, batchSize: 2, ...fast });
      assert.strictEqual(e.model, 'openai-compatible:nomic');
      const out = await e(['a', 'b', 'c', 'd', 'e']);
      assert.deepStrictEqual(out.map(v => v[0]), [1, 2, 1, 2, 1]);
      assert.strictEqual(s.requests.length, 3);
      const r = s.requests[0];
      assert.strictEqual(r.method, 'POST');
      assert.strictEqual(r.url, '/v1/embeddings');
      assert.strictEqual(r.headers.authorization, `Bearer ${KEY}`);
      assert.strictEqual(r.headers['content-type'], 'application/json');
      assert.deepStrictEqual(r.body, { model: 'nomic', input: ['a', 'b'], encoding_format: 'float' });
    } finally {
      await s.close();
    }
  });

  test('no key: no authorization header (local servers)', async () => {
    const s = await stubServer(() => ({ body: { data: [{ index: 0, embedding: [1, 2] }] } }));
    try {
      await embedders.openaiCompatible({ baseUrl: s.url, model: 'm', ...fast })(['x']);
      assert.strictEqual(s.requests[0].headers.authorization, undefined);
    } finally {
      await s.close();
    }
  });

  test('retries 429 and 5xx with backoff, honours Retry-After, then succeeds', async () => {
    const s = await stubServer((_, n) =>
      n === 1 ? { status: 429, headers: { 'retry-after': '0' }, body: { error: { message: 'slow down' } } } : n === 2 ? { status: 503, body: 'down' } : { body: { data: [{ index: 0, embedding: vec(1536) }] } }
    );
    try {
      const out = await embedders.openai({ apiKey: KEY, baseUrl: s.url, ...fast })(['x']);
      assert.deepStrictEqual(out, [vec(1536)]);
      assert.strictEqual(s.requests.length, 3);
    } finally {
      await s.close();
    }
  });

  test('gives up after the retries with the status and message, never the key', async () => {
    const s = await stubServer(() => ({ status: 500, body: { error: { message: `boom for key ${KEY}` } } }));
    try {
      const err = await rejectsWith(embedders.openai({ apiKey: KEY, baseUrl: s.url, retries: 2, backoffMs: 1 })(['x']), 'PROVIDER', '500', 'after 3 attempts', 'boom for key ***');
      assert.strictEqual(err.status, 500);
      assert.strictEqual(s.requests.length, 3);
    } finally {
      await s.close();
    }
  });

  test('4xx is not retried; the key in the body is masked', async () => {
    const s = await stubServer(req => ({ status: 401, body: { error: { message: `Incorrect API key provided: ${req.headers.authorization}` } } }));
    try {
      await rejectsWith(embedders.voyage({ apiKey: KEY, baseUrl: s.url, ...fast })(['x']), 'PROVIDER', '401');
      assert.strictEqual(s.requests.length, 1);
    } finally {
      await s.close();
    }
  });

  test('timeouts: a server that never answers fails with TIMEOUT', async () => {
    const s = await stubServer(() => ({ hang: true }));
    try {
      await rejectsWith(embedders.cohere({ apiKey: KEY, baseUrl: s.url, timeoutMs: 100, retries: 1, backoffMs: 1 })(['x']), 'TIMEOUT', 'did not answer within 100 ms');
      assert.strictEqual(s.requests.length, 2);
    } finally {
      await s.close();
    }
  });

  test('a network failure is retried and then reported', async () => {
    const e = embedders.openaiCompatible({ baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: KEY, retries: 1, backoffMs: 1 });
    await rejectsWith(e(['x']), 'PROVIDER', 'could not be reached');
  });

  test('bad answers: not JSON, wrong shape', async () => {
    const s = await stubServer((_, n) => (n === 1 ? { body: 'not json at all' } : { body: { nope: true } }));
    try {
      const e = embedders.openaiCompatible({ baseUrl: s.url, model: 'm', ...fast });
      await rejectsWith(e(['x']), 'BAD_RESPONSE', 'not JSON');
      await rejectsWith(e(['x']), 'BAD_RESPONSE', 'no "data" list');
    } finally {
      await s.close();
    }
  });

  test('ollama: POST /api/embed { model, input } -> embeddings', async () => {
    const s = await stubServer(req => ({ body: { embeddings: req.body.input.map(() => [0.5, 0.5]) } }));
    try {
      const e = embedders.ollama({ baseUrl: s.url, model: 'mxbai-embed-large', ...fast });
      assert.strictEqual(e.model, 'ollama:mxbai-embed-large');
      assert.deepStrictEqual(await e(['a', 'b']), [[0.5, 0.5], [0.5, 0.5]]);
      assert.strictEqual(s.requests[0].url, '/api/embed');
      assert.deepStrictEqual(s.requests[0].body, { model: 'mxbai-embed-large', input: ['a', 'b'] });
    } finally {
      await s.close();
    }
  });

  test('gemini: batchEmbedContents with the key in a header, task type by kind', async () => {
    const s = await stubServer(req => ({ body: { embeddings: req.body.requests.map(() => ({ values: vec(768) })) } }));
    try {
      const e = embedders.gemini({ apiKey: KEY, baseUrl: s.url + '/v1beta', ...fast });
      assert.strictEqual(e.dims, 768);
      await e(['doc'], { kind: 'document' });
      await e(['q'], { kind: 'query' });
      const r = s.requests[0];
      assert.strictEqual(r.url, '/v1beta/models/text-embedding-004:batchEmbedContents');
      assert.ok(!r.url.includes(KEY));
      assert.strictEqual(r.headers['x-goog-api-key'], KEY);
      assert.deepStrictEqual(r.body.requests[0], { model: 'models/text-embedding-004', content: { parts: [{ text: 'doc' }] }, taskType: 'RETRIEVAL_DOCUMENT' });
      assert.strictEqual(s.requests[1].body.requests[0].taskType, 'RETRIEVAL_QUERY');
    } finally {
      await s.close();
    }
  });

  test('voyage and cohere: request shapes and input types', async () => {
    const s = await stubServer(req =>
      req.url.endsWith('/embed') ? { body: { embeddings: { float: req.body.texts.map(() => vec(1536)) } } } : { body: { data: req.body.input.map((_: string, i: number) => ({ index: i, embedding: vec(1024) })) } }
    );
    try {
      await embedders.voyage({ apiKey: KEY, baseUrl: s.url + '/v1', ...fast })(['a'], { kind: 'query' });
      await embedders.cohere({ apiKey: KEY, baseUrl: s.url + '/v2', ...fast })(['b']);
      assert.deepStrictEqual(s.requests[0].body, { model: 'voyage-3.5', input: ['a'], input_type: 'query' });
      assert.strictEqual(s.requests[0].headers.authorization, `Bearer ${KEY}`);
      assert.strictEqual(s.requests[1].url, '/v2/embed');
      assert.deepStrictEqual(s.requests[1].body, { model: 'embed-v4.0', texts: ['b'], input_type: 'search_document', embedding_types: ['float'] });
    } finally {
      await s.close();
    }
  });

  test('keys: required for hosted providers, taken from the environment', () => {
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      assert.throws(() => embedders.openai(), /OPENAI_API_KEY/);
      process.env.OPENAI_API_KEY = KEY;
      assert.strictEqual(embedders.openai().model, 'openai:text-embedding-3-small');
    } finally {
      if (saved === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved;
    }
    assert.throws(() => embedders.openaiCompatible({ baseUrl: 'ftp://x', model: 'm' }), /baseUrl/);
  });
});

const TOOLS = [{ name: 'find', description: 'Find rows', inputSchema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'], additionalProperties: false } }];

describe('chat models (local stub servers)', () => {
  test('deepseek: OpenAI-compatible /chat/completions, default model deepseek-flash, tool calls parsed', async () => {
    const s = await stubServer(() => ({
      body: {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'find', arguments: '{"table":"User"}' } }, { id: 'call_2', type: 'function', function: { name: 'find', arguments: '{not json' } }] },
          },
        ],
      },
    }));
    try {
      const chat = chatModels.deepseek({ apiKey: KEY, baseUrl: s.url, ...fast });
      assert.strictEqual(chat.model, 'deepseek:deepseek-flash');
      const reply = await chat({
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'how many users?' },
          { role: 'assistant', toolCalls: [{ id: 'c0', name: 'describe_schema', arguments: {} }] },
          { role: 'tool', toolCallId: 'c0', name: 'describe_schema', content: '{"tables":[]}' },
        ],
        tools: TOOLS,
      });
      assert.deepStrictEqual(reply.toolCalls, [
        { id: 'call_1', name: 'find', arguments: { table: 'User' } },
        { id: 'call_2', name: 'find', arguments: null },
      ]);
      const r = s.requests[0];
      assert.strictEqual(r.url, '/chat/completions');
      assert.strictEqual(r.headers.authorization, `Bearer ${KEY}`);
      assert.strictEqual(r.body.model, 'deepseek-flash');
      assert.strictEqual(r.body.tool_choice, 'auto');
      assert.deepStrictEqual(r.body.tools[0], { type: 'function', function: { name: 'find', description: 'Find rows', parameters: TOOLS[0].inputSchema } });
      assert.deepStrictEqual(r.body.messages[2], { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'describe_schema', arguments: '{}' } }] });
      assert.deepStrictEqual(r.body.messages[3], { role: 'tool', tool_call_id: 'c0', content: '{"tables":[]}' });
    } finally {
      await s.close();
    }
  });

  test('openai / openaiCompatible: a text answer', async () => {
    const s = await stubServer(() => ({ body: { choices: [{ message: { role: 'assistant', content: 'There are 3 users.' } }] } }));
    try {
      const reply = await chatModels.openaiCompatible({ baseUrl: s.url + '/v1', model: 'local-model', ...fast })({ messages: [{ role: 'user', content: 'hi' }] });
      assert.deepStrictEqual(reply, { content: 'There are 3 users.' });
      assert.strictEqual(s.requests[0].url, '/v1/chat/completions');
      assert.strictEqual(s.requests[0].body.tools, undefined);
      await rejectsWith(chatModels.openai({ apiKey: KEY, baseUrl: s.url })({ messages: [] }), 'VALIDATION', 'at least one message');
    } finally {
      await s.close();
    }
  });

  test('anthropic: /v1/messages with x-api-key and anthropic-version; tool_use and tool_result', async () => {
    const s = await stubServer(() => ({ body: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'tu_1', name: 'find', input: { table: 'Post' } }] } }));
    try {
      const chat = chatModels.anthropic({ apiKey: KEY, baseUrl: s.url, ...fast });
      assert.strictEqual(chat.model, 'anthropic:claude-opus-5-5');
      const reply = await chat({
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'tu_0', name: 'describe_schema', arguments: {} }] },
          { role: 'tool', toolCallId: 'tu_0', name: 'describe_schema', content: '{}' },
        ],
        tools: TOOLS,
      });
      assert.deepStrictEqual(reply, { content: 'Looking.', toolCalls: [{ id: 'tu_1', name: 'find', arguments: { table: 'Post' } }] });
      const r = s.requests[0];
      assert.strictEqual(r.url, '/v1/messages');
      assert.strictEqual(r.headers['x-api-key'], KEY);
      assert.strictEqual(r.headers['anthropic-version'], '2023-06-01');
      assert.strictEqual(r.body.system, 'sys');
      assert.deepStrictEqual(r.body.tools[0], { name: 'find', description: 'Find rows', input_schema: TOOLS[0].inputSchema });
      assert.deepStrictEqual(r.body.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'tu_0', name: 'describe_schema', input: {} }] });
      assert.deepStrictEqual(r.body.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_0', content: '{}' }] });
    } finally {
      await s.close();
    }
  });

  test('gemini: generateContent with functionCall / functionResponse', async () => {
    const s = await stubServer(() => ({ body: { candidates: [{ content: { parts: [{ functionCall: { name: 'find', args: { table: 'User' } } }] } }] } }));
    try {
      const reply = await chatModels.gemini({ apiKey: KEY, baseUrl: s.url, ...fast })({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', toolCalls: [{ id: 'x', name: 'find', arguments: { table: 'A' } }] },
          { role: 'tool', toolCallId: 'x', name: 'find', content: '{"rows":[]}' },
        ],
        tools: TOOLS,
      });
      assert.strictEqual(reply.toolCalls?.[0].name, 'find');
      assert.deepStrictEqual(reply.toolCalls?.[0].arguments, { table: 'User' });
      const r = s.requests[0];
      assert.strictEqual(r.url, '/models/gemini-2.5-flash:generateContent');
      assert.strictEqual(r.headers['x-goog-api-key'], KEY);
      // additionalProperties is not accepted by Gemini's schema: it is left out
      assert.deepStrictEqual(r.body.tools[0].functionDeclarations[0].parameters, { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] });
      assert.deepStrictEqual(r.body.contents[2], { role: 'user', parts: [{ functionResponse: { name: 'find', response: { rows: [] } } }] });
    } finally {
      await s.close();
    }
  });

  test('ollama: /api/chat with tools; arguments come as an object', async () => {
    const s = await stubServer(() => ({ body: { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'find', arguments: { table: 'User' } } }] } } }));
    try {
      const reply = await chatModels.ollama({ baseUrl: s.url, model: 'qwen3', ...fast })({ messages: [{ role: 'user', content: 'q' }], tools: TOOLS });
      assert.strictEqual(reply.toolCalls?.[0].name, 'find');
      assert.deepStrictEqual(reply.toolCalls?.[0].arguments, { table: 'User' });
      assert.strictEqual(s.requests[0].url, '/api/chat');
      assert.strictEqual(s.requests[0].body.stream, false);
    } finally {
      await s.close();
    }
  });

  test('chat errors never contain the key', async () => {
    const s = await stubServer(() => ({ status: 401, body: { error: { message: `Authentication Fails, Your api key: ${KEY} is invalid` } } }));
    try {
      await rejectsWith(chatModels.deepseek({ apiKey: KEY, baseUrl: s.url, ...fast })({ messages: [{ role: 'user', content: 'x' }] }), 'PROVIDER', '401', 'Your api key: *** is invalid');
    } finally {
      await s.close();
    }
  });
});
