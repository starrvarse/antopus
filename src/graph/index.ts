// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
export { Graph } from './graph.js';
export type * from './graph.js';
export { GraphError } from './values.js';
export type { GraphErrorCode, GraphScalar } from './values.js';
export { GRAPH_TABLE_PREFIX, GRAPH_TABLES } from './store.js';
export type { GraphHook, GraphChange, PendingGraphRecord } from './store.js';
// Types the graph's declarations refer to (internal plumbing, exported so type files can name them)
export type { Catalog, TableSchema } from '../engine/catalog.js';
export type { QueryExecutor } from '../engine/executor.js';
export type { Row } from '../engine/values.js';
