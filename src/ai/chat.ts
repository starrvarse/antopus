// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Chat models for db.ask(): one small shape for every provider. A chat model takes messages and
 * the tools it may call, and answers with text, or with tool calls. Built on plain fetch; any
 * function of the same shape works too (your own provider, a router, a test double).
 *
 * Tool calling works with every adapter here: the OpenAI-compatible ones (OpenAI, DeepSeek,
 * LM Studio, llama.cpp, vLLM, Groq, Together, OpenRouter, ...), Ollama, Anthropic and Gemini.
 */
import { randomUUID } from 'node:crypto';
import { AiError } from './errors.js';
import { postJson, joinUrl, keyFrom, type HttpOptions } from './http.js';

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed arguments; null when the model sent something that is not a JSON object */
  arguments: Record<string, unknown> | null;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content?: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

/** A tool as the model sees it: a name, what it does, and a JSON Schema for its arguments */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  signal?: AbortSignal;
}

export interface ChatReply {
  content?: string;
  toolCalls?: ToolCall[];
}

export interface ChatModel {
  (req: ChatRequest): Promise<ChatReply>;
  /** e.g. "deepseek:deepseek-flash" */
  model?: string;
}

/** Arguments a model sent as text: a JSON object, or null (never anything with a prototype other than Object) */
function parseArguments(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return raw === undefined || raw === '' ? {} : null;
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function named(fn: (req: ChatRequest) => Promise<ChatReply>, model: string): ChatModel {
  return Object.assign(fn, { model });
}

function requireMessages(req: ChatRequest, provider: string): void {
  if (!req || !Array.isArray(req.messages) || req.messages.length === 0) throw new AiError('VALIDATION', `${provider}: give at least one message`);
}

// ---------- OpenAI-compatible (/chat/completions) ----------

function toOpenAiMessages(messages: ChatMessage[]): unknown[] {
  return messages.map(m => {
    if (m.role === 'assistant') {
      return {
        role: 'assistant',
        content: m.content ?? null,
        ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) } })) } : {}),
      };
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    return { role: m.role, content: m.content };
  });
}

export interface OpenAiCompatibleChatOptions extends HttpOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Name in messages and in the model id (default "openai-compatible") */
  provider?: string;
  temperature?: number;
  maxTokens?: number;
}

function openaiCompatible(opts: OpenAiCompatibleChatOptions): ChatModel {
  if (typeof opts?.baseUrl !== 'string' || !/^https?:\/\//.test(opts.baseUrl)) throw new AiError('VALIDATION', 'chatModels.openaiCompatible: baseUrl must be an http(s) URL');
  if (typeof opts.model !== 'string' || !opts.model) throw new AiError('VALIDATION', 'chatModels.openaiCompatible: model is required');
  const provider = opts.provider ?? 'openai-compatible';
  const key = opts.apiKey;
  return named(async req => {
    requireMessages(req, provider);
    const body: Record<string, unknown> = { model: opts.model, messages: toOpenAiMessages(req.messages), stream: false };
    if (req.tools?.length) {
      body.tools = req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      body.tool_choice = 'auto';
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
    const res = await postJson({ provider, url: joinUrl(opts.baseUrl, 'chat/completions'), headers: key ? { authorization: `Bearer ${key}` } : {}, body, secrets: [key], signal: req.signal }, opts, 120_000);
    const message = res?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') throw new AiError('BAD_RESPONSE', `${provider}: the answer has no choices[0].message`);
    const calls: ToolCall[] = Array.isArray(message.tool_calls)
      ? message.tool_calls
          .filter((c: any) => c && typeof c.function?.name === 'string')
          .map((c: any) => ({ id: typeof c.id === 'string' && c.id ? c.id : randomUUID(), name: c.function.name, arguments: parseArguments(c.function.arguments) }))
      : [];
    return { ...(typeof message.content === 'string' && message.content ? { content: message.content } : {}), ...(calls.length ? { toolCalls: calls } : {}) };
  }, `${provider}:${opts.model}`);
}

// ---------- Anthropic (/v1/messages) ----------

function toAnthropic(messages: ChatMessage[]): { system: string; messages: unknown[] } {
  const system: string[] = [];
  const out: { role: 'user' | 'assistant'; content: unknown[] }[] = [];
  const push = (role: 'user' | 'assistant', block: unknown) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === 'system') system.push(m.content);
    else if (m.role === 'user') push('user', { type: 'text', text: m.content });
    else if (m.role === 'tool') push('user', { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content });
    else {
      if (m.content) push('assistant', { type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) push('assistant', { type: 'tool_use', id: c.id, name: c.name, input: c.arguments ?? {} });
    }
  }
  return { system: system.join('\n\n'), messages: out };
}

// ---------- Gemini (generateContent) ----------

function toGemini(messages: ChatMessage[]): { system: string; contents: unknown[] } {
  const system: string[] = [];
  const contents: { role: 'user' | 'model'; parts: unknown[] }[] = [];
  const push = (role: 'user' | 'model', part: unknown) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else contents.push({ role, parts: [part] });
  };
  for (const m of messages) {
    if (m.role === 'system') system.push(m.content);
    else if (m.role === 'user') push('user', { text: m.content });
    else if (m.role === 'tool') {
      let response: unknown;
      try {
        response = JSON.parse(m.content);
      } catch {
        response = m.content;
      }
      push('user', { functionResponse: { name: m.name, response: response && typeof response === 'object' && !Array.isArray(response) ? response : { result: response } } });
    } else {
      if (m.content) push('model', { text: m.content });
      for (const c of m.toolCalls ?? []) push('model', { functionCall: { name: c.name, args: c.arguments ?? {} } });
    }
  }
  return { system: system.join('\n\n'), contents };
}

