import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { HealthReason } from './admin-health';
import { HealthMonitor, type PlatformAlert } from './health-monitor';

const reason = (code: HealthReason['code'], message: string = code, severity: HealthReason['severity'] = 'degraded', integration: HealthReason['integration'] = 'llm'): HealthReason => ({
  code,
  severity,
  integration,
  message,
});

describe('HealthMonitor', () => {
  let now: number;
  let reasons: HealthReason[];
  let sent: PlatformAlert[];
  let failing: boolean;

  const monitor = () =>
    new HealthMonitor({
      health: {
        execute: () => (failing ? Promise.reject(new Error('db down')) : Promise.resolve({ reasons } as never)),
      },
      send: (alert) => {
        sent.push(alert);
        return Promise.resolve();
      },
      log: () => undefined,
      reminderMs: 6 * 60 * 60_000,
      now: () => new Date(now),
    });

  beforeEach(() => {
    now = Date.parse('2026-12-12T12:00:00Z');
    reasons = [];
    sent = [];
    failing = false;
  });

  it('stays silent while everything is fine, and for a blip that goes away on the next check', async () => {
    const m = monitor();
    await m.check();
    reasons = [reason('ai_queue_backlog')];
    await m.check();
    reasons = [];
    await m.check();
    assert.deepEqual(sent, []);
  });

  it('tells once when a problem lasts, repeats it only after the reminder time, and says when it recovered', async () => {
    const m = monitor();
    reasons = [reason('ai_queue_backlog', '3 AI job(s) are waiting')];
    await m.check();
    await m.check();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.title, /Alerta: 1 problema/);
    assert.deepEqual(sent[0]!.lines, ['- Atenção: 3 AI job(s) are waiting']);

    now += 5 * 60_000;
    await m.check();
    assert.equal(sent.length, 1, 'not repeated at every check');

    now += 6 * 60 * 60_000;
    await m.check();
    assert.equal(sent.length, 2);
    assert.match(sent[1]!.title, /Lembrete/);
    assert.ok(sent[1]!.lines.includes('O problema continua.'));

    reasons = [];
    await m.check();
    assert.equal(sent.length, 3);
    assert.match(sent[2]!.title, /Recuperado/);
  });

  it('groups what is new into one message and keeps a different problem apart from one already announced', async () => {
    const m = monitor();
    reasons = [reason('ai_jobs_dead', '2 AI job(s) died')];
    await m.check();
    await m.check();
    reasons = [reason('ai_jobs_dead', '2 AI job(s) died'), reason('mcp_unreachable', 'The MCP server is unreachable', 'degraded', 'mcp_server'), reason('database_unreachable', 'db', 'down', 'database')];
    await m.check();
    assert.equal(sent.length, 1, 'the new ones are only announced once they last');
    await m.check();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]!.lines, ['- Atenção: The MCP server is unreachable', '- FORA DO AR: db']);
  });

  it('does not announce a recovery for something nobody was told about, and survives a failed health read', async () => {
    const m = monitor();
    reasons = [reason('redis_unreachable', 'redis', 'degraded', 'redis')];
    await m.check();
    reasons = [];
    await m.check();
    failing = true;
    await m.check();
    assert.deepEqual(sent, []);
  });
});
