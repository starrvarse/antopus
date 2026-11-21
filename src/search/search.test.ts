// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Antopus, Analyzer, porterStem, editDistance } from '../index.js';

const ids = (r: { hits: { hits: { _id: string }[] } }) => r.hits.hits.map(h => h._id);

const PRODUCTS = [
  { id: '1', doc: { title: 'Wireless Noise Cancelling Headphones', description: 'Over-ear headphones with active noise cancelling and 30 hour battery.', brand: 'Sonic', price: 199.99, rating: 4.6, tags: ['audio', 'wireless'], inStock: true, released: '2026-03-10' } },
  { id: '2', doc: { title: 'Wired Studio Headphones', description: 'Accurate studio monitoring headphones for mixing.', brand: 'Acoustica', price: 89, rating: 4.2, tags: ['audio', 'studio'], inStock: true, released: '2025-11-02' } },
  { id: '3', doc: { title: 'Bluetooth Speaker', description: 'Portable wireless speaker, waterproof, deep bass.', brand: 'Sonic', price: 59.5, rating: 4.4, tags: ['audio', 'wireless', 'outdoor'], inStock: false, released: '2026-01-20' } },
  { id: '4', doc: { title: 'Mechanical Keyboard', description: 'Hot-swappable mechanical keyboard with RGB lighting.', brand: 'Keyz', price: 129, rating: 4.8, tags: ['computer'], inStock: true, released: '2026-03-28' } },
  { id: '5', doc: { title: 'Noise Cancelling Earbuds', description: 'True wireless earbuds with noise cancelling, small charging case.', brand: 'Sonic', price: 149, tags: ['audio', 'wireless'], inStock: true, released: '2026-02-14' } },
];

async function productIndex(db = new Antopus(':memory:')) {
  const index = await db.search.createIndex('products', {
    mappings: {
      title: { type: 'text', analyzer: 'english', keyword: true },
      description: { type: 'text', analyzer: 'english' },
      brand: 'keyword',
      tags: 'keyword',
      price: 'number',
      rating: 'number',
      inStock: 'boolean',
      released: 'date',
    },
  });
  await index.bulk(PRODUCTS);
  return { db, index };
}

describe('Analyzers', () => {
  test('standard: lowercases, folds accents, splits CJK, keeps inner apostrophes', () => {
    const a = new Analyzer('standard');
    assert.deepStrictEqual(a.terms('Café CRÈME, naïve résumé!'), ['cafe', 'creme', 'naive', 'resume']);
    assert.deepStrictEqual(a.terms("Don't stop—O'Neil's 42nd"), ["don't", 'stop', "o'neil's", '42nd']);
    assert.deepStrictEqual(a.terms('東京タワー tokyo'), ['東', '京', 'タ', 'ワ', 'ー', 'tokyo']);
    const tokens = a.analyze('Hello  world');
    assert.deepStrictEqual(tokens.map(t => [t.term, t.position, t.start, t.end]), [['hello', 0, 0, 5], ['world', 1, 7, 12]]);
  });

  test('english: removes stopwords and possessives, stems, keeps positions', () => {
    const a = new Analyzer('english');
    assert.deepStrictEqual(a.terms("The runner's connections are running"), ['runner', 'connect', 'run']);
    assert.deepStrictEqual(a.analyze('the quick fox').map(t => t.position), [1, 2]);
  });

  test('porter stemmer matches the reference vocabulary', () => {
    const cases: [string, string][] = [
      ['caresses', 'caress'], ['ponies', 'poni'], ['cats', 'cat'], ['feed', 'feed'], ['agreed', 'agre'],
      ['plastered', 'plaster'], ['motoring', 'motor'], ['hopping', 'hop'], ['filing', 'file'], ['happy', 'happi'],
      ['relational', 'relat'], ['generalizations', 'gener'], ['electrical', 'electr'], ['adjustment', 'adjust'],
      ['controlling', 'control'], ['headphones', 'headphon'], ['cancelling', 'cancel'],
    ];
    for (const [word, stem] of cases) assert.strictEqual(porterStem(word), stem, word);
  });

  test('custom analyzers and edit distance', () => {
    const a = new Analyzer({ tokenizer: 'whitespace', filter: ['lowercase', 'stop'], stopwords: ['foo'] });
    assert.deepStrictEqual(a.terms('Foo BAR-baz qux'), ['bar-baz', 'qux']);
    assert.deepStrictEqual(new Analyzer('keyword').terms('Exact Value'), ['Exact Value']);
    assert.throws(() => new Analyzer({ filter: ['nope' as any] }), /Unknown token filter/);
    assert.strictEqual(editDistance('teh', 'the', 2), 1, 'transposition counts as one edit');
    assert.strictEqual(editDistance('kitten', 'sitting', 3), 3);
    assert.strictEqual(editDistance('abc', 'xyz', 1), 2, 'stops early above the limit');
  });
});

