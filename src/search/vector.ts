// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Vector similarity for dense_vector-style fields.
 *
 * Every vector is stored twice: an 8-bit copy (a quarter of the size) that a k-nearest-neighbour
 * search scans quickly to pick candidates, and the exact float32 values that the best candidates
 * are re-scored with. Scores follow Elasticsearch, so they are positive and higher is closer:
 * - cosine:      (1 + cos) / 2
 * - dot_product: 1 + dot, or 1 / (1 - dot) when negative (also safe for vectors that are not unit length)
 * - l2_norm:     1 / (1 + distance²)
 */
import type { VectorSimilarity } from './engine.js';

export interface Quantized {
  /** int8 values stored as bytes */
  bytes: Uint8Array;
  /** value = byte * scale */
  scale: number;
  /** Squared length of the (normalized, for cosine) vector */
  norm2: number;
}

function norm(v: Float32Array): number {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}

/** Unit-length copy (cosine similarity only depends on direction) */
export function normalized(v: Float32Array): Float32Array {
  const n = norm(v) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export function quantize(values: Float32Array, unit: boolean): Quantized {
  const v = unit ? normalized(values) : values;
  let max = 0;
  let norm2 = 0;
  for (let i = 0; i < v.length; i++) {
    max = Math.max(max, Math.abs(v[i]));
    norm2 += v[i] * v[i];
  }
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] / scale);
  return { bytes: new Uint8Array(q.buffer), scale, norm2 };
}

/**
 * Vectors are stored in pieces of at most this many bytes, so every piece stays inside a B-tree
 * page instead of taking a whole overflow page of its own
 */
export const VECTOR_PIECE_BYTES = 768;

/** Dot product of part of a query with an 8-bit stored piece starting at dimension `offset` */
export function int8Dot(query: Float32Array, bytes: Uint8Array, offset: number): number {
  const q = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dot = 0;
  for (let i = 0; i < q.length; i++) dot += q[i] * query[offset + i];
  return dot;
}

export function fromDot(dot: number, similarity: VectorSimilarity, qNorm2: number, dNorm2: number): number {
  switch (similarity) {
    case 'cosine':
      return (1 + Math.max(-1, Math.min(1, dot))) / 2;
    case 'dot_product':
      return dot < 0 ? 1 / (1 - dot) : 1 + dot;
    case 'l2_norm':
      return 1 / (1 + Math.max(0, qNorm2 + dNorm2 - 2 * dot));
  }
}

/** A query vector prepared for scanning: unit length for cosine */
export interface PreparedQuery {
  values: Float32Array;
  norm2: number;
  similarity: VectorSimilarity;
}

export function prepareQuery(values: Float32Array, similarity: VectorSimilarity): PreparedQuery {
  const v = similarity === 'cosine' ? normalized(values) : values;
  let norm2 = 0;
  for (let i = 0; i < v.length; i++) norm2 += v[i] * v[i];
  return { values: v, norm2, similarity };
}

/** Estimated score against an 8-bit stored vector */
export function approxScore(query: PreparedQuery, bytes: Uint8Array, scale: number, norm2: number): number {
  const q = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const v = query.values;
  let dot = 0;
  for (let i = 0; i < q.length; i++) dot += q[i] * v[i];
  return fromDot(dot * scale, query.similarity, query.norm2, norm2);
}

/** Exact score between a query and a stored float32 vector */
export function vectorScore(query: Float32Array, doc: Float32Array, similarity: VectorSimilarity): number {
  let dot = 0;
  let qn = 0;
  let dn = 0;
  for (let i = 0; i < query.length; i++) {
    dot += query[i] * doc[i];
    qn += query[i] * query[i];
    dn += doc[i] * doc[i];
  }
  if (similarity === 'cosine') return fromDot(dot / (Math.sqrt(qn * dn) || 1), similarity, 1, 1);
  return fromDot(dot, similarity, qn, dn);
}

/** The k best-scoring items seen (a small binary min-heap) */
export class TopK<T> {
  private heap: { score: number; item: T }[] = [];

  constructor(private k: number) {}

  /** Lowest score still kept once full (anything below can be skipped) */
  get threshold(): number {
    return this.heap.length < this.k ? -Infinity : this.heap[0].score;
  }

  push(score: number, item: T): void {
    if (this.k <= 0) return;
    const h = this.heap;
    if (h.length < this.k) {
      h.push({ score, item });
      let i = h.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (h[p].score <= h[i].score) break;
        [h[p], h[i]] = [h[i], h[p]];
        i = p;
      }
      return;
    }
    if (score <= h[0].score) return;
    h[0] = { score, item };
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < h.length && h[l].score < h[m].score) m = l;
      if (r < h.length && h[r].score < h[m].score) m = r;
      if (m === i) break;
      [h[m], h[i]] = [h[i], h[m]];
      i = m;
    }
  }

  /** Best first */
  sorted(): { score: number; item: T }[] {
    return [...this.heap].sort((a, b) => b.score - a.score);
  }
}