/** JSON Schema without the keywords Gemini's function declarations refuse */
function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema') continue;
    out[k] = geminiSchema(v);
  }
  return out;
}

export const chatModels = {
  /** Any OpenAI-style chat completions server (LM Studio, llama.cpp, vLLM, Groq, Together, OpenRouter, Mistral, ...) */
  openaiCompatible,

  /** OpenAI. Key: apiKey or OPENAI_API_KEY. Default model gpt-4o-mini. */
  openai(opts: { apiKey?: string; model?: string; baseUrl?: string; temperature?: number; maxTokens?: number } & HttpOptions = {}): ChatModel {
    const apiKey = keyFrom(opts.apiKey, 'OPENAI_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'chatModels.openai: give apiKey or set OPENAI_API_KEY');
    return openaiCompatible({ ...opts, baseUrl: opts.baseUrl ?? 'https://api.openai.com/v1', model: opts.model ?? 'gpt-4o-mini', apiKey, provider: 'openai' });
  },

  /**
   * DeepSeek (OpenAI-compatible chat at https://api.deepseek.com, with tool calling). Key:
   * apiKey or DEEPSEEK_API_KEY. Default model deepseek-flash (deepseek-v4-pro is the larger
   * one; deepseek-chat is an older alias of deepseek-flash). DeepSeek has no embeddings
   * endpoint: pair it with another embedder (basic(), ollama, openai, ...).
   */
  deepseek(opts: { apiKey?: string; model?: string; baseUrl?: string; temperature?: number; maxTokens?: number } & HttpOptions = {}): ChatModel {
    const apiKey = keyFrom(opts.apiKey, 'DEEPSEEK_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'chatModels.deepseek: give apiKey or set DEEPSEEK_API_KEY');
    return openaiCompatible({ ...opts, baseUrl: opts.baseUrl ?? 'https://api.deepseek.com', model: opts.model ?? 'deepseek-flash', apiKey, provider: 'deepseek' });
  },

  /** Ollama (local, http://localhost:11434) through /api/chat, with tool calling. Default model llama3.1. */
  ollama(opts: { model?: string; baseUrl?: string } & HttpOptions = {}): ChatModel {
    const model = opts.model ?? 'llama3.1';
    const base = opts.baseUrl ?? process.env.OLLAMA_HOST ?? 'http://localhost:11434';
    const baseUrl = /^https?:\/\//.test(base) ? base : `http://${base}`;
    return named(async req => {
      requireMessages(req, 'ollama');
      const messages = req.messages.map(m => {
        if (m.role === 'assistant') return { role: 'assistant', content: m.content ?? '', ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map(c => ({ function: { name: c.name, arguments: c.arguments ?? {} } })) } : {}) };
        if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
        return { role: m.role, content: m.content };
      });
      const body: Record<string, unknown> = { model, messages, stream: false };
      if (req.tools?.length) body.tools = req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      const res = await postJson({ provider: 'ollama', url: joinUrl(baseUrl, 'api/chat'), headers: {}, body, secrets: [], signal: req.signal }, opts, 300_000);
      const message = res?.message;
      if (!message || typeof message !== 'object') throw new AiError('BAD_RESPONSE', 'ollama: the answer has no "message"');
      const calls: ToolCall[] = Array.isArray(message.tool_calls)
        ? message.tool_calls.filter((c: any) => typeof c?.function?.name === 'string').map((c: any) => ({ id: randomUUID(), name: c.function.name, arguments: parseArguments(c.function.arguments) }))
        : [];
      return { ...(typeof message.content === 'string' && message.content ? { content: message.content } : {}), ...(calls.length ? { toolCalls: calls } : {}) };
    }, `ollama:${model}`);
  },

  /** Anthropic Messages API. Key: apiKey or ANTHROPIC_API_KEY. Default model claude-opus-5-5. */
  anthropic(opts: { apiKey?: string; model?: string; baseUrl?: string; maxTokens?: number; version?: string } & HttpOptions = {}): ChatModel {
    const apiKey = keyFrom(opts.apiKey, 'ANTHROPIC_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'chatModels.anthropic: give apiKey or set ANTHROPIC_API_KEY');
    const model = opts.model ?? 'claude-opus-5-5';
    return named(async req => {
      requireMessages(req, 'anthropic');
      const { system, messages } = toAnthropic(req.messages);
      const body: Record<string, unknown> = { model, max_tokens: opts.maxTokens ?? 16_000, messages };
      if (system) body.system = system;
      if (req.tools?.length) {
        body.tools = req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
        body.tool_choice = { type: 'auto' };
      }
      const res = await postJson(
        { provider: 'anthropic', url: joinUrl(opts.baseUrl ?? 'https://api.anthropic.com', 'v1/messages'), headers: { 'x-api-key': apiKey, 'anthropic-version': opts.version ?? '2023-06-01' }, body, secrets: [apiKey], signal: req.signal },
        opts,
        300_000
      );
      if (!Array.isArray(res?.content)) throw new AiError('BAD_RESPONSE', 'anthropic: the answer has no "content" list');
      if (res.stop_reason === 'refusal') throw new AiError('PROVIDER', `anthropic: the model declined the request${res.stop_details?.category ? ` (${res.stop_details.category})` : ''}`);
      const text = res.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('');
      const calls: ToolCall[] = res.content
        .filter((b: any) => b?.type === 'tool_use' && typeof b.name === 'string')
        .map((b: any) => ({ id: typeof b.id === 'string' ? b.id : randomUUID(), name: b.name, arguments: parseArguments(b.input) }));
      return { ...(text ? { content: text } : {}), ...(calls.length ? { toolCalls: calls } : {}) };
    }, `anthropic:${model}`);
  },

  /** Google Gemini (generateContent, with function calling). Key: apiKey or GEMINI_API_KEY (sent in a header). Default model gemini-2.5-flash. */
  gemini(opts: { apiKey?: string; model?: string; baseUrl?: string } & HttpOptions = {}): ChatModel {
    const apiKey = keyFrom(opts.apiKey, 'GEMINI_API_KEY') ?? keyFrom(undefined, 'GOOGLE_API_KEY');
    if (!apiKey) throw new AiError('VALIDATION', 'chatModels.gemini: give apiKey or set GEMINI_API_KEY');
    const model = opts.model ?? 'gemini-2.5-flash';
    return named(async req => {
      requireMessages(req, 'gemini');
      const { system, contents } = toGemini(req.messages);
      const body: Record<string, unknown> = { contents };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      if (req.tools?.length) body.tools = [{ functionDeclarations: req.tools.map(t => ({ name: t.name, description: t.description, parameters: geminiSchema(t.inputSchema) })) }];
      const res = await postJson(
        { provider: 'gemini', url: joinUrl(opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta', `models/${encodeURIComponent(model)}:generateContent`), headers: { 'x-goog-api-key': apiKey }, body, secrets: [apiKey], signal: req.signal },
        opts,
        300_000
      );
      const parts = res?.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) throw new AiError('BAD_RESPONSE', 'gemini: the answer has no candidates[0].content.parts');
      const text = parts.filter((p: any) => typeof p?.text === 'string').map((p: any) => p.text).join('');
      const calls: ToolCall[] = parts
        .filter((p: any) => typeof p?.functionCall?.name === 'string')
        .map((p: any) => ({ id: randomUUID(), name: p.functionCall.name, arguments: parseArguments(p.functionCall.args) }));
      return { ...(text ? { content: text } : {}), ...(calls.length ? { toolCalls: calls } : {}) };
    }, `gemini:${model}`);
  },
};