describe('Full-text queries', () => {
  test('match ranks by relevance (BM25) and supports operator / minimum_should_match', async () => {
    const { db, index } = await productIndex();
    const r = await index.search({ query: { match: { description: 'wireless noise cancelling' } } });
    assert.deepStrictEqual(ids(r).slice(0, 2).sort(), ['1', '5']);
    assert.ok(r.hits.hits[0]._score! > r.hits.hits.at(-1)!._score!);
    assert.strictEqual(r.hits.total.value, 3);

    const all = await index.search({ query: { match: { description: { query: 'wireless noise cancelling', operator: 'and' } } } });
    assert.deepStrictEqual(ids(all).sort(), ['5']);
    const two = await index.search({ query: { match: { description: { query: 'wireless noise cancelling', minimum_should_match: 2 } } } });
    assert.deepStrictEqual(ids(two).sort(), ['1', '5']);

    // Stemming: "headphone" finds "headphones"; stopwords alone match nothing
    assert.deepStrictEqual(ids(await index.search({ query: { match: { title: 'headphone' } } })).sort(), ['1', '2']);
    assert.strictEqual((await index.search({ query: { match: { title: 'the and of' } } })).hits.total.value, 0);
    await db.close();
  });

  test('phrases, slop, and phrase prefix', async () => {
    const { db, index } = await productIndex();
    assert.deepStrictEqual(ids(await index.search({ query: { match_phrase: { description: 'noise cancelling' } } })).sort(), ['1', '5']);
    assert.deepStrictEqual(ids(await index.search({ query: { match_phrase: { description: 'cancelling noise' } } })), []);
    // "True wireless earbuds with noise cancelling": three words between the two terms
    assert.deepStrictEqual(ids(await index.search({ query: { match_phrase: { description: { query: 'wireless cancelling', slop: 2 } } } })), []);
    assert.deepStrictEqual(ids(await index.search({ query: { match_phrase: { description: { query: 'wireless cancelling', slop: 3 } } } })), ['5']);
    assert.deepStrictEqual(ids(await index.search({ query: { match_phrase_prefix: { title: 'noise canc' } } })).sort(), ['1', '5']);
    assert.deepStrictEqual(ids(await index.search({ query: { match_bool_prefix: { title: 'mech keyb' } } })), ['4']);
    await db.close();
  });

  test('multi_match with field boosts, fuzzy matching and simple query strings', async () => {
    const { db, index } = await productIndex();
    const boosted = await index.search({ query: { multi_match: { query: 'speaker', fields: ['title^3', 'description'] } } });
    assert.deepStrictEqual(ids(boosted), ['3']);
    const both = await index.search({ query: { multi_match: { query: 'studio', fields: ['title', 'description'], type: 'most_fields' } } });
    assert.deepStrictEqual(ids(both), ['2']);

    assert.deepStrictEqual(ids(await index.search({ query: { match: { title: { query: 'headphnoes', fuzziness: 'AUTO' } } } })).sort(), ['1', '2']);
    assert.deepStrictEqual(ids(await index.search({ query: { fuzzy: { title: { value: 'keybaord' } } } })), ['4']);

    // Plain string: all text fields, "phrases", +required, -excluded, prefix*
    assert.deepStrictEqual(ids(await index.search('"noise cancelling" -earbuds')), ['1']);
    assert.deepStrictEqual(ids(await index.search('+wireless +speaker')), ['3']);
    assert.deepStrictEqual(ids(await index.search('keyb*')), ['4']);
    await db.close();
  });

  test('exact filters: term, terms, range, exists, prefix, wildcard, ids', async () => {
    const { db, index } = await productIndex();
    assert.deepStrictEqual(ids(await index.search({ query: { term: { brand: 'Sonic' } } })).sort(), ['1', '3', '5']);
    assert.deepStrictEqual(ids(await index.search({ query: { term: { brand: 'sonic' } } })), [], 'keyword terms are exact');
    assert.deepStrictEqual(ids(await index.search({ query: { terms: { tags: ['studio', 'computer'] } } })).sort(), ['2', '4']);
    assert.deepStrictEqual(ids(await index.search({ query: { term: { inStock: false } } })), ['3']);
    assert.deepStrictEqual(ids(await index.search({ query: { range: { price: { gte: 89, lt: 149 } } } })).sort(), ['2', '4']);
    assert.deepStrictEqual(ids(await index.search({ query: { range: { price: { gt: 89, lte: 149 } } } })).sort(), ['4', '5']);
    assert.deepStrictEqual(ids(await index.search({ query: { range: { released: { gte: '2026-03-01' } } } })).sort(), ['1', '4']);
    assert.deepStrictEqual(ids(await index.search({ query: { term: { price: 89 } } })), ['2']);
    assert.deepStrictEqual(ids(await index.search({ query: { exists: { field: 'rating' } } })).sort(), ['1', '2', '3', '4']);
    assert.deepStrictEqual(ids(await index.search({ query: { prefix: { brand: 'Ac' } } })), ['2']);
    assert.deepStrictEqual(ids(await index.search({ query: { wildcard: { 'title.keyword': '*Speak?r' } } })), ['3']);
    assert.deepStrictEqual(ids(await index.search({ query: { ids: { values: ['4', '99'] } } })), ['4']);
    assert.deepStrictEqual(ids(await index.search({ query: { term: { 'title.keyword': 'Mechanical Keyboard' } } })), ['4']);
    await db.close();
  });

  test('bool combines must, should, filter and must_not', async () => {
    const { db, index } = await productIndex();
    const r = await index.search({
      query: {
        bool: {
          must: [{ match: { description: 'wireless' } }],
          filter: [{ term: { inStock: true } }, { range: { price: { lt: 180 } } }],
          must_not: [{ term: { tags: 'outdoor' } }],
        },
      },
    });
    assert.deepStrictEqual(ids(r), ['5']);

    const should = await index.search({ query: { bool: { should: [{ term: { brand: 'Keyz' } }, { term: { brand: 'Acoustica' } }] } } });
    assert.deepStrictEqual(ids(should).sort(), ['2', '4']);
    const msm = await index.search({ query: { bool: { should: [{ term: { tags: 'audio' } }, { term: { tags: 'wireless' } }, { term: { brand: 'Sonic' } }], minimum_should_match: 3 } } });
    assert.deepStrictEqual(ids(msm).sort(), ['1', '3', '5']);
    const onlyNot = await index.search({ query: { bool: { must_not: { term: { brand: 'Sonic' } } } } });
    assert.deepStrictEqual(ids(onlyNot).sort(), ['2', '4']);
    const constant = await index.search({ query: { constant_score: { filter: { term: { brand: 'Sonic' } }, boost: 2 } } });
    assert.ok(constant.hits.hits.every(h => h._score === 2));
    assert.strictEqual(await index.count({ term: { brand: 'Sonic' } }), 3);
    await db.close();
  });
});

