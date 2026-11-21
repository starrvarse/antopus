// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Antopus, createSearchHandler } from '../index.js';

describe('Elasticsearch-compatible REST API', () => {
  let db: Antopus;
  let server: http.Server;
  let base: string;

  const call = async (method: string, path: string, body?: unknown, ndjson = false) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': ndjson ? 'application/x-ndjson' : 'application/json' },
      body: body === undefined ? undefined : ndjson ? (body as string) : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };

  before(async () => {
    db = new Antopus(':memory:');
    const handler = createSearchHandler(db.search, { basePath: '/es', allowIndexManagement: true });
    server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/es`;
  });

  after(async () => {
    await new Promise(r => server.close(r));
    await db.close();
  });

  test('index lifecycle with Elasticsearch mappings', async () => {
    const created = await call('PUT', '/books', {
      settings: { analysis: { analyzer: { folding: { type: 'custom', tokenizer: 'standard', filter: ['lowercase', 'asciifolding', 'stemmer'] } } } },
      mappings: {
        dynamic: 'strict',
        properties: {
          title: { type: 'text', analyzer: 'folding', fields: { keyword: { type: 'keyword' } } },
          year: { type: 'integer' },
          author: { properties: { name: { type: 'keyword' } } },
          embedding: { type: 'dense_vector', dims: 2, similarity: 'cosine' },
          shop: { type: 'geo_point' },
        },
      },
    });
    assert.strictEqual(created.status, 200);
    assert.strictEqual(created.body.acknowledged, true);
    assert.strictEqual((await call('PUT', '/books', {})).body.error.type, 'resource_already_exists_exception');
    assert.strictEqual((await fetch(base + '/books', { method: 'HEAD' })).status, 200);
    assert.strictEqual((await fetch(base + '/nope', { method: 'HEAD' })).status, 404);

    const mapping = (await call('GET', '/books/_mapping')).body.books.mappings.properties;
    assert.deepStrictEqual(mapping.author, { properties: { name: { type: 'keyword' } } });
    assert.deepStrictEqual(mapping.title.fields, { keyword: { type: 'keyword', ignore_above: 256 } });
    assert.strictEqual(mapping.embedding.type, 'dense_vector');
    assert.strictEqual((await call('GET', '/_cat/indices')).body[0].index, 'books');
  });

  test('documents: create, read, update, delete', async () => {
    assert.strictEqual((await call('PUT', '/books/_doc/1', { title: 'Les Misérables', year: 1862, author: { name: 'Hugo' } })).status, 201);
    assert.strictEqual((await call('PUT', '/books/_doc/1', { title: 'Les Misérables', year: 1862, author: { name: 'Victor Hugo' } })).body.result, 'updated');
    const auto = await call('POST', '/books/_doc', { title: 'Untitled', year: 2000 });
    assert.strictEqual(auto.status, 201);
    assert.strictEqual((await call('PUT', '/books/_create/1', { title: 'x' })).status, 409);

    const got = await call('GET', '/books/_doc/1');
    assert.strictEqual(got.body.found, true);
    assert.strictEqual(got.body._source.author.name, 'Victor Hugo');
    assert.strictEqual((await call('GET', '/books/_doc/zzz')).status, 404);

    const upd = await call('POST', '/books/_update/1', { doc: { year: 1863 } });
    assert.strictEqual(upd.body.result, 'updated');
    assert.deepStrictEqual((await call('GET', '/books/_source/1')).body, { title: 'Les Misérables', year: 1863, author: { name: 'Victor Hugo' } });
    assert.strictEqual((await call('POST', '/books/_update/2', { doc: { year: 1 } })).body.error.type, 'document_missing_exception');
    assert.strictEqual((await call('POST', '/books/_update/2', { doc: { title: 'Upserted' }, doc_as_upsert: true })).status, 201);

    assert.strictEqual((await call('DELETE', `/books/_doc/${auto.body._id}`)).body.result, 'deleted');
    assert.strictEqual((await call('DELETE', `/books/_doc/${auto.body._id}`)).status, 404);
  });

  test('_bulk: items succeed or fail on their own', async () => {
    const lines = [
      { index: { _id: '10' } }, { title: 'The Hobbit', year: 1937, author: { name: 'Tolkien' }, embedding: [1, 0], shop: { lat: 51.75, lon: -1.25 } },
      { create: { _id: '11' } }, { title: 'The Fellowship of the Ring', year: 1954, author: { name: 'Tolkien' }, embedding: [0.9, 0.2] },
      { create: { _id: '10' } }, { title: 'duplicate' },
      { index: { _id: '12' } }, { title: 'Bad vector', embedding: [1, 2, 3] },
      { update: { _id: '11' } }, { doc: { year: 1955 } },
      { delete: { _id: '2' } },
      { index: { _index: 'missing', _id: '1' } }, { title: 'nowhere' },
    ].map(l => JSON.stringify(l)).join('\n') + '\n';
    const res = await call('POST', '/books/_bulk', lines, true);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.errors, true);
    assert.deepStrictEqual(res.body.items.map((i: any) => Object.values(i)[0]).map((i: any) => i.status), [201, 201, 409, 400, 200, 200, 404]);
    assert.strictEqual((await call('GET', '/books/_count')).body.count, 3);
    assert.strictEqual((await call('GET', '/books/_doc/11')).body._source.year, 1955);
  });

  test('_search with the query DSL, ?q=, knn and geo; errors in Elasticsearch format', async () => {
    const r = await call('POST', '/books/_search', {
      query: { bool: { must: { match: { title: 'miserable' } }, filter: { range: { year: { lt: 1900 } } } } },
      aggs: { authors: { terms: { field: 'author.name' } } },
    });
    assert.strictEqual(r.body.hits.total.value, 1);
    assert.strictEqual(r.body.hits.hits[0]._id, '1');
    assert.deepStrictEqual(r.body._shards, { total: 1, successful: 1, skipped: 0, failed: 0 });
    assert.deepStrictEqual(r.body.aggregations.authors.buckets.map((b: any) => b.key), ['Victor Hugo']);

    assert.deepStrictEqual((await call('GET', '/books/_search?q=hobbit')).body.hits.hits.map((h: any) => h._id), ['10']);
    const knn = await call('POST', '/books/_search', { knn: { field: 'embedding', query_vector: [0.95, 0.15], k: 1 } });
    assert.strictEqual(knn.body.hits.hits[0]._id, '11');
    const geo = await call('POST', '/books/_search', { query: { geo_distance: { distance: '20km', shop: '51.75,-1.26' } } });
    assert.deepStrictEqual(geo.body.hits.hits.map((h: any) => h._id), ['10']);

    const bad = await call('POST', '/books/_search', { query: { nope: {} } });
    assert.strictEqual(bad.status, 400);
    assert.match(bad.body.error.reason, /Unsupported query type/);
    const script = await call('POST', '/books/_search', { query: { script_score: { query: { match_all: {} }, script: { source: 'return 1' } } } });
    assert.strictEqual(script.status, 400, 'scripts are never run from HTTP');
    assert.strictEqual((await call('GET', '/nope/_search')).body.error.type, 'index_not_found_exception');
  });

  test('_delete_by_query and index deletion', async () => {
    const res = await call('POST', '/books/_delete_by_query', { query: { term: { 'author.name': 'Tolkien' } } });
    assert.strictEqual(res.body.deleted, 2);
    assert.strictEqual((await call('GET', '/books/_count')).body.count, 1);
    assert.strictEqual((await call('DELETE', '/books')).body.acknowledged, true);
    assert.strictEqual((await call('DELETE', '/books')).status, 404);
  });

  test('index management can be switched off', async () => {
    const locked = createSearchHandler(db.search);
    const srv = http.createServer((req, res) => locked(req, res));
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/x`, { method: 'PUT', body: '{}' });
    assert.strictEqual(res.status, 403);
    await new Promise(r => srv.close(r));
  });
});
