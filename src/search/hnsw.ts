// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * HNSW (hierarchical navigable small world): an approximate nearest-neighbour index.
 *
 * Every vector is a node in a stack of graphs. Layer 0 holds every node, each higher layer a
 * random, roughly M times smaller subset. A search starts at the single entry node on the top
 * layer, walks greedily towards the query on each layer, and on layer 0 keeps the `ef` best
 * nodes seen; the k best of those are the answer. Inserts search the same way and link the new
 * node to the best neighbours found (chosen with the "heuristic" of the paper, so links spread
 * in different directions and the graph stays navigable); deletes unlink the node and re-link
 * its neighbours among themselves.
 *
 * This file is the algorithm only. Where nodes live is the caller's business (HnswStorage):
 * the AI layer keeps them in a table of the database, so the graph is written in the same
 * transaction as the vectors, encrypted with the database, and rolled back with it.
 *
 * Similarity is a dot product of unit vectors (cosine); higher is closer.
 */

/** A node as stored: its top layer and its links on each layer (links[0] = layer 0) */
export interface HnswNode {
  level: number;
  links: string[][];
}

/** A stored vector: 8-bit values and the scale that turns them back into floats (value = byte * scale) */
export interface StoredVector {
  q: Int8Array;
  scale: number;
}

/** A value, or a promise of it (storage answers from its cache without a promise, which keeps the hot loops fast) */
export type MaybePromise<T> = T | Promise<T>;

export interface HnswStorage {
  getNode(id: string): MaybePromise<HnswNode | null>;
  /** Store a node (may answer without a promise when the write is only noted, to be done at commit) */
  putNode(id: string, node: HnswNode): MaybePromise<void>;
  deleteNode(id: string): MaybePromise<void>;
  /** The stored vector of a node (null when it is gone) */
  vector(id: string): MaybePromise<StoredVector | null>;
  /** The entry node and the top layer */
  entry(): { id: string | null; level: number };
  setEntry(id: string | null, level: number): Promise<void>;
  /** Some node on the highest layer that has nodes (only needed when the entry node is deleted and none of its links is left) */
  findTopNode(): Promise<{ id: string; level: number } | null>;
}

export interface HnswParams {
  /** Links per node on layers above 0 (layer 0 gets twice as many). Default 16. */
  m: number;
  /** Candidates kept while inserting. Default 100. */
  efConstruction: number;
  /** Candidates kept while searching (at least k). Default 100. */
  efSearch: number;
}

export const DEFAULT_HNSW: HnswParams = { m: 16, efConstruction: 100, efSearch: 100 };
/** No node goes higher than this (with M = 16 a layer this high is never reached in practice) */
const MAX_LEVEL = 16;

/** Dot product of a float query and an 8-bit vector */
export function dotQ(query: Float32Array, v: StoredVector): number {
  const q = v.q;
  let s = 0;
  for (let i = 0; i < q.length; i++) s += query[i] * q[i];
  return s * v.scale;
}

function dotQQ(a: StoredVector, b: StoredVector): number {
  let s = 0;
  for (let i = 0; i < a.q.length; i++) s += a.q[i] * b.q[i];
  return s * a.scale * b.scale;
}

/** Unit vector -> 8-bit form */
export function quantizeUnit(v: Float32Array): StoredVector {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] / scale);
  return { q, scale };
}

interface Scored {
  id: string;
  score: number;
}

/** A binary heap ordered by score: max-heap when `max`, min-heap otherwise */
class Heap {
  private items: Scored[] = [];
  constructor(private max: boolean) {}
  get size(): number {
    return this.items.length;
  }
  peek(): Scored | undefined {
    return this.items[0];
  }
  private above(a: Scored, b: Scored): boolean {
    return this.max ? a.score > b.score : a.score < b.score;
  }
  push(item: Scored): void {
    const h = this.items;
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.above(h[i], h[p])) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  }
  pop(): Scored | undefined {
    const h = this.items;
    if (h.length === 0) return undefined;
    const top = h[0];
    const last = h.pop()!;
    if (h.length > 0) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.above(h[l], h[m])) m = l;
        if (r < h.length && this.above(h[r], h[m])) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }
  toArray(): Scored[] {
    return [...this.items];
  }
}

export class Hnsw {
  readonly params: HnswParams;
  private readonly levelFactor: number;

  constructor(private storage: HnswStorage, params: Partial<HnswParams> = {}, private random: () => number = Math.random) {
    this.params = { ...DEFAULT_HNSW, ...params };
    if (!Number.isInteger(this.params.m) || this.params.m < 2 || this.params.m > 128) throw new Error(`hnsw.m must be a whole number from 2 to 128, got ${this.params.m}`);
    for (const key of ['efConstruction', 'efSearch'] as const) {
      const v = this.params[key];
      if (!Number.isInteger(v) || v < 1 || v > 10_000) throw new Error(`hnsw.${key} must be a whole number from 1 to 10000, got ${v}`);
    }
    this.levelFactor = 1 / Math.log(this.params.m);
  }

