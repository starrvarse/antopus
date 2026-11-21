// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Embedders: turn texts into vectors. Any function `(texts) => Promise<number[][]>` with
 * `{ model, dims }` on it works; these are ready-made ones, built on plain fetch (no SDKs, no
 * dependencies). Every remote embedder retries on 429 and 5xx with backoff, times out, sends
 * texts in batches, and never puts the API key in an error message.
 *
 * Note what an embedder sees: the text of every field marked `embed` (and every graph property
 * indexed with indexProperty) is sent to it. With a remote provider that text leaves the
 * machine; basic() and local servers (Ollama, LM Studio, llama.cpp) keep it here.
 */
import { createHash } from 'node:crypto';
import { AiError } from './errors.js';
import { postJson, joinUrl, keyFrom, type HttpOptions } from './http.js';

/** What the text is for: some providers embed questions and documents differently */
export type EmbedKind = 'document' | 'query';

/**
 * An embedder: a function from texts to vectors (one per text, all the same length), with the
 * name of its model (stored with every vector index, so a change of model is noticed) and its
 * number of dimensions when known.
 */
export interface Embedder {
  (texts: string[], opts?: { kind?: EmbedKind; signal?: AbortSignal }): Promise<number[][]>;
  /** Identifies the model, e.g. "openai:text-embedding-3-small". Vectors of different models never mix. */
  model: string;
  /** Length of the vectors, when known in advance */
  dims?: number;
  /** Texts per request (the adapter splits bigger calls) */
  batchSize?: number;
  /** True when no network is involved (basic()): such an embedder may run inside a transaction */
  local?: boolean;
}

/** What the `ai.embed` option accepts: an Embedder, or an object with an embed function */
export type EmbedderInput =
  | Embedder
  | ((texts: string[]) => Promise<number[][]>)
  | { embed: (texts: string[], opts?: { kind?: EmbedKind; signal?: AbortSignal }) => Promise<number[][]>; model: string; dims?: number; batchSize?: number; local?: boolean };

function make(fn: (texts: string[], opts?: { kind?: EmbedKind; signal?: AbortSignal }) => Promise<number[][]>, meta: { model: string; dims?: number; batchSize?: number; local?: boolean }): Embedder {
  const batchSize = meta.batchSize ?? 64;
  const run = async (texts: string[], opts?: { kind?: EmbedKind; signal?: AbortSignal }): Promise<number[][]> => {
    if (!Array.isArray(texts) || texts.some(t => typeof t !== 'string')) throw new AiError('VALIDATION', `${meta.model}: embed takes a list of strings`);
    const out: number[][] = [];
    for (let at = 0; at < texts.length; at += batchSize) {
      const batch = texts.slice(at, at + batchSize);
      const vectors = await fn(batch, opts);
      checkVectors(meta.model, vectors, batch.length, meta.dims);
      out.push(...vectors);
    }
    return out;
  };
  return Object.assign(run, { model: meta.model, ...(meta.dims !== undefined ? { dims: meta.dims } : {}), batchSize, local: meta.local === true });
}

/** Vectors as the provider sent them must be one per text, of numbers, all of one length */
export function checkVectors(model: string, vectors: unknown, count: number, dims?: number): asserts vectors is number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new AiError('BAD_RESPONSE', `${model}: expected ${count} vectors, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}`);
  }
  let length = dims;
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length === 0 || v.some(x => typeof x !== 'number' || !Number.isFinite(x))) {
      throw new AiError('BAD_RESPONSE', `${model}: a vector is not a list of finite numbers`);
    }
    if (length === undefined) length = v.length;
    if (v.length !== length) throw new AiError('DIMS', `${model}: expected vectors of ${length} numbers, got ${v.length}`);
  }
}

/** Turn the ai.embed option into an Embedder */
export function toEmbedder(input: EmbedderInput | undefined): Embedder {
  if (input === undefined) return basic();
  if (typeof input === 'function') {
    const meta = input as Partial<Embedder>;
    if (typeof meta.model === 'string' && meta.model) return input as Embedder;
    // A bare function: it gets a name from its code, so a different function is noticed as a different model
    const id = createHash('sha256').update(String(input)).digest('hex').slice(0, 12);
    return make(input as (texts: string[]) => Promise<number[][]>, { model: `custom:${id}`, dims: meta.dims });
  }
  if (input && typeof input === 'object' && typeof input.embed === 'function') {
    if (typeof input.model !== 'string' || !input.model) throw new AiError('VALIDATION', 'ai.embed: give the model name ({ embed, model, dims })');
    return make(input.embed.bind(input), { model: input.model, dims: input.dims, batchSize: input.batchSize, local: input.local });
  }
  throw new AiError('VALIDATION', 'ai.embed must be an embedder (embedders.openai(...), ...) or a function (texts) => Promise<number[][]>');
}

// ---------- basic(): offline, built in ----------

const BASIC_DIMS = 256;

