// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Text analysis: turns text into terms (with positions and character offsets) for the
 * inverted index. Analyzers are a tokenizer followed by token filters, like Elasticsearch.
 */

export interface AnalyzedToken {
  term: string;
  /** Token position in the original text (gaps remain where stopwords were removed) */
  position: number;
  /** Character offsets in the original text, for highlighting */
  start: number;
  end: number;
}

export type TokenizerName = 'standard' | 'whitespace' | 'keyword';
export type FilterName = 'lowercase' | 'asciifolding' | 'stop' | 'porter_stem' | 'possessive';

export interface CustomAnalyzer {
  tokenizer?: TokenizerName;
  filter?: FilterName[];
  /** Words removed by the "stop" filter (default: English stopwords) */
  stopwords?: string[];
}

export type AnalyzerSpec = 'standard' | 'english' | 'whitespace' | 'keyword' | CustomAnalyzer;

/** Lucene's default English stopword set */
export const ENGLISH_STOPWORDS = [
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'if', 'in', 'into', 'is', 'it',
  'no', 'not', 'of', 'on', 'or', 'such', 'that', 'the', 'their', 'then', 'there', 'these',
  'they', 'this', 'to', 'was', 'will', 'with',
];

/** Terms longer than this are not indexed (they would make index keys too long) */
export const MAX_TERM_LENGTH = 100;

const BUILT_IN: Record<string, CustomAnalyzer> = {
  standard: { tokenizer: 'standard', filter: ['lowercase', 'asciifolding'] },
  english: { tokenizer: 'standard', filter: ['possessive', 'lowercase', 'asciifolding', 'stop', 'porter_stem'] },
  whitespace: { tokenizer: 'whitespace', filter: [] },
  keyword: { tokenizer: 'keyword', filter: [] },
};

// Chinese/Japanese characters become one token each; other letters/digits form words, which may
// contain inner apostrophes ("don't", "o'neil")
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
const WORD_CHAR = `(?:(?![${CJK}])[\\p{L}\\p{N}\\p{M}])`;
const STANDARD_TOKEN = new RegExp(`[${CJK}]|${WORD_CHAR}+(?:['\u2019]${WORD_CHAR}+)*`, 'gu');
const WHITESPACE_TOKEN = /\S+/gu;
const COMBINING_MARKS = /\p{M}+/gu;

export class Analyzer {
  private tokenizer: TokenizerName;
  private filters: FilterName[];
  private stopwords: Set<string>;

  constructor(spec: AnalyzerSpec = 'standard') {
    const def = typeof spec === 'string' ? BUILT_IN[spec] : spec;
    if (!def) throw new Error(`Unknown analyzer "${spec}"`);
    this.tokenizer = def.tokenizer ?? 'standard';
    this.filters = def.filter ?? [];
    for (const f of this.filters) {
      if (!['lowercase', 'asciifolding', 'stop', 'porter_stem', 'possessive'].includes(f)) {
        throw new Error(`Unknown token filter "${f}"`);
      }
    }
    this.stopwords = new Set(def.stopwords ?? ENGLISH_STOPWORDS);
  }

  analyze(text: string): AnalyzedToken[] {
    const tokens: AnalyzedToken[] = [];
    let position = 0;
    for (const raw of this.tokenize(text)) {
      let term: string | null = raw.text;
      for (const filter of this.filters) {
        term = this.applyFilter(filter, term);
        if (term === null) break;
      }
      // Removed tokens still use up a position, so phrase matching stays honest
      const pos = position++;
      if (term === null || term.length === 0 || term.length > MAX_TERM_LENGTH) continue;
      tokens.push({ term, position: pos, start: raw.start, end: raw.end });
    }
    return tokens;
  }

  /** Just the terms, in order */
  terms(text: string): string[] {
    return this.analyze(text).map(t => t.term);
  }

  private *tokenize(text: string): Generator<{ text: string; start: number; end: number }> {
    if (this.tokenizer === 'keyword') {
      if (text.length > 0) yield { text, start: 0, end: text.length };
      return;
    }
    const re = this.tokenizer === 'whitespace' ? WHITESPACE_TOKEN : STANDARD_TOKEN;
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      yield { text: m[0], start: m.index!, end: m.index! + m[0].length };
    }
  }

  private applyFilter(filter: FilterName, term: string): string | null {
    switch (filter) {
      case 'lowercase':
        return term.toLowerCase();
      case 'asciifolding':
        return term.normalize('NFKD').replace(COMBINING_MARKS, '');
      case 'stop':
        return this.stopwords.has(term) ? null : term;
      case 'possessive':
        return term.replace(/['\u2019][sS]$/, '').replace(/['\u2019]/g, '');
      case 'porter_stem':
        return /^[a-z]+$/.test(term) ? porterStem(term) : term;
    }
  }
}