  private vec(id: string): MaybePromise<StoredVector | null> {
    return this.storage.vector(id);
  }

  private node(id: string): MaybePromise<HnswNode | null> {
    return this.storage.getNode(id);
  }

  /** putNode, awaited only when the storage answers with a promise */
  private put(id: string, node: HnswNode): MaybePromise<void> {
    return this.storage.putNode(id, node);
  }

  private maxLinks(level: number): number {
    return level === 0 ? this.params.m * 2 : this.params.m;
  }

  private randomLevel(): number {
    const r = Math.max(this.random(), 1e-12);
    return Math.min(MAX_LEVEL, Math.floor(-Math.log(r) * this.levelFactor));
  }

  /**
   * The ef best nodes reachable from the entry points on one layer (best first). Nodes that are
   * gone (a link left to a deleted node) are skipped.
   */
  private async searchLayer(score: (v: StoredVector) => number, entries: Scored[], ef: number, level: number, visited = new Set<string>()): Promise<Scored[]> {
    const candidates = new Heap(true);
    const results = new Heap(false);
    for (const e of entries) {
      if (visited.has(e.id)) continue;
      visited.add(e.id);
      candidates.push(e);
      results.push(e);
      if (results.size > ef) results.pop();
    }
    while (candidates.size > 0) {
      const best = candidates.pop()!;
      const worst = results.peek();
      if (worst && results.size >= ef && best.score < worst.score) break;
      const gotNode = this.node(best.id);
      const node = gotNode instanceof Promise ? await gotNode : gotNode;
      if (!node || node.level < level) continue;
      for (const next of node.links[level] ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        const got = this.vec(next);
        const v = got instanceof Promise ? await got : got;
        if (!v) continue;
        const s = score(v);
        const floor = results.peek();
        if (results.size < ef || !floor || s > floor.score) {
          candidates.push({ id: next, score: s });
          results.push({ id: next, score: s });
          if (results.size > ef) results.pop();
        }
      }
    }
    return results.toArray().sort((a, b) => b.score - a.score);
  }

  /**
   * Pick at most `count` neighbours from candidates (best first): a candidate is taken only if
   * it is closer to the base than to every neighbour already taken, so links point in different
   * directions; free places are then filled with the best of the rest.
   */
  private async selectNeighbours(candidates: Scored[], count: number): Promise<Scored[]> {
    if (candidates.length <= count) return candidates;
    const chosen: { s: Scored; v: StoredVector }[] = [];
    const skipped: Scored[] = [];
    for (const c of candidates) {
      if (chosen.length >= count) break;
      const got = this.vec(c.id);
      const v = got instanceof Promise ? await got : got;
      if (!v) continue;
      let keep = true;
      for (const r of chosen) {
        if (dotQQ(v, r.v) > c.score) {
          keep = false;
          break;
        }
      }
      if (keep) chosen.push({ s: c, v });
      else skipped.push(c);
    }
    const out = chosen.map(c => c.s);
    for (const s of skipped) {
      if (out.length >= count) break;
      out.push(s);
    }
    return out;
  }

  /** Add a node (or replace the vector of one: delete it first) */
  async insert(id: string, vector: Float32Array): Promise<void> {
    const stored = quantizeUnit(vector);
    const score = (v: StoredVector) => dotQ(vector, v);
    const level = this.randomLevel();
    const node: HnswNode = { level, links: Array.from({ length: level + 1 }, () => []) };
    const entry = this.storage.entry();
    const entryVector = entry.id === null ? null : await this.vec(entry.id);
    if (entry.id === null || !entryVector) {
      await this.put(id, node);
      await this.storage.setEntry(id, level);
      return;
    }
    let points: Scored[] = [{ id: entry.id, score: score(entryVector) }];
    for (let l = entry.level; l > level; l--) points = (await this.searchLayer(score, points, 1, l)).slice(0, 1);
    for (let l = Math.min(level, entry.level); l >= 0; l--) {
      const found = (await this.searchLayer(score, points, this.params.efConstruction, l)).filter(s => s.id !== id);
      const neighbours = await this.selectNeighbours(found, this.maxLinks(l));
      node.links[l] = neighbours.map(n => n.id);
      this.linkScores.set(node.links[l], neighbours.map(n => n.score));
      for (const n of neighbours) await this.linkBack(n.id, id, stored, l);
      if (found.length) points = found;
    }
    await this.put(id, node);
    if (level > entry.level) await this.storage.setEntry(id, level);
  }

  /**
   * Scores (similarity to the owner) of the links in a link list, by the list itself. A list
   * that is replaced gets new scores on first need, so they can never belong to other links.
   * Kept only in memory: they save scoring every link again each time a full list takes one more.
   */
  private linkScores = new WeakMap<string[], number[]>();