describe('Results', () => {
  test('sorting, paging and _source filtering', async () => {
    const { db, index } = await productIndex();
    const cheap = await index.search({ sort: [{ price: 'asc' }], size: 2 });
    assert.deepStrictEqual(ids(cheap), ['3', '2']);
    assert.strictEqual(cheap.hits.hits[0]._score, null);
    assert.deepStrictEqual(cheap.hits.hits[0].sort, [59.5]);

    const page2 = await index.search({ sort: [{ price: { order: 'desc' } }], from: 2, size: 2 });
    assert.deepStrictEqual(ids(page2), ['4', '2']);

    // Missing values sort last either way
    const byRating = await index.search({ sort: [{ rating: 'desc' }] });
    assert.deepStrictEqual(ids(byRating), ['4', '1', '3', '2', '5']);
    assert.deepStrictEqual(ids(await index.search({ sort: [{ released: 'asc' }], size: 1 })), ['2']);

    const slim = await index.search({ query: { ids: { values: ['1'] } }, _source: ['title', 'price'] });
    assert.deepStrictEqual(slim.hits.hits[0]._source, { title: 'Wireless Noise Cancelling Headphones', price: 199.99 });
    assert.strictEqual((await index.search({ _source: false })).hits.hits[0]._source, undefined);
    await db.close();
  });

  test('highlighting marks matched words in context', async () => {
    const { db, index } = await productIndex();
    const r = await index.search({
      query: { multi_match: { query: 'noise cancel', fields: ['title', 'description'] } },
      highlight: { fields: ['title', 'description'], pre_tags: ['<b>'], post_tags: ['</b>'] },
    });
    const hit = r.hits.hits.find(h => h._id === '1')!;
    assert.deepStrictEqual(hit.highlight!.title, ['Wireless <b>Noise</b> <b>Cancelling</b> Headphones']);
    assert.match(hit.highlight!.description[0], /<b>noise<\/b> <b>cancelling<\/b>/);

    const long = 'Lorem ipsum dolor sit amet. '.repeat(10) + 'The needle is here. ' + 'Consectetur adipiscing elit. '.repeat(10);
    await index.put('long', { description: long });
    const frag = await index.search({ query: { match: { description: 'needle' } }, highlight: { fields: ['description'], fragment_size: 40 } });
    const text = frag.hits.hits[0].highlight!.description[0];
    assert.ok(text.includes('<em>needle</em>') && text.length < 70, text);
    await db.close();
  });

  test('aggregations: terms with sub-aggregations, range, histogram, date_histogram, stats, cardinality, filter', async () => {
    const { db, index } = await productIndex();
    const r = await index.search({
      size: 0,
      aggs: {
        brands: { terms: { field: 'brand' }, aggs: { avg_price: { avg: { field: 'price' } } } },
        prices: { range: { field: 'price', ranges: [{ to: 100 }, { from: 100, to: 150 }, { from: 150 }] } },
        price_hist: { histogram: { field: 'price', interval: 50 } },
        by_month: { date_histogram: { field: 'released', calendar_interval: 'month' } },
        price_stats: { stats: { field: 'price' } },
        tag_count: { cardinality: { field: 'tags' } },
        in_stock: { filter: { term: { inStock: true } }, aggs: { max_price: { max: { field: 'price' } } } },
      },
    });
    assert.deepStrictEqual(r.hits.hits, []);
    const aggs = r.aggregations!;
    assert.deepStrictEqual(aggs.brands.buckets.map((b: any) => [b.key, b.doc_count]), [['Sonic', 3], ['Acoustica', 1], ['Keyz', 1]]);
    assert.ok(Math.abs(aggs.brands.buckets[0].avg_price.value - (199.99 + 59.5 + 149) / 3) < 1e-9);
    assert.deepStrictEqual(aggs.prices.buckets.map((b: any) => b.doc_count), [2, 2, 1]);
    assert.deepStrictEqual(aggs.price_hist.buckets.map((b: any) => [b.key, b.doc_count]), [[50, 2], [100, 2], [150, 1]]);
    assert.deepStrictEqual(aggs.by_month.buckets.map((b: any) => [b.key_as_string.slice(0, 7), b.doc_count]), [['2025-11', 1], ['2026-01', 1], ['2026-02', 1], ['2026-03', 2]]);
    assert.deepStrictEqual([aggs.price_stats.count, aggs.price_stats.min, aggs.price_stats.max], [5, 59.5, 199.99]);
    assert.strictEqual(aggs.tag_count.value, 5); // audio, wireless, studio, outdoor, computer
    assert.strictEqual(aggs.in_stock.doc_count, 4);
    assert.strictEqual(aggs.in_stock.max_price.value, 199.99);

    // Aggregations only see documents that match the query
    const sonic = await index.search({ query: { term: { brand: 'Sonic' } }, aggs: { tags: { terms: { field: 'tags', size: 2 } } } });
    assert.deepStrictEqual(sonic.aggregations!.tags.buckets.map((b: any) => [b.key, b.doc_count]), [['audio', 3], ['wireless', 3]]);
    assert.strictEqual(sonic.aggregations!.tags.sum_other_doc_count, 1);
    await db.close();
  });

  test('autocomplete suggestions', async () => {
    const { db, index } = await productIndex();
    assert.deepStrictEqual((await index.suggest('description', 'wir')).map(s => s.text), ['wireless']);
    assert.deepStrictEqual((await index.suggest('description', 'wireless'))[0], { text: 'wireless', freq: 2 });
    assert.deepStrictEqual((await index.suggest('title.keyword', 'Noise')).map(s => s.text), ['Noise Cancelling Earbuds']);
    assert.deepStrictEqual(await index.suggest('description', 'zzz'), []);
    await db.close();
  });
});

