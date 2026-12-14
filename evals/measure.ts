import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Cost and latency of the evals: every call to the model is timed and its tokens counted, per eval case. The cases of one
 * run are written to `evals/results/` (git-ignored) as one JSON line each, because every eval file runs in its own process;
 * `latest.json` is the merged view and `zz-budget.eval.ts` (the last file) enforces the budgets over it.
 */

export interface LlmCallRecord {
  latencyMs: number;
  /** Absent when the provider did not report usage. */
  inputTokens?: number;
  outputTokens?: number;
}

export interface CaseRecord {
  file: string;
  name: string;
  /** Tries of the case (the second one is the retry that separates flakiness from a regression). */
  attempts: number;
  llmCalls: number;
  latenciesMs: number[];
  inputTokens: number;
  outputTokens: number;
  /** Calls whose tokens the provider did not report: the totals are then a lower bound. */
  callsWithoutUsage: number;
  /** Tokens of the most expensive attempt: what the token budget is checked against. */
  maxAttemptTokens: number;
  passed: boolean;
}

export const RESULTS_DIR = path.join(__dirname, 'results');
export const LATEST_FILE = path.join(RESULTS_DIR, 'latest.json');
/** Every file of one `node --test` run shares its parent process, so its pid names the run. */
const RUN_FILE = path.join(RESULTS_DIR, `records-${process.ppid}.jsonl`);

/** Collects the model calls of the case that is running; the provider reaches it without the scenario passing it around. */
export class CaseMeter {
  readonly calls: LlmCallRecord[] = [];
  private readonly attempts: LlmCallRecord[][] = [];

  startAttempt(): void {
    this.attempts.push([]);
  }

  record(call: LlmCallRecord): void {
    this.calls.push(call);
    this.attempts[this.attempts.length - 1]?.push(call);
  }

  toRecord(file: string, name: string, passed: boolean): CaseRecord {
    const tokens = (calls: LlmCallRecord[]) => calls.reduce((sum, call) => sum + (call.inputTokens ?? 0) + (call.outputTokens ?? 0), 0);
    return {
      file,
      name,
      attempts: Math.max(this.attempts.length, 1),
      llmCalls: this.calls.length,
      latenciesMs: this.calls.map((call) => call.latencyMs),
      inputTokens: this.calls.reduce((sum, call) => sum + (call.inputTokens ?? 0), 0),
      outputTokens: this.calls.reduce((sum, call) => sum + (call.outputTokens ?? 0), 0),
      callsWithoutUsage: this.calls.filter((call) => call.inputTokens === undefined).length,
      maxAttemptTokens: Math.max(0, ...this.attempts.map(tokens)),
      passed,
    };
  }
}

export const activeMeter = new AsyncLocalStorage<CaseMeter>();

export function saveCase(record: CaseRecord): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  // One line per append: the files of a run never write at the same time, and a line is never half written
  appendFileSync(RUN_FILE, `${JSON.stringify(record)}\n`);
}

export function readRun(): CaseRecord[] {
  if (!existsSync(RUN_FILE)) return [];
  return readFileSync(RUN_FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CaseRecord);
}

export function removeRun(): void {
  rmSync(RUN_FILE, { force: true });
}

// ------------------------------------------------------------------ prices and budgets

export interface Prices {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
}

export interface Budgets {
  maxP95LatencyMs: number;
  maxTotalTokensPerCase: number;
}

