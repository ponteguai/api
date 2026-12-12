import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeJobError, isRateLimitError, retryDelayMs } from './ai-job';

describe('retryDelayMs', () => {
  it('doubles per attempt, lands between half and the full delay, and respects the cap', () => {
    const low = () => 0;
    const high = () => 1;
    assert.deepEqual([1, 2, 3, 4].map((attempt) => retryDelayMs(attempt, 1_000, 60_000, high)), [1_000, 2_000, 4_000, 8_000]);
    assert.deepEqual([1, 2, 3, 4].map((attempt) => retryDelayMs(attempt, 1_000, 60_000, low)), [500, 1_000, 2_000, 4_000]);
    assert.equal(retryDelayMs(20, 1_000, 60_000, high), 60_000);
    assert.equal(retryDelayMs(20, 1_000, 60_000, low), 30_000);
  });

  it('spreads retries out (jitter) so failed jobs do not come back in lockstep', () => {
    const delays = new Set(Array.from({ length: 50 }, () => retryDelayMs(3, 1_000, 60_000)));
    assert.ok(delays.size > 10);
    assert.ok([...delays].every((delay) => delay >= 2_000 && delay <= 4_000));
  });

  it('survives absurd attempt numbers', () => {
    assert.equal(retryDelayMs(10_000, 5_000, 600_000, () => 1), 600_000);
    assert.equal(retryDelayMs(0, 1_000, 60_000, () => 1), 1_000);
  });
});

describe('describeJobError', () => {
  it('keeps the error class and message on one short line', () => {
    assert.equal(describeJobError(new TypeError('bad\n  thing')), 'TypeError: bad thing');
    assert.equal(describeJobError('just a string'), 'unknown error');
    assert.equal(describeJobError(new Error('x'.repeat(2_000))).length, 500);
  });

  it('scrubs phone numbers and long numeric ids from provider messages', () => {
    const text = describeJobError(new Error('send to +5545999990001 failed, account 123456789012, code 502'));
    assert.ok(!/\d{8,}/.test(text));
    assert.match(text, /code 502/);
  });
});

describe('isRateLimitError', () => {
  it('recognises provider rate limits, not other failures', () => {
    assert.equal(isRateLimitError(new Error('The language model rejected the request: Rate limit exceeded for google/gemini-2.5-flash on vertex')), true);
    assert.equal(isRateLimitError(new Error('status 429')), true);
    assert.equal(isRateLimitError(new Error('Too Many Requests')), true);
    assert.equal(isRateLimitError(new Error('To use free AI Gateway credit, add a credit card')), false);
    assert.equal(isRateLimitError('rate limit'), false);
  });
});