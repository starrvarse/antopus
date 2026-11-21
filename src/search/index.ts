// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The `@bigsur/antopus/search` entry point: full-text search (Elasticsearch-style indexes,
 * BM25, facets, highlighting), its HTTP handler, analyzers, geo helpers and the HNSW index.
 * The same classes as the root entry (one copy in the build), so instanceof works across both.
 */
export * from './engine.js';
export * from './analyzer.js';
export * from './http.js';
export * from './geo.js';
export { Hnsw, DEFAULT_HNSW } from './hnsw.js';
export type { HnswParams, HnswNode, HnswStorage, StoredVector } from './hnsw.js';
// Types the search declarations refer to (internal plumbing, exported so type files can name them)
export type { Catalog } from '../engine/catalog.js';
export type { QueryExecutor } from '../engine/executor.js';
export type { Transaction, TransactionManager } from '../storage/transactions.js';
