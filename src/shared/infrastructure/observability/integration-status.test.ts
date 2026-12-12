import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, GatewayError } from '../../domain/errors';
import { recordEmailOutcomes } from '../email/failover-email-sender';
import { describeIntegrationError, IntegrationStatusRegistry, trackIntegration } from './integration-status';

const clock = (start = Date.parse('2026-12-11T12:00:00Z')) => {
  let now = start;
  return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
};

describe('IntegrationStatusRegistry', () => {
  it('keeps the last success, the last failure and the failures since the last success', () => {
    const time = clock();
    const registry = new IntegrationStatusRegistry(time.now);
    registry.recordFailure('llm', new GatewayError('The language model rejected the request: add a credit card'));
    time.advance(1_000);
    registry.recordFailure('llm', new GatewayError('The language model rejected the request: Rate limit exceeded'));
    let llm = registry.snapshot().llm;
    assert.equal(llm.consecutiveFailures, 2);
    assert.equal(llm.lastError, 'The language model rejected the request: Rate limit exceeded');
    assert.equal(llm.lastSuccessAt, null);

    time.advance(1_000);
    registry.recordSuccess('llm');
    llm = registry.snapshot().llm;
    assert.equal(llm.consecutiveFailures, 0);
    assert.equal(llm.lastSuccessAt?.toISOString(), '2026-12-11T12:00:02.000Z');
    assert.equal(llm.lastFailureAt?.toISOString(), '2026-12-11T12:00:01.000Z');
    assert.deepEqual(registry.snapshot().stripe, { lastSuccessAt: null, lastFailureAt: null, lastError: null, consecutiveFailures: 0 });
  });

  it('never keeps secrets, e-mail addresses or phone numbers that a provider echoed back', () => {
    const message = describeIntegrationError(new Error('Bearer sk_live_abcdefghijklmnop rejected for ana@example.com and 5511987654321 at 2026-12-11 21:25:33'));
    assert.doesNotMatch(message, /sk_live_abcdefghijklmnop|ana@example\.com|5511987654321/);
    assert.match(message, /\[email\]/);
    assert.match(message, /\[number\]/);
    assert.match(message, /2026-12-11 21:25:33/);
    assert.ok(describeIntegrationError(new Error('x'.repeat(5_000))).length <= 303);
    assert.equal(describeIntegrationError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), 'TimeoutError: The operation was aborted due to timeout');
  });
});

describe('trackIntegration', () => {
  class Gateway {
    calls = 0;
    async send(fail?: Error): Promise<string> {
      this.calls += 1;
      if (fail) throw fail;
      return 'sent';
    }
    verify(): string {
      throw new Error('bad signature');
    }
  }

  it('records the outcome of every async method and keeps the object working', async () => {
    const registry = new IntegrationStatusRegistry();
    const target = new Gateway();
    const gateway = trackIntegration(target, 'evolution', registry);

    assert.equal(await gateway.send(), 'sent');
    assert.ok(registry.snapshot().evolution.lastSuccessAt);
    await assert.rejects(gateway.send(new GatewayError('The WhatsApp gateway rejected the request: status 502')), GatewayError);
    assert.equal(registry.snapshot().evolution.lastError, 'The WhatsApp gateway rejected the request: status 502');
    await assert.rejects(gateway.send(new TypeError('fetch failed')), TypeError);
    assert.equal(registry.snapshot().evolution.consecutiveFailures, 2);
    assert.equal(target.calls, 3);
    assert.ok(gateway instanceof Gateway);
  });

  it('does not count our own rules or synchronous methods as provider failures', async () => {
    const registry = new IntegrationStatusRegistry();
    const gateway = trackIntegration(new Gateway(), 'stripe', registry);
    await assert.rejects(gateway.send(new BusinessRuleError('not allowed')), BusinessRuleError);
    assert.throws(() => gateway.verify(), /bad signature/);
    assert.equal(registry.snapshot().stripe.lastFailureAt, null);
  });
});

describe('recordEmailOutcomes', () => {
  it('reports each send as the e-mail integration, naming the failing provider', async () => {
    const registry = new IntegrationStatusRegistry();
    const failing = recordEmailOutcomes({ name: 'brevo', send: () => Promise.reject(new Error('Invalid login: 535 5.7.8 Authentication failed')) }, registry);
    const working = recordEmailOutcomes({ name: 'mailjet', send: () => Promise.resolve() }, registry);
    const message = { to: 'ana@example.com', subject: 'Oi', html: '<p>Oi</p>', text: 'Oi' };

    await assert.rejects(failing.send(message), /Invalid login/);
    assert.equal(registry.snapshot().email.lastError, 'brevo: Invalid login: 535 5.7.8 Authentication failed');
    await working.send(message);
    assert.equal(registry.snapshot().email.consecutiveFailures, 0);
    assert.ok(registry.snapshot().email.lastSuccessAt);
  });
});