describe('Index maintenance', () => {
  test('dynamic mapping, updates and deletes keep the index exact', async () => {
    const db = new Antopus(':memory:');
    const notes = await db.search.createIndex('notes');
    await notes.put('a', { text: 'Quarterly report draft', author: { name: 'Ada' }, pages: 12, created: '2026-05-01T10:00:00Z' });
    assert.deepStrictEqual(notes.mappings, {
      text: { type: 'text', keyword: true },
      'author.name': { type: 'text', keyword: true },
      pages: { type: 'number' },
      created: { type: 'date' },
    });
    assert.deepStrictEqual(ids(await notes.search({ query: { match: { 'author.name': 'ada' } } })), ['a']);
    assert.deepStrictEqual(ids(await notes.search({ query: { term: { 'author.name.keyword': 'Ada' } } })), ['a']);

    // Replacing a document removes its old terms
    await notes.put('a', { text: 'Final annual summary', pages: 3 });
    assert.strictEqual((await notes.search({ query: { match: { text: 'quarterly' } } })).hits.total.value, 0);
    assert.deepStrictEqual(ids(await notes.search({ query: { match: { text: 'annual' } } })), ['a']);
    assert.deepStrictEqual(ids(await notes.search({ query: { range: { pages: { lte: 5 } } } })), ['a']);
    assert.strictEqual((await notes.search({ query: { range: { pages: { gte: 10 } } } })).hits.total.value, 0);

    const id = await notes.add({ text: 'another annual thing' });
    assert.strictEqual(notes.docCount, 2);
    assert.strictEqual((await notes.suggest('text', 'annual'))[0].freq, 2);
    assert.strictEqual(await notes.delete(id), true);
    assert.strictEqual(await notes.delete(id), false);
    assert.strictEqual(notes.docCount, 1);
    assert.strictEqual((await notes.suggest('text', 'annual'))[0].freq, 1);
    assert.deepStrictEqual(await notes.get('a'), { text: 'Final annual summary', pages: 3 });
    await db.close();
  });

  test('strict mappings ignore unmapped fields; bad input is rejected', async () => {
    const db = new Antopus(':memory:');
    const strict = await db.search.createIndex('strict', { mappings: { title: 'text' }, dynamic: false });
    await strict.put(1, { title: 'hello world', secret: 'not indexed' });
    assert.strictEqual((await strict.search({ query: { match: { secret: 'indexed' } } })).hits.total.value, 0);
    assert.deepStrictEqual((await strict.get(1)).secret, 'not indexed', 'still stored');
    await assert.rejects(() => db.search.createIndex('Bad Name'), /Invalid index name/);
    await assert.rejects(() => db.search.createIndex('strict'), /already exists/);
    await assert.rejects(() => strict.search({ query: { nope: {} } }), /Unsupported query type/);
    await assert.rejects(() => strict.put('x', [] as any), /JSON object/);
    assert.ok(await db.search.dropIndex('strict'));
    assert.ok(!(await db.getTables()).some(t => t.startsWith('_search_strict')));
    await db.close();
  });
});

