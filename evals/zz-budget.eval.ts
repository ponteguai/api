import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { EVAL_MODEL, hasLlmKey } from './harness';
import { budgetsFromEnv, pricesFromEnv, readRun, removeRun, renderMarkdown, renderTable, totalsOf, writeLatest } from './measure';

/**
 * Cost and latency budgets of the run. node:test runs the files one after the other in alphabetical order, so this one (the
 * `zz-` prefix) runs last and sees the cases every other file recorded in `evals/results/` (see measure.ts).
 *   EVAL_MAX_P95_LATENCY_MS            95th percentile of the latency of one call to the model, default 45000
 *   EVAL_MAX_TOTAL_TOKENS_PER_CASE     tokens (input + output) of the most expensive attempt of any case, default 40000
 *   EVAL_PRICE_INPUT_PER_MTOK / EVAL_PRICE_OUTPUT_PER_MTOK   USD per million tokens, to estimate the cost (tokens only when unset)
 */
const budgets = budgetsFromEnv();
const prices = pricesFromEnv();
const records = readRun();

describe(`Eval budgets (${EVAL_MODEL})`, { skip: hasLlmKey ? false : 'LLM_API_KEY is not set' }, () => {
  after(() => {
    if (records.length === 0) return;
    writeLatest(records, EVAL_MODEL, prices, budgets);
    process.stdout.write(`\nAll evals of the run:\n${renderTable(records, prices)}\n\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${renderMarkdown(records, prices, `AI evals: cost and latency (${EVAL_MODEL})`)}\n`);
    removeRun();
  });

  it('ran the evals', () => assert.ok(records.length > 0, 'no eval recorded anything: did the other eval files run before this one?'));

  it(`keeps the latency of a model call within the budget (p95 <= ${budgets.maxP95LatencyMs} ms)`, () => {
    const { p95LatencyMs, p50LatencyMs, maxLatencyMs, llmCalls } = totalsOf(records, prices);
    assert.ok(
      p95LatencyMs <= budgets.maxP95LatencyMs,
      `p95 latency of ${llmCalls} model calls is ${Math.round(p95LatencyMs)} ms (p50 ${Math.round(p50LatencyMs)} ms, max ${Math.round(maxLatencyMs)} ms), over the budget of ${budgets.maxP95LatencyMs} ms (EVAL_MAX_P95_LATENCY_MS)`,
    );
  });

  it(`keeps every case within the token budget (${budgets.maxTotalTokensPerCase} tokens)`, () => {
    const over = records
      .filter((record) => record.maxAttemptTokens > budgets.maxTotalTokensPerCase)
      .map((record) => `${record.maxAttemptTokens} tokens: ${record.name}`);
    assert.deepEqual(over, [], `cases over the budget of ${budgets.maxTotalTokensPerCase} tokens (EVAL_MAX_TOTAL_TOKENS_PER_CASE)`);
  });
});