const positive = (value: string | undefined): number | null => {
  const parsed = value ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export function pricesFromEnv(env: NodeJS.ProcessEnv = process.env): Prices {
  return { inputPerMTok: positive(env.EVAL_PRICE_INPUT_PER_MTOK), outputPerMTok: positive(env.EVAL_PRICE_OUTPUT_PER_MTOK) };
}

export function budgetsFromEnv(env: NodeJS.ProcessEnv = process.env): Budgets {
  return { maxP95LatencyMs: positive(env.EVAL_MAX_P95_LATENCY_MS) ?? 45_000, maxTotalTokensPerCase: positive(env.EVAL_MAX_TOTAL_TOKENS_PER_CASE) ?? 40_000 };
}

/** USD, or null when a price is not configured. */
export function estimateCost(tokens: { inputTokens: number; outputTokens: number }, prices: Prices): number | null {
  if (prices.inputPerMTok === null || prices.outputPerMTok === null) return null;
  return (tokens.inputTokens * prices.inputPerMTok + tokens.outputTokens * prices.outputPerMTok) / 1_000_000;
}

// ------------------------------------------------------------------ statistics and tables

/** Nearest-rank percentile (`p` in 0..100) of the values; 0 for none. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

export interface Totals {
  cases: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  costUsd: number | null;
}

export function totalsOf(records: readonly CaseRecord[], prices: Prices): Totals {
  const latencies = records.flatMap((record) => record.latenciesMs);
  const tokens = { inputTokens: records.reduce((sum, r) => sum + r.inputTokens, 0), outputTokens: records.reduce((sum, r) => sum + r.outputTokens, 0) };
  return {
    cases: records.length,
    llmCalls: records.reduce((sum, r) => sum + r.llmCalls, 0),
    ...tokens,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    maxLatencyMs: Math.max(0, ...latencies),
    costUsd: estimateCost(tokens, prices),
  };
}

const money = (usd: number | null) => (usd === null ? '-' : `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)}`);
const ms = (value: number) => (value === 0 ? '-' : String(Math.round(value)));
const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const HEADER = ['case', 'tries', 'llm calls', 'p50 ms', 'max ms', 'input tok', 'output tok', 'cost'];

function rowsOf(records: readonly CaseRecord[], prices: Prices): string[][] {
  const row = (name: string, tries: string, r: { llmCalls: number; p50: number; max: number; inputTokens: number; outputTokens: number }) => [
    name,
    tries,
    String(r.llmCalls),
    ms(r.p50),
    ms(r.max),
    String(r.inputTokens),
    String(r.outputTokens),
    money(estimateCost(r, prices)),
  ];
  const total = totalsOf(records, prices);
  return [
    ...records.map((record) =>
      row(`${record.passed ? '' : '✗ '}${record.name}`, String(record.attempts), {
        llmCalls: record.llmCalls,
        p50: percentile(record.latenciesMs, 50),
        max: Math.max(0, ...record.latenciesMs),
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
      }),
    ),
    row('TOTAL', '', { llmCalls: total.llmCalls, p50: total.p50LatencyMs, max: total.maxLatencyMs, inputTokens: total.inputTokens, outputTokens: total.outputTokens }),
  ];
}

export function renderTable(records: readonly CaseRecord[], prices: Prices): string {
  const rows = rowsOf(records, prices).map((row) => [shorten(row[0]!, 64), ...row.slice(1)]);
  const widths = HEADER.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: string[]) => cells.map((cell, column) => (column === 0 ? cell.padEnd(widths[0]!) : cell.padStart(widths[column]!))).join('  ');
  return [line(HEADER), widths.map((width) => '-'.repeat(width)).join('  '), ...rows.map(line)].join('\n');
}

export function renderMarkdown(records: readonly CaseRecord[], prices: Prices, heading: string): string {
  const rows = rowsOf(records, prices).map((row) => `| ${row.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`);
  const note = prices.inputPerMTok === null || prices.outputPerMTok === null ? '\n_Cost is not estimated: set `EVAL_PRICE_INPUT_PER_MTOK` and `EVAL_PRICE_OUTPUT_PER_MTOK` (USD per million tokens)._\n' : '';
  return `### ${heading}\n\n| ${HEADER.join(' | ')} |\n| ${HEADER.map((_, column) => (column === 0 ? '---' : '---:')).join(' | ')} |\n${rows.join('\n')}\n${note}`;
}

export function writeLatest(records: readonly CaseRecord[], model: string, prices: Prices, budgets: Budgets): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const document = { generatedAt: new Date().toISOString(), model, prices, budgets, totals: totalsOf(records, prices), cases: records };
  writeFileSync(LATEST_FILE, `${JSON.stringify(document, null, 2)}\n`);
}