describe('Vector search', () => {
  // Tiny 3-d "embeddings": [animal, vehicle, food]
  const ITEMS = [
    { id: 'cat', doc: { name: 'cat', kind: 'animal', text: 'a small furry pet', vec: [0.9, 0.1, 0.05] } },
    { id: 'dog', doc: { name: 'dog', kind: 'animal', text: 'a loyal pet that barks', vec: [0.85, 0.15, 0.1] } },
    { id: 'car', doc: { name: 'car', kind: 'vehicle', text: 'drives on roads', vec: [0.05, 0.95, 0.0] } },
    { id: 'bike', doc: { name: 'bike', kind: 'vehicle', text: 'two wheels, pedal powered', vec: [0.1, 0.8, 0.05] } },
    { id: 'pizza', doc: { name: 'pizza', kind: 'food', text: 'cheese on a crust, a pet favourite', vec: [0.1, 0.0, 0.95] } },
  ];

  async function vectorIndex(similarity: 'cosine' | 'dot_product' | 'l2_norm' = 'cosine') {
    const db = new Antopus(':memory:');
    const index = await db.search.createIndex('things', { mappings: { vec: { type: 'vector', dims: 3, similarity }, kind: 'keyword', text: 'text' } });
    await index.bulk(ITEMS);
    return { db, index };
  }

  test('knn finds the nearest vectors, exactly scored', async () => {
    const { db, index } = await vectorIndex();
    const r = await index.search({ knn: { field: 'vec', query_vector: [1, 0.1, 0], k: 2 } });
    assert.deepStrictEqual(ids(r), ['cat', 'dog']);
    const cos = (0.9 + 0.01) / (Math.hypot(1, 0.1) * Math.hypot(0.9, 0.1, 0.05));
    assert.ok(Math.abs(r.hits.hits[0]._score! - (1 + cos) / 2) < 1e-5);
    // Vectors come back in _source although they are stored separately
    assert.deepStrictEqual(r.hits.hits[0]._source.vec, [0.9, 0.1, 0.05]);
    assert.deepStrictEqual((await index.get('car')).vec, [0.05, 0.95, 0]);

    const filtered = await index.search({ knn: { field: 'vec', query_vector: [1, 0.1, 0], k: 2, filter: { term: { kind: 'vehicle' } } } });
    assert.deepStrictEqual(ids(filtered), ['bike', 'car']);
    const close = await index.search({ knn: { field: 'vec', query_vector: [1, 0, 0], k: 5, similarity: 0.97 } });
    assert.deepStrictEqual(ids(close), ['cat', 'dog']);
    await db.close();
  });

  test('all similarities rank the same obvious neighbour first; bad vectors are rejected', async () => {
    for (const sim of ['cosine', 'dot_product', 'l2_norm'] as const) {
      const { db, index } = await vectorIndex(sim);
      assert.strictEqual(ids(await index.search({ knn: { field: 'vec', query_vector: [0.1, 0.05, 0.9], k: 1 } }))[0], 'pizza', sim);
      await assert.rejects(index.put('x', { vec: [1, 2] }), /3 dimensions/);
      await assert.rejects(index.search({ knn: { field: 'kind', query_vector: [1, 0, 0] } }), /not a vector field/);
      await db.close();
    }
  });

  test('hybrid search adds text and vector scores, or fuses rankings (RRF)', async () => {
    const { db, index } = await vectorIndex();
    const summed = await index.search({ query: { match: { text: 'pet' } }, knn: { field: 'vec', query_vector: [0.1, 0.0, 1], k: 1 } });
    // "pet" matches cat, dog and pizza; pizza is also the nearest vector, so it wins
    assert.strictEqual(ids(summed)[0], 'pizza');
    assert.deepStrictEqual(ids(summed).sort(), ['cat', 'dog', 'pizza']);

    const rrf = await index.search({
      query: { match: { text: 'wheels' } },
      knn: { field: 'vec', query_vector: [0, 1, 0], k: 2 },
      rank: { rrf: { rank_constant: 60 } },
    });
    assert.strictEqual(ids(rrf)[0], 'bike', 'first in the text ranking and second in the vector ranking');
    assert.ok(Math.abs(rrf.hits.hits[0]._score! - (1 / 61 + 1 / 62)) < 1e-6);
    // Updates and deletes keep the vector index exact
    await index.put('car', { name: 'car', kind: 'vehicle', vec: [0.9, 0.1, 0.0] });
    assert.deepStrictEqual(ids(await index.search({ knn: { field: 'vec', query_vector: [0, 1, 0], k: 1 } })), ['bike']);
    await index.delete('bike');
    assert.deepStrictEqual(ids(await index.search({ knn: { field: 'vec', query_vector: [0, 1, 0], k: 1 } })), ['dog']);
    await db.close();
  });

  test('a larger random set: knn agrees with a brute-force exact ranking', async () => {
    const db = new Antopus(':memory:');
    const index = await db.search.createIndex('rand', { mappings: { v: { type: 'vector', dims: 32 } } });
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
    const docs = Array.from({ length: 1500 }, (_, i) => ({ id: String(i), doc: { v: Array.from({ length: 32 }, rnd) } }));
    await index.bulk(docs);
    const q = Array.from({ length: 32 }, rnd);
    const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
    const truth = docs.map(d => ({ id: d.id, s: cos(q, d.doc.v) })).sort((a, b) => b.s - a.s).slice(0, 10).map(d => d.id);
    const found = ids(await index.search({ knn: { field: 'v', query_vector: q, k: 10 }, size: 10 }));
    assert.deepStrictEqual(found, truth);
    await db.close();
  });
});

