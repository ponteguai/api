import { GatewayError } from '../../../shared/domain/errors';
import type { LlmMessage, LlmProvider, LlmRequest, LlmResponse, LlmUsage } from '../application/ports';

export interface OpenAiOptions {
  apiKey: string;
  /** Any OpenAI-compatible endpoint: the Vercel AI Gateway (https://ai-gateway.vercel.sh/v1), OpenAI, OpenRouter, vLLM... */
  baseUrl?: string;
  defaultModel: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Called with the tokens of every answer that reports them (metrics). Must not throw: a failure is ignored. */
  onUsage?: (usage: LlmUsage) => void;
}

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

/** `usage` of a chat completion; absent or malformed (some compatible servers omit it) means unknown, never zero. */
function parseUsage(value: unknown): LlmUsage | undefined {
  const usage = record(value);
  const inputTokens = count(usage.prompt_tokens);
  const outputTokens = count(usage.completion_tokens);
  return inputTokens === null || outputTokens === null ? undefined : { inputTokens, outputTokens };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function toWire(message: LlmMessage): Record<string, unknown> {
  switch (message.role) {
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    default:
      return { role: message.role, content: message.content };
  }
}

/** Chat Completions with function calling. */
export class OpenAiCompatibleProvider implements LlmProvider {
  constructor(private readonly options: OpenAiOptions) {}

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const doFetch = this.options.fetch ?? fetch;
    const base = (this.options.baseUrl ?? 'https://ai-gateway.vercel.sh/v1').replace(/\/+$/, '');
    const body = {
      model: request.model ?? this.options.defaultModel,
      temperature: request.temperature,
      messages: request.messages.map(toWire),
      ...(request.tools.length
        ? {
            tools: request.tools.map((tool) => ({
              type: 'function',
              function: { name: tool.name, description: tool.description, parameters: tool.parameters },
            })),
            tool_choice: 'auto',
          }
        : {}),
    };

    let response: Response;
    try {
      response = await doFetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch {
      throw new GatewayError('Could not reach the language model');
    }

    let json: Record<string, unknown> = {};
    try {
      json = record(await response.json());
    } catch {
      /* handled below */
    }
    if (!response.ok) {
      const detail = typeof record(json.error).message === 'string' ? (record(json.error).message as string) : `status ${response.status}`;
      throw new GatewayError(`The language model rejected the request: ${detail.slice(0, 200)}`);
    }

    const choices = Array.isArray(json.choices) ? json.choices : [];
    const message = record(record(choices[0]).message);
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls = rawCalls.flatMap((raw) => {
      const call = record(raw);
      const fn = record(call.function);
      return typeof call.id === 'string' && typeof fn.name === 'string'
        ? [{ id: call.id, name: fn.name, arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}' }]
        : [];
    });
    const usage = parseUsage(json.usage);
    if (usage) {
      try {
        this.options.onUsage?.(usage);
      } catch {
        /* metrics never break an answer */
      }
    }
    const text = typeof message.content === 'string' && message.content.trim() ? message.content.trim() : null;
    if (!text && toolCalls.length === 0) throw new GatewayError('The language model returned an empty response');
    return { text, toolCalls, ...(usage ? { usage } : {}) };
  }
}
