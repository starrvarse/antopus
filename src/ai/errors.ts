// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/** Errors of the AI layer (embedders, chat models, vector indexes, tools, MCP) */

export type AiErrorCode =
  /** A provider answered with an error, or not at all */
  | 'PROVIDER'
  /** A provider did not answer in time */
  | 'TIMEOUT'
  /** A provider's answer did not have the expected shape */
  | 'BAD_RESPONSE'
  /** A vector index was built with another embedding model: db.ai.reindex() is needed */
  | 'MODEL_MISMATCH'
  /** Vectors of the wrong length */
  | 'DIMS'
  /** Something that needs a chat model (db.ask) without one configured */
  | 'NO_CHAT_MODEL'
  /** Wrong arguments or options */
  | 'VALIDATION'
  /** A tool refused (read-only, out of scope, secret column, ...) */
  | 'REFUSED'
  /** A limit was reached (steps, time, size) */
  | 'LIMIT'
  /** A network call was asked for while the write lock is held */
  | 'IN_TRANSACTION';

export class AiError extends Error {
  constructor(public readonly code: AiErrorCode, message: string, public readonly status?: number) {
    super(message);
    this.name = 'AiError';
  }
}