describe('Geo search', () => {
  const CITIES = [
    { id: 'ams', doc: { name: 'Amsterdam', location: { lat: 52.3676, lon: 4.9041 }, population: 921 } },
    { id: 'rtm', doc: { name: 'Rotterdam', location: [4.4777, 51.9244], population: 655 } },
    { id: 'utr', doc: { name: 'Utrecht', location: '52.0907,5.1214', population: 361 } },
    { id: 'par', doc: { name: 'Paris', location: { lat: 48.8566, lon: 2.3522 }, population: 2161 } },
    { id: 'nyc', doc: { name: 'New York', location: { lat: 40.7128, lon: -74.006 }, population: 8336 } },
    { id: 'fiji', doc: { name: 'Suva', location: { lat: -18.1248, lon: 178.4501 }, population: 93 } },
    { id: 'samoa', doc: { name: 'Apia', location: { lat: -13.8333, lon: -171.7667 }, population: 37 } },
  ];

  async function geoIndex() {
    const db = new Antopus(':memory:');
    const index = await db.search.createIndex('cities', { mappings: { location: 'geo_point', name: 'text', population: 'number' } });
    await index.bulk(CITIES);
    return { db, index };
  }

  test('geo_distance and distance sorting', async () => {
    const { db, index } = await geoIndex();
    const ams = { lat: 52.3676, lon: 4.9041 };
    const near = await index.search({ query: { geo_distance: { distance: '60km', location: ams } }, sort: [{ _geo_distance: { location: ams, order: 'asc', unit: 'km' } }] });
    assert.deepStrictEqual(ids(near), ['ams', 'utr', 'rtm']);
    assert.ok((near.hits.hits[0].sort![0] as number) < 0.001, 'points are stored to about a centimeter');
    assert.ok(Math.abs((near.hits.hits[1].sort![0] as number) - 34.16) < 0.01, String(near.hits.hits[1].sort));
    assert.deepStrictEqual(ids(await index.search({ query: { geo_distance: { distance: '10km', location: ams } } })), ['ams']);
    assert.strictEqual((await index.search({ query: { geo_distance: { distance: '500km', location: '52.37,4.90' } } })).hits.total.value, 4);
    // Huge radius: everything except the Pacific
    assert.strictEqual((await index.search({ query: { geo_distance: { distance: '7000km', location: ams } } })).hits.total.value, 5);
    await db.close();
  });

  test('geo_bounding_box, including boxes across the date line', async () => {
    const { db, index } = await geoIndex();
    const nl = await index.search({ query: { geo_bounding_box: { location: { top_left: { lat: 53.6, lon: 3.3 }, bottom_right: { lat: 50.7, lon: 7.3 } } } } });
    assert.deepStrictEqual(ids(nl).sort(), ['ams', 'rtm', 'utr']);
    const pacific = await index.search({ query: { geo_bounding_box: { location: { top: -10, left: 170, bottom: -20, right: -170 } } } });
    assert.deepStrictEqual(ids(pacific).sort(), ['fiji', 'samoa']);
    await assert.rejects(index.put('bad', { location: { lat: 95, lon: 0 } }), /latitude/);
    await db.close();
  });
});