  /** Add `id` to the links of `owner` on a layer, pruning to the most useful links when full */
  private async linkBack(owner: string, id: string, vector: StoredVector, level: number): Promise<void> {
    const gotNode = this.node(owner);
    const node = gotNode instanceof Promise ? await gotNode : gotNode;
    if (!node || node.level < level) return;
    const links = node.links[level];
    if (links.includes(id)) return;
    const max = this.maxLinks(level);
    if (links.length < max) {
      links.push(id);
      const known = this.linkScores.get(links);
      if (known) {
        // Keep the scores in step when they are known (the owner's vector is needed for the new one)
        const gotBase = this.vec(owner);
        const base = gotBase instanceof Promise ? await gotBase : gotBase;
        if (base) known.push(dotQQ(base, vector));
        else this.linkScores.delete(links);
      }
      const pending = this.put(owner, node);
      if (pending) await pending;
      return;
    }
    const gotBase = this.vec(owner);
    const base = gotBase instanceof Promise ? await gotBase : gotBase;
    if (!base) {
      node.links[level] = [...links, id].slice(0, max);
      const pending = this.put(owner, node);
      if (pending) await pending;
      return;
    }
    let scores = this.linkScores.get(links);
    if (!scores || scores.length !== links.length) {
      scores = [];
      for (const other of links) {
        const got = this.vec(other);
        const v = got instanceof Promise ? await got : got;
        // A link to a node that is gone scores lowest, so it is the first to go
        scores.push(v ? dotQQ(base, v) : -Infinity);
      }
    }
    // Keep the closest: the new link replaces the weakest one, if it is closer (the diversity
    // heuristic is used when a node is inserted; here it would cost a comparison of every pair
    // of links on every insert)
    const score = dotQQ(base, vector);
    let worst = 0;
    for (let i = 1; i < scores.length; i++) if (scores[i] < scores[worst]) worst = i;
    if (score <= scores[worst]) {
      this.linkScores.set(links, scores);
      return;
    }
    const nextLinks = links.slice();
    const nextScores = scores.slice();
    nextLinks[worst] = id;
    nextScores[worst] = score;
    node.links[level] = nextLinks;
    this.linkScores.set(nextLinks, nextScores);
    const pending = this.put(owner, node);
    if (pending) await pending;
  }

  /**
   * Remove a node. Each of its neighbours loses the link and is re-linked among the removed
   * node's other neighbours, so the graph stays connected around the hole.
   */
  async remove(id: string): Promise<boolean> {
    const node = await this.node(id);
    if (!node) return false;
    for (let l = 0; l <= node.level; l++) {
      for (const n of node.links[l] ?? []) {
        if (n === id) continue;
        const other = await this.node(n);
        if (!other || other.level < l) continue;
        const base = await this.vec(n);
        const pool = new Set([...other.links[l], ...node.links[l]]);
        pool.delete(id);
        pool.delete(n);
        if (!base) {
          other.links[l] = other.links[l].filter(x => x !== id);
        } else {
          const scored: Scored[] = [];
          for (const c of pool) {
            const v = await this.vec(c);
            if (v) scored.push({ id: c, score: dotQQ(base, v) });
          }
          scored.sort((a, b) => b.score - a.score);
          other.links[l] = (await this.selectNeighbours(scored, this.maxLinks(l))).map(s => s.id);
        }
        await this.put(n, other);
      }
    }
    await this.storage.deleteNode(id);
    const entry = this.storage.entry();
    if (entry.id === id) {
      // A new entry: a neighbour on the highest layer that has one, else any top node left
      let next: { id: string; level: number } | null = null;
      for (let l = node.level; l >= 0 && !next; l--) {
        for (const n of node.links[l] ?? []) {
          const other = await this.node(n);
          if (other && (!next || other.level > next.level)) next = { id: n, level: other.level };
        }
      }
      next ??= await this.storage.findTopNode();
      await this.storage.setEntry(next?.id ?? null, next?.level ?? 0);
    }
    return true;
  }

  /**
   * The k nodes closest to a unit query vector, best first, with their (approximate) scores.
   * `allow` filters the result (nodes that fail it are still walked through).
   */
  async search(query: Float32Array, k: number, opts: { ef?: number; allow?: (id: string) => boolean } = {}): Promise<Scored[]> {
    const entry = this.storage.entry();
    if (entry.id === null) return [];
    const entryVector = await this.vec(entry.id);
    if (!entryVector) return [];
    const score = (v: StoredVector) => dotQ(query, v);
    let points: Scored[] = [{ id: entry.id, score: score(entryVector) }];
    for (let l = entry.level; l > 0; l--) points = (await this.searchLayer(score, points, 1, l)).slice(0, 1);
    const ef = Math.max(k, opts.ef ?? this.params.efSearch);
    let found = await this.searchLayer(score, points, ef, 0);
    if (opts.allow) found = found.filter(s => opts.allow!(s.id));
    return found.slice(0, k);
  }
}
