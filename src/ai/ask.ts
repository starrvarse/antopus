// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * db.ask(question): a tool-calling loop. The chat model gets the question and the database
 * tools (tools.ts); it calls tools, sees their results, and finally answers. The loop is
 * bounded however the model behaves: at most `maxSteps` model turns, at most 8 tool calls per
 * turn, and a total time budget (the model call in flight is cancelled when it runs out).
 */
import { AiError } from './errors.js';
import type { ChatMessage, ChatModel } from './chat.js';
import type { ToolSet } from './tools.js';

export interface AskOptions {
  /** Allow the tools that change data (add, set, remove, graph_push, graph_link). Default false. */
  write?: boolean;
  /** Most model turns (default 8, at most 50) */
  maxSteps?: number;
  /** Total time budget in ms (default 120 000) */
  timeoutMs?: number;
  /** Extra instructions for the model (added to the built-in system prompt) */
  system?: string;
  /** Graph labels the tools may use (default: all) */
  labels?: string[];
  /** Caps on each tool result (see ToolOptions) */
  maxRows?: number;
  maxBytes?: number;
}

export interface AskStep {
  tool: string;
  arguments: unknown;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface AskResult {
  /** The model's answer ('' when it stopped without one, see `stopped`) */
  answer: string;
  /** Every tool call, in order */
  steps: AskStep[];
  /** Why the loop ended without an answer */
  stopped?: 'maxSteps' | 'timeout';
}

const MAX_CALLS_PER_TURN = 8;
const MAX_QUESTION = 20_000;

const SYSTEM = [
  'You answer questions about an Antopus database using the tools you are given.',
  'Start with describe_schema to learn the tables, models and graph. Then use find, get, search, sql_query, graph_find and graph_neighbours to look things up.',
  'Base the answer on what the tools return; if they do not show something, say so. Values shown as [hidden] are encrypted or secret and cannot be read.',
  'Keep tool calls few and focused; results are capped, so filter and limit.',
].join(' ');

export async function runAsk(chat: ChatModel, tools: ToolSet, question: string, opts: AskOptions = {}): Promise<AskResult> {
  if (typeof question !== 'string' || !question.trim()) throw new AiError('VALIDATION', 'ask: the question must be a non-empty string');
  if (question.length > MAX_QUESTION) throw new AiError('LIMIT', `ask: the question is longer than ${MAX_QUESTION} characters`);
  const maxSteps = opts.maxSteps ?? 8;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) throw new AiError('VALIDATION', `ask: maxSteps must be a whole number from 1 to 50, got ${maxSteps}`);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (!(timeoutMs > 0) || timeoutMs > 3_600_000) throw new AiError('VALIDATION', `ask: timeoutMs must be between 1 and 3 600 000, got ${timeoutMs}`);
  if (opts.system !== undefined && (typeof opts.system !== 'string' || opts.system.length > MAX_QUESTION)) throw new AiError('VALIDATION', 'ask: system must be a string');

  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new AiError('TIMEOUT', `ask: the time budget of ${timeoutMs} ms ran out`)), timeoutMs);
  const timeUp = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
  timeUp.catch(() => {});
  const bounded = <T>(p: Promise<T>): Promise<T> => Promise.race([p, timeUp]);

  const specs = tools.specs();
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM + (opts.write ? ' You may also change data with add, set, remove, graph_push and graph_link when the user asks for it.' : ' The tools are read-only.') + (opts.system ? '\n\n' + opts.system : '') },
    { role: 'user', content: question },
  ];
  const steps: AskStep[] = [];
  try {
    for (let turn = 0; turn < maxSteps; turn++) {
      if (Date.now() >= deadline) return { answer: '', steps, stopped: 'timeout' };
      const reply = await bounded(chat({ messages: [...messages], tools: specs, signal: controller.signal }));
      if (!reply || typeof reply !== 'object') throw new AiError('BAD_RESPONSE', 'ask: the chat model returned nothing');
      const calls = Array.isArray(reply.toolCalls) ? reply.toolCalls.slice(0, MAX_CALLS_PER_TURN) : [];
      if (calls.length === 0) return { answer: typeof reply.content === 'string' ? reply.content : '', steps };
      messages.push({ role: 'assistant', ...(reply.content ? { content: reply.content } : {}), toolCalls: calls });
      for (const call of calls) {
        const name = typeof call?.name === 'string' ? call.name : '';
        const id = typeof call?.id === 'string' && call.id ? call.id : `call_${steps.length}`;
        const result =
          call?.arguments === null
            ? { ok: false as const, error: `${name}: the arguments were not a JSON object` }
            : await bounded(tools.call(name, call?.arguments ?? {}));
        steps.push({ tool: name, arguments: call?.arguments ?? null, ok: result.ok, ...(result.ok ? { result: result.result } : { error: result.error }) });
        messages.push({ role: 'tool', toolCallId: id, name, content: JSON.stringify(result.ok ? result.result : { error: result.error }) });
      }
    }
    return { answer: '', steps, stopped: 'maxSteps' };
  } catch (err) {
    if (controller.signal.aborted && err === controller.signal.reason) return { answer: '', steps, stopped: 'timeout' };
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