describe('Custom scoring', () => {
  test('function_score: field_value_factor, decay, filters with weights, modes', async () => {
    const { db, index } = await productIndex();
    // Popularity: rating boosts relevance
    const popular = await index.search({
      query: { function_score: { query: { match: { tags: 'audio' } }, field_value_factor: { field: 'rating', modifier: 'none', missing: 1 }, boost_mode: 'replace' } },
    });
    assert.deepStrictEqual(ids(popular), ['1', '3', '2', '5']);
    assert.strictEqual(popular.hits.hits[0]._score, 4.6);

    // Price closest to 100 wins (gauss decay); filters with weights
    const near100 = await index.search({ query: { function_score: { gauss: { price: { origin: 100, scale: 50 } }, boost_mode: 'replace' } } });
    assert.deepStrictEqual(ids(near100).slice(0, 2), ['2', '4']);
    const weighted = await index.search({
      query: {
        function_score: {
          functions: [{ filter: { term: { brand: 'Keyz' } }, weight: 10 }, { filter: { term: { inStock: true } }, weight: 2 }],
          score_mode: 'sum',
          boost_mode: 'replace',
        },
      },
    });
    assert.strictEqual(weighted.hits.hits[0]._id, '4');
    assert.strictEqual(weighted.hits.hits[0]._score, 12);
    assert.strictEqual(weighted.hits.hits.find(h => h._id === '3')!._score, 1, 'no function applies: 1');

    // Recency on dates, and min_score
    const recent = await index.search({ query: { function_score: { exp: { released: { origin: '2026-04-01', scale: '30d' } }, boost_mode: 'replace', min_score: 0.5 } } });
    assert.deepStrictEqual(ids(recent), ['4', '1']);

    // Random scores repeat for the same seed
    const r1 = ids(await index.search({ query: { function_score: { random_score: { seed: 42 } } } }));
    const r2 = ids(await index.search({ query: { function_score: { random_score: { seed: 42 } } } }));
    assert.deepStrictEqual(r1, r2);
    await db.close();
  });

  test('script_score takes a function (never text)', async () => {
    const { db, index } = await productIndex();
    const r = await index.search({
      query: { script_score: { query: { term: { brand: 'Sonic' } }, script: (doc: { values(field: string): unknown[] }) => 1000 - (doc.values('price')[0] as number) } },
    });
    assert.deepStrictEqual(ids(r), ['3', '5', '1']);
    assert.strictEqual(r.hits.hits[0]._score, 940.5);
    await assert.rejects(index.search({ query: { script_score: { query: { match_all: {} }, script: { source: 'doc.price * 2' } } } }), /JavaScript functions/);
    const minScore = await index.search({ query: { match: { description: 'wireless' } }, min_score: 1 });
    assert.ok(minScore.hits.hits.every(h => h._score! >= 1));
    await db.close();
  });
});

describe('Index definitions in code', () => {
  test('defineIndex is idempotent and rebuilds when the definition changes', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, author TEXT, secret TEXT);');
    await db.run('INSERT INTO books (id, title, author, secret) VALUES (1, ?, ?, ?), (2, ?, ?, ?);', ['Dune', 'Herbert', 'spice', 'Emma', 'Austen', 'tea']);
    const def = { source: { table: 'books' }, fields: ['title', 'author'] };
    const a = await db.search.defineIndex('books', def);
    const b = await db.search.defineIndex('books', def);
    assert.strictEqual(await a.count(), 2);
    assert.strictEqual(await b.count({ match: { secret: 'spice' } }), 0, 'fields outside the list are not indexed');
    assert.deepStrictEqual(await b.get(1), { title: 'Dune', author: 'Herbert' });

    // Changing the definition rebuilds the index
    await db.search.defineIndex('books', { source: { table: 'books' }, fields: ['title', 'secret'] });
    assert.strictEqual(await b.count({ match: { secret: 'spice' } }), 1);
    assert.strictEqual(await b.count({ match: { author: 'herbert' } }), 0);
    await db.close();
  });

  test('transform shapes documents; without it the index catches up later', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-transform-'));
    const file = path.join(dir, 't.db');
    let db = new Antopus(file);
    await db.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, first TEXT, last TEXT, active BOOLEAN);');
    await db.run('INSERT INTO people (id, first, last, active) VALUES (1, ?, ?, ?), (2, ?, ?, ?);', ['Ada', 'Lovelace', true, 'Old', 'Account', false]);
    const transform = (row: any) => (row.active ? { name: `${row.first} ${row.last}` } : null);
    let index = await db.search.defineIndex('people', { source: { table: 'people' }, transform });
    assert.deepStrictEqual(ids(await index.search('lovelace')), ['1']);
    assert.strictEqual(await index.count(), 1, 'inactive people are left out');
    await db.close();

    // The app did not define the transform yet: writes still work, the index is marked stale
    db = new Antopus(file);
    await db.run('INSERT INTO people (id, first, last, active) VALUES (3, ?, ?, ?);', ['Grace', 'Hopper', true]);
    assert.ok((await db.search.listIndexes())[0].stale);
    index = await db.search.defineIndex('people', { source: { table: 'people' }, transform });
    assert.deepStrictEqual(ids(await index.search('hopper')), ['3']);
    assert.ok(!(await db.search.listIndexes())[0].stale);
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('concurrent put() calls are written together; a bad one does not fail the rest', async () => {
    const db = new Antopus(':memory:');
    const index = await db.search.createIndex('batch', { mappings: { v: { type: 'vector', dims: 2 } } });
    const results = await Promise.allSettled([
      ...Array.from({ length: 50 }, (_, i) => index.put(i, { title: `doc ${i}`, v: [1, i] })),
      index.put('bad', { title: 'broken', v: [1] }),
    ]);
    assert.strictEqual(results.filter(r => r.status === 'fulfilled').length, 50);
    assert.match(String((results.at(-1) as PromiseRejectedResult).reason), /2 dimensions/);
    assert.strictEqual(await index.count(), 50);
    assert.strictEqual((await index.suggest('title', 'do'))[0].freq, 50);
    await db.close();
  });
});

