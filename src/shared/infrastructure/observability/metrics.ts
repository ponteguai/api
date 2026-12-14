import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
// Calls to third parties are slower than our own routes
const PROVIDER_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30];

export type ProviderOutcome = '2xx' | '3xx' | '4xx' | '5xx' | 'error' | 'timeout' | 'ok';

/**
 * Prometheus metrics of this process. Labels are bounded on purpose: route templates (never raw URLs), status classes,
 * provider names; no tenant, user or order identifiers.
 */
export class MetricsService {
  readonly registry = new Registry();
  private readonly httpDuration: Histogram<'method' | 'route' | 'status_class'>;
  private readonly providerCalls: Counter<'provider' | 'outcome'>;
  private readonly providerDuration: Histogram<'provider'>;
  private readonly aiJobAttempts: Counter<'outcome'>;
  private readonly aiJobDuration: Histogram<string>;
  private readonly mcpToolCalls: Counter<'tool' | 'outcome'>;
  private readonly mcpToolDuration: Histogram<'tool'>;
  private readonly llmTokens: Counter<'direction'>;

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'ponteguai_' });
    this.httpDuration = new Histogram({
      name: 'ponteguai_http_request_duration_seconds',
      help: 'HTTP request duration by method, route template and status class',
      labelNames: ['method', 'route', 'status_class'],
      buckets: DURATION_BUCKETS,
      registers: [this.registry],
    });
    this.providerCalls = new Counter({
      name: 'ponteguai_provider_calls_total',
      help: 'Calls to external providers (llm, stripe, pagarme, evolution, vercel, e-mail) by outcome',
      labelNames: ['provider', 'outcome'],
      registers: [this.registry],
    });
    this.providerDuration = new Histogram({
      name: 'ponteguai_provider_call_duration_seconds',
      help: 'Latency of calls to external providers',
      labelNames: ['provider'],
      buckets: PROVIDER_BUCKETS,
      registers: [this.registry],
    });
    this.aiJobAttempts = new Counter({
      name: 'ponteguai_ai_job_attempts_total',
      help: 'AI job attempts by outcome (done, retry, dead, superseded, lost)',
      labelNames: ['outcome'],
      registers: [this.registry],
    });
    this.aiJobDuration = new Histogram({
      name: 'ponteguai_ai_job_duration_seconds',
      help: 'Duration of AI job attempts',
      buckets: PROVIDER_BUCKETS,
      registers: [this.registry],
    });
    this.mcpToolCalls = new Counter({
      name: 'ponteguai_mcp_tool_calls_total',
      help: 'Calls of MCP tools made by AI clients, by tool and outcome (ok, or the error code)',
      labelNames: ['tool', 'outcome'],
      registers: [this.registry],
    });
    this.mcpToolDuration = new Histogram({
      name: 'ponteguai_mcp_tool_duration_seconds',
      help: 'Latency of MCP tool calls',
      labelNames: ['tool'],
      buckets: DURATION_BUCKETS,
      registers: [this.registry],
    });
    this.llmTokens = new Counter({
      name: 'ponteguai_llm_tokens_total',
      help: 'Tokens billed by the language model, by direction (input, output)',
      labelNames: ['direction'],
      registers: [this.registry],
    });
  }

  /** Tokens of one model answer; the latency of the call is already in ponteguai_provider_call_duration_seconds{provider="llm"}. */
  observeLlmUsage(usage: { inputTokens: number; outputTokens: number }): void {
    this.llmTokens.inc({ direction: 'input' }, usage.inputTokens);
    this.llmTokens.inc({ direction: 'output' }, usage.outputTokens);
  }

  /** `tool` is one of our fixed tool names and `outcome` `ok` or a machine error code: both bounded. */
  observeMcpTool(tool: string, outcome: string, durationSeconds: number): void {
    this.mcpToolCalls.inc({ tool, outcome });
    this.mcpToolDuration.observe({ tool }, durationSeconds);
  }

  observeHttp(entry: { method: string; route: string; status: number; durationSeconds: number }): void {
    this.httpDuration.observe({ method: entry.method, route: entry.route, status_class: `${Math.floor(entry.status / 100)}xx` }, entry.durationSeconds);
  }

  observeProvider(provider: string, outcome: ProviderOutcome, durationSeconds: number): void {
    this.providerCalls.inc({ provider, outcome });
    this.providerDuration.observe({ provider }, durationSeconds);
  }

  observeAiJob(outcome: string, durationMs: number): void {
    this.aiJobAttempts.inc({ outcome });
    this.aiJobDuration.observe(durationMs / 1000);
  }

  /** A gauge whose value is read at scrape time. `collect` sets the values (it may be async); failures never break the scrape. */
  registerGauge<L extends string>(name: string, help: string, labelNames: L[], collect: (gauge: Gauge<L>) => void | Promise<void>): void {
    new Gauge<L>({
      name,
      help,
      labelNames,
      registers: [this.registry],
      async collect() {
        try {
          this.reset();
          await collect(this);
        } catch {
          // a failing source (database down) leaves the gauge empty for this scrape; readiness reports the cause
        }
      },
    });
  }

  /** Wraps `fetch` so every call to a provider is counted and timed. The wrapped function behaves exactly like fetch. */
  instrumentFetch(provider: string, base: typeof fetch = fetch): typeof fetch {
    return (async (...args: Parameters<typeof fetch>) => {
      const started = process.hrtime.bigint();
      let outcome: ProviderOutcome = 'error';
      try {
        const response = await base(...args);
        outcome = `${Math.floor(response.status / 100)}xx` as ProviderOutcome;
        return response;
      } catch (error) {
        outcome = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'error';
        throw error;
      } finally {
        this.observeProvider(provider, outcome, Number(process.hrtime.bigint() - started) / 1e9);
      }
    });
  }

  /** Same for any async call (SMTP sends, SDK calls): success is `ok`, any throw is `error`. */
  async timed<T>(provider: string, call: () => Promise<T>): Promise<T> {
    const started = process.hrtime.bigint();
    let outcome: ProviderOutcome = 'ok';
    try {
      return await call();
    } catch (error) {
      outcome = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'error';
      throw error;
    } finally {
      this.observeProvider(provider, outcome, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}
