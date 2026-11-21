// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The one way the AI adapters talk to a provider: plain fetch, a timeout per attempt, retries
 * with backoff on 429 and 5xx (and on network failures), and errors that never contain the key.
 */
import { AiError } from './errors.js';

export interface HttpOptions {
  /** Milliseconds per attempt (default 30 000; chat models default to 120 000) */
  timeoutMs?: number;
  /** Retries after the first attempt, on 429, 5xx and network errors (default 3) */
  retries?: number;
  /** First backoff in ms, doubled each retry, with jitter (default 500) */
  backoffMs?: number;
  /** Extra headers (e.g. an organisation id) */
  headers?: Record<string, string>;
  /** fetch to use (default globalThis.fetch); tests and proxies may pass their own */
  fetch?: typeof fetch;
}

export interface RequestSpec {
  /** Provider name, for messages */
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** Secrets that must never appear in an error message (the API key) */
  secrets: (string | undefined)[];
  signal?: AbortSignal;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_BACKOFF_MS = 30_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new AiError('TIMEOUT', 'The request was cancelled');
}

/** Replace every secret in a text (and anything that looks like a bearer token) */
export function redact(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  return out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***').replace(/\b(sk|pk|key)-[A-Za-z0-9_-]{12,}/g, '$1-***');
}

/** Seconds or a date in a Retry-After header, as ms (capped) */
function retryAfter(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_BACKOFF_MS);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), MAX_BACKOFF_MS) : null;
}

/** POST JSON and return the parsed JSON answer, with timeouts and retries */
export async function postJson(spec: RequestSpec, opts: HttpOptions = {}, defaultTimeout = 30_000): Promise<any> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw new AiError('PROVIDER', `${spec.provider}: fetch is not available (Node 20.15 or later has it)`);
  const timeoutMs = opts.timeoutMs ?? defaultTimeout;
  const retries = Math.max(0, Math.min(10, opts.retries ?? 3));
  const backoff = Math.max(0, opts.backoffMs ?? 500);
  const where = `${spec.provider} (${safeUrl(spec.url)})`;
  let lastError: AiError | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (spec.signal?.aborted) throw abortError(spec.signal);
    const controller = new AbortController();
    const onAbort = () => controller.abort(spec.signal?.reason);
    spec.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new AiError('TIMEOUT', `${where} did not answer within ${timeoutMs} ms`)), timeoutMs);
    let wait: number | null = null;
    try {
      const res = await doFetch(spec.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...opts.headers, ...spec.headers },
        body: JSON.stringify(spec.body),
        signal: controller.signal,
      });
      const text = await readText(res, MAX_RESPONSE_BYTES);
      if (res.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new AiError('BAD_RESPONSE', `${where} answered with something that is not JSON: ${shorten(redact(text, spec.secrets), 200)}`);
        }
      }
      // Keys are taken out BEFORE the text is shortened: cut first, a key across the cut would
      // no longer match and its first characters would be shown
      const detail = errorDetail(redact(text, spec.secrets));
      lastError = new AiError('PROVIDER', `${where} answered ${res.status}${res.statusText ? ' ' + res.statusText : ''}${detail ? `: ${detail}` : ''}`, res.status);
      if (res.status !== 429 && res.status < 500) throw lastError;
      wait = retryAfter(res.headers.get('retry-after'));
    } catch (err) {
      if (err instanceof AiError && (err.code === 'BAD_RESPONSE' || (err.code === 'PROVIDER' && err.status !== undefined && err.status !== 429 && err.status < 500))) throw err;
      if (spec.signal?.aborted) throw abortError(spec.signal);
      if (!(err instanceof AiError && err.code === 'PROVIDER')) {
        const reason = controller.signal.aborted && controller.signal.reason instanceof AiError ? controller.signal.reason : null;
        lastError = reason ?? new AiError('PROVIDER', `${where} could not be reached: ${redact(String((err as Error)?.message ?? err), spec.secrets)}`);
      }
    } finally {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
    }
    if (attempt < retries) {
      const delay = wait ?? Math.min(MAX_BACKOFF_MS, backoff * 2 ** attempt);
      await sleep(delay * (0.75 + Math.random() * 0.5), spec.signal);
    }
  }
  throw new AiError(lastError?.code ?? 'PROVIDER', `${lastError?.message ?? where + ' failed'} (after ${retries + 1} attempts)`, lastError?.status);
}

async function readText(res: Response, max: number): Promise<string> {
  const length = Number(res.headers.get('content-length'));
  if (Number.isFinite(length) && length > max) throw new AiError('BAD_RESPONSE', `The answer is ${length} bytes, more than the limit (${max})`);
  const text = await res.text();
  if (text.length > max) throw new AiError('BAD_RESPONSE', `The answer is more than ${max} bytes`);
  return text;
}

/** The useful part of an error body (the "message" most providers send), shortened */
function errorDetail(text: string): string {
  let detail = text;
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? parsed?.detail;
    if (typeof msg === 'string') detail = msg;
  } catch {
    // not JSON: the text itself
  }
  return shorten(detail.replace(/\s+/g, ' ').trim(), 300);
}

/** A text cut to max characters (call it after redact, never before) */
function shorten(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '...' : text;
}

/** A URL for messages: no query string (keys are sometimes passed there) */
function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '(invalid url)';
  }
}

/** Join a base URL and a path with exactly one slash */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

/** An API key option, or an environment variable, or nothing */
export function keyFrom(given: string | undefined, envName: string | null): string | undefined {
  if (given !== undefined) {
    if (typeof given !== 'string' || given.length === 0) throw new AiError('VALIDATION', 'apiKey must be a non-empty string');
    return given;
  }
  const env = envName ? process.env[envName] : undefined;
  return env ? env : undefined;
}