describe('Search indexes on disk and in sync with data', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-search-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('indexes survive close/reopen and compaction', async () => {
    const file = path.join(dir, 's.db');
    let { db } = await productIndex(new Antopus(file));
    await db.close();

    // The handle works straight away, before the database has finished opening
    db = new Antopus(file);
    const index = db.search.index('products');
    assert.strictEqual(await index.count(), 5);
    assert.strictEqual(index.docCount, 5);
    assert.deepStrictEqual(ids(await index.search({ query: { match: { title: 'keyboard' } } })), ['4']);
    await db.close();

    await Antopus.compact(file);
    db = new Antopus(file);
    assert.deepStrictEqual(ids(await db.search.index('products').search('"bluetooth speaker"')), ['3']);
    await db.close();
  });

  test('an index on a SQL table follows inserts, updates and deletes, also after reopening', async () => {
    const file = path.join(dir, 't.db');
    let db = new Antopus(file);
    await db.exec('CREATE TABLE articles (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body TEXT, views INTEGER);');
    await db.run('INSERT INTO articles (title, body, views) VALUES (?, ?, ?);', ['Getting started with Antopus', 'An embedded database in TypeScript.', 10]);
    const index = await db.search.createIndex('articles', { source: { table: 'articles' }, mappings: { title: { type: 'text', analyzer: 'english' }, body: 'text', views: 'number' } });
    assert.strictEqual(index.docCount, 1, 'existing rows are indexed');

    await db.run('INSERT INTO articles (title, body, views) VALUES (?, ?, ?);', ['Search indexes', 'Full-text search with BM25 ranking.', 5]);
    assert.deepStrictEqual(ids(await index.search('ranking')), ['2']);
    await db.run('UPDATE articles SET body = ? WHERE id = ?;', ['Now about relevance tuning.', 2]);
    assert.strictEqual((await index.search('ranking')).hits.total.value, 0);
    assert.deepStrictEqual(ids(await index.search('relevance')), ['2']);
    await assert.rejects(() => index.put('9', { title: 'x' }), /follows table "articles"/);
    await db.close();

    // After reopening, writes are picked up right away (the index listens before any statement runs)
    db = new Antopus(file);
    await db.run('DELETE FROM articles WHERE id = ?;', [1]);
    await db.run('INSERT INTO articles (title, body, views) VALUES (?, ?, ?);', ['Searching tips', 'Use phrases.', 1]);
    const reopened = db.search.index('articles');
    assert.deepStrictEqual(ids(await reopened.search({ query: { match: { title: 'search' } } })).sort(), ['2', '3']);
    assert.strictEqual(reopened.docCount, 2);
    await reopened.reindex();
    assert.strictEqual(reopened.docCount, 2);
    assert.deepStrictEqual(ids(await reopened.search({ query: { range: { views: { gte: 5 } } } })), ['2']);
    await db.close();
  });

  test('an index on a collection follows its documents', async () => {
    const db = new Antopus(':memory:');
    const recipes = db.collection('recipes');
    await recipes.insert({ _id: 'soup', name: 'Tomato soup', ingredients: ['tomato', 'basil'] });
    const index = await db.search.createIndex('recipes', { source: { collection: 'recipes' } });
    assert.deepStrictEqual(ids(await index.search('tomato')), ['soup']);

    await recipes.insert({ _id: 'salad', name: 'Caprese salad', ingredients: ['tomato', 'mozzarella', 'basil'] });
    assert.deepStrictEqual(ids(await index.search({ query: { term: { 'ingredients.keyword': 'mozzarella' } } })), ['salad']);
    await recipes.delete({ _id: 'soup' });
    assert.deepStrictEqual(ids(await index.search('tomato')), ['salad']);
    const facets = await index.search({ size: 0, aggs: { ing: { terms: { field: 'ingredients.keyword' } } } });
    assert.deepStrictEqual(facets.aggregations!.ing.buckets.map((b: any) => b.key).sort(), ['basil', 'mozzarella', 'tomato']);
    await db.close();
  });
});