function fnv1a(text: string, seed: number): number {
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** basic()'s vector for one text: hashed words and character 3-grams, L2-normalised */
export function basicVector(text: string, dims = BASIC_DIMS): number[] {
  const v = new Float64Array(dims);
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const add = (token: string, weight: number) => {
    const h = fnv1a(token, 0);
    const sign = fnv1a(token, 7) & 1 ? 1 : -1;
    v[h % dims] += sign * weight;
  };
  for (const w of words) {
    add('w:' + w, 1);
    const padded = ` ${w} `;
    for (let i = 0; i + 3 <= padded.length; i++) add('g:' + padded.slice(i, i + 3), 0.5);
  }
  let norm = 0;
  for (let i = 0; i < dims; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  return Array.from(v, x => x / norm);
}

export const embedders = {
  /**
   * Built in and offline (the default when no embedder is configured): words and character
   * 3-grams hashed into 256 numbers. It matches similar wording, not meaning: "car" finds
   * "cars" and "card", not "automobile". Use a real model for meaning.
   */
  basic(opts: { dims?: number } = {}): Embedder {
    const dims = opts.dims ?? BASIC_DIMS;
    if (!Number.isInteger(dims) || dims < 16 || dims > 4096) throw new AiError('VALIDATION', `basic(): dims must be a whole number from 16 to 4096, got ${dims}`);
    return make(async texts => texts.map(t => basicVector(t, dims)), { model: `basic:v1:${dims}`, dims, batchSize: 1024, local: true });
  },

  /**
   * Any server with an OpenAI-style `POST <baseUrl>/embeddings` ({ model, input } ->
   * { data: [{ embedding }] }): LM Studio (http://localhost:1234/v1), llama.cpp's server
   * (http://localhost:8080/v1), vLLM, LocalAI, Together, Mistral, Fireworks, and more.
   */
  openaiCompatible(opts: { baseUrl: string; model: string; apiKey?: string; dims?: number; batchSize?: number; provider?: string; sendDimensions?: boolean } & HttpOptions): Embedder {
    if (typeof opts?.baseUrl !== 'string' || !/^https?:\/\//.test(opts.baseUrl)) throw new AiError('VALIDATION', 'openaiCompatible: baseUrl must be an http(s) URL');
    if (typeof opts.model !== 'string' || !opts.model) throw new AiError('VALIDATION', 'openaiCompatible: model is required');
    const provider = opts.provider ?? 'openai-compatible';
    const key = opts.apiKey;
    return make(
      async (texts, call) => {
        const res = await postJson(
          {
            provider,
            url: joinUrl(opts.baseUrl, 'embeddings'),
            headers: key ? { authorization: `Bearer ${key}` } : {},
            body: { model: opts.model, input: texts, ...(opts.sendDimensions && opts.dims ? { dimensions: opts.dims } : {}), encoding_format: 'float' },
            secrets: [key],
            signal: call?.signal,
          },
          opts
        );
        const data = res?.data;
        if (!Array.isArray(data)) throw new AiError('BAD_RESPONSE', `${provider}: the answer has no "data" list`);
        const sorted = [...data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
        return sorted.map(d => d?.embedding);
      },
      { model: `${provider}:${opts.model}`, dims: opts.dims, batchSize: opts.batchSize ?? 64 }
    );
  },

  /** OpenAI (https://api.openai.com/v1). Key: apiKey or OPENAI_API_KEY. Default model text-embedding-3-small (1536 dims). */
  openai(opts: { apiKey?: string; model?: string; dims?: number; baseUrl?: string; batchSize?: number } & HttpOptions = {}): Embedder {
    const apiKey = keyFrom(opts.apiKey, 'OPENAI_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'embedders.openai: give apiKey or set OPENAI_API_KEY');
    const model = opts.model ?? 'text-embedding-3-small';
    const known: Record<string, number> = { 'text-embedding-3-small': 1536, 'text-embedding-3-large': 3072, 'text-embedding-ada-002': 1536 };
    return embedders.openaiCompatible({ ...opts, baseUrl: opts.baseUrl ?? 'https://api.openai.com/v1', model, apiKey, dims: opts.dims ?? known[model], provider: 'openai', sendDimensions: opts.dims !== undefined });
  },

  /** Ollama (local, http://localhost:11434): POST /api/embed. Default model nomic-embed-text. */
  ollama(opts: { model?: string; baseUrl?: string; dims?: number; batchSize?: number } & HttpOptions = {}): Embedder {
    const model = opts.model ?? 'nomic-embed-text';
    const baseUrl = opts.baseUrl ?? process.env.OLLAMA_HOST ?? 'http://localhost:11434';
    return make(
      async (texts, call) => {
        const res = await postJson({ provider: 'ollama', url: joinUrl(withScheme(baseUrl), 'api/embed'), headers: {}, body: { model, input: texts }, secrets: [], signal: call?.signal }, opts, 120_000);
        if (!Array.isArray(res?.embeddings)) throw new AiError('BAD_RESPONSE', 'ollama: the answer has no "embeddings" list');
        return res.embeddings;
      },
      { model: `ollama:${model}`, dims: opts.dims, batchSize: opts.batchSize ?? 32 }
    );
  },

  /** Google Gemini. Key: apiKey or GEMINI_API_KEY (sent in a header, never in the URL). Default model text-embedding-004 (768 dims). */
  gemini(opts: { apiKey?: string; model?: string; dims?: number; baseUrl?: string; batchSize?: number } & HttpOptions = {}): Embedder {
    const apiKey = keyFrom(opts.apiKey, 'GEMINI_API_KEY') ?? keyFrom(undefined, 'GOOGLE_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'embedders.gemini: give apiKey or set GEMINI_API_KEY');
    const model = opts.model ?? 'text-embedding-004';
    const base = opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    return make(
      async (texts, call) => {
        const taskType = call?.kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
        const res = await postJson(
          {
            provider: 'gemini',
            url: joinUrl(base, `models/${encodeURIComponent(model)}:batchEmbedContents`),
            headers: { 'x-goog-api-key': apiKey },
            body: { requests: texts.map(text => ({ model: `models/${model}`, content: { parts: [{ text }] }, taskType, ...(opts.dims ? { outputDimensionality: opts.dims } : {}) })) },
            secrets: [apiKey],
            signal: call?.signal,
          },
          opts
        );
        if (!Array.isArray(res?.embeddings)) throw new AiError('BAD_RESPONSE', 'gemini: the answer has no "embeddings" list');
        return res.embeddings.map((e: any) => e?.values);
      },
      { model: `gemini:${model}`, dims: opts.dims ?? (model === 'text-embedding-004' ? 768 : undefined), batchSize: opts.batchSize ?? 100 }
    );
  },

  /** Voyage AI. Key: apiKey or VOYAGE_API_KEY. Default model voyage-3.5 (1024 dims). */
  voyage(opts: { apiKey?: string; model?: string; dims?: number; baseUrl?: string; batchSize?: number } & HttpOptions = {}): Embedder {
    const apiKey = keyFrom(opts.apiKey, 'VOYAGE_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'embedders.voyage: give apiKey or set VOYAGE_API_KEY');
    const model = opts.model ?? 'voyage-3.5';
    return make(
      async (texts, call) => {
        const res = await postJson(
          {
            provider: 'voyage',
            url: joinUrl(opts.baseUrl ?? 'https://api.voyageai.com/v1', 'embeddings'),
            headers: { authorization: `Bearer ${apiKey}` },
            body: { model, input: texts, input_type: call?.kind === 'query' ? 'query' : 'document', ...(opts.dims ? { output_dimension: opts.dims } : {}) },
            secrets: [apiKey],
            signal: call?.signal,
          },
          opts
        );
        if (!Array.isArray(res?.data)) throw new AiError('BAD_RESPONSE', 'voyage: the answer has no "data" list');
        return [...res.data].sort((a: any, b: any) => (a?.index ?? 0) - (b?.index ?? 0)).map((d: any) => d?.embedding);
      },
      { model: `voyage:${model}`, dims: opts.dims ?? (model === 'voyage-3.5' ? 1024 : undefined), batchSize: opts.batchSize ?? 128 }
    );
  },

  /** Cohere (v2 embed). Key: apiKey or COHERE_API_KEY. Default model embed-v4.0 (1536 dims). */
  cohere(opts: { apiKey?: string; model?: string; dims?: number; baseUrl?: string; batchSize?: number } & HttpOptions = {}): Embedder {
    const apiKey = keyFrom(opts.apiKey, 'COHERE_API_KEY') ?? keyFrom(undefined, 'CO_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'embedders.cohere: give apiKey or set COHERE_API_KEY');
    const model = opts.model ?? 'embed-v4.0';
    return make(
      async (texts, call) => {
        const res = await postJson(
          {
            provider: 'cohere',
            url: joinUrl(opts.baseUrl ?? 'https://api.cohere.com/v2', 'embed'),
            headers: { authorization: `Bearer ${apiKey}` },
            body: { model, texts, input_type: call?.kind === 'query' ? 'search_query' : 'search_document', embedding_types: ['float'], ...(opts.dims ? { output_dimension: opts.dims } : {}) },
            secrets: [apiKey],
            signal: call?.signal,
          },
          opts
        );
        const list = res?.embeddings?.float;
        if (!Array.isArray(list)) throw new AiError('BAD_RESPONSE', 'cohere: the answer has no "embeddings.float" list');
        return list;
      },
      { model: `cohere:${model}`, dims: opts.dims ?? (model === 'embed-v4.0' ? 1536 : undefined), batchSize: opts.batchSize ?? 96 }
    );
  },
};

/** The default embedder */
export function basic(): Embedder {
  return embedders.basic();
}

function withScheme(url: string): string {
  return /^https?:\/\//.test(url) ? url : `http://${url}`;
}