// ---------- Porter stemmer (Martin Porter, 1980) ----------

const STEP2: Record<string, string> = {
  ational: 'ate', tional: 'tion', enci: 'ence', anci: 'ance', izer: 'ize', bli: 'ble', alli: 'al',
  entli: 'ent', eli: 'e', ousli: 'ous', ization: 'ize', ation: 'ate', ator: 'ate', alism: 'al',
  iveness: 'ive', fulness: 'ful', ousness: 'ous', aliti: 'al', iviti: 'ive', biliti: 'ble', logi: 'log',
};
const STEP3: Record<string, string> = {
  icate: 'ic', ative: '', alize: 'al', iciti: 'ic', ical: 'ic', ful: '', ness: '',
};

const c = '[^aeiou]';
const v = '[aeiouy]';
const C = c + '[^aeiouy]*';
const V = v + '[aeiou]*';
const MGR0 = new RegExp('^(' + C + ')?' + V + C); // measure > 0
const MEQ1 = new RegExp('^(' + C + ')?' + V + C + '(' + V + ')?$'); // measure = 1
const MGR1 = new RegExp('^(' + C + ')?' + V + C + V + C); // measure > 1
const S_V = new RegExp('^(' + C + ')?' + v); // stem contains a vowel
const CVC = new RegExp('^' + C + v + '[^aeiouwxy]$');

export function porterStem(word: string): string {
  if (word.length < 3) return word;
  let w = word;
  const firstY = w[0] === 'y';
  if (firstY) w = 'Y' + w.slice(1);

  // Step 1a
  if (/^(.+?)(ss|i)es$/.test(w)) w = w.replace(/^(.+?)(ss|i)es$/, '$1$2');
  else if (/^(.+?)([^s])s$/.test(w)) w = w.replace(/^(.+?)([^s])s$/, '$1$2');

  // Step 1b
  let m: RegExpExecArray | null;
  if ((m = /^(.+?)eed$/.exec(w))) {
    if (MGR0.test(m[1])) w = w.slice(0, -1);
  } else if ((m = /^(.+?)(ed|ing)$/.exec(w))) {
    const stem = m[1];
    if (S_V.test(stem)) {
      w = stem;
      if (/(at|bl|iz)$/.test(w)) w += 'e';
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (CVC.test(w)) w += 'e';
    }
  }

  // Step 1c
  if ((m = /^(.+?)y$/.exec(w)) && S_V.test(m[1])) w = m[1] + 'i';

  // Step 2
  if ((m = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/.exec(w))) {
    if (MGR0.test(m[1])) w = m[1] + STEP2[m[2]];
  }

  // Step 3
  if ((m = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/.exec(w))) {
    if (MGR0.test(m[1])) w = m[1] + STEP3[m[2]];
  }

  // Step 4
  if ((m = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/.exec(w))) {
    if (MGR1.test(m[1])) w = m[1];
  } else if ((m = /^(.+?)(s|t)(ion)$/.exec(w))) {
    const stem = m[1] + m[2];
    if (MGR1.test(stem)) w = stem;
  }

  // Step 5
  if ((m = /^(.+?)e$/.exec(w))) {
    const stem = m[1];
    if (MGR1.test(stem) || (MEQ1.test(stem) && !CVC.test(stem))) w = stem;
  }
  if (/ll$/.test(w) && MGR1.test(w)) w = w.slice(0, -1);

  if (firstY) w = 'y' + w.slice(1);
  return w;
}

/** Levenshtein distance with an early exit once it exceeds max */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      // Swapping two neighbours ("teh" -> "the") counts as one edit, like Elasticsearch
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        curr[j] = Math.min(curr[j], before[j - 2] + 1);
      }
      rowMin = Math.min(rowMin, curr[j]);
    }
    if (rowMin > max) return max + 1;
    before = prev;
    prev = curr;
  }
  return prev[b.length];
}

/** Elasticsearch's "AUTO" fuzziness: 0 edits up to 2 chars, 1 up to 5, otherwise 2 */
export function autoFuzziness(term: string): number {
  return term.length <= 2 ? 0 : term.length <= 5 ? 1 : 2;
}
