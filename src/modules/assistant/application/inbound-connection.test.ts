import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StaffAlert } from '../../../shared/application/staff-alerts.port';
import type { Channel } from '../domain/conversation';
import { hashWebhookSecret } from './management-use-cases';
import { HandleEvolutionWebhook } from './inbound-use-cases';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '33333333-3333-4333-8333-333333333333';
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup(status: Channel['status']) {
  const channel = { id: CHANNEL, tenantId: TENANT, name: 'Vendas', phoneNumber: '5545999990000', status, webhookSecretHash: hashWebhookSecret('s3cret') } as Channel;
  const updates: Channel['status'][] = [];
  const alerts: { tenantId: string; alert: StaffAlert }[] = [];
  const webhook = new HandleEvolutionWebhook(
    runner,
    {
      findForWebhook: async () => channel,
      update: async (next: Channel) => void updates.push(next.status),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    { notify: async (tenantId, alert) => void alerts.push({ tenantId, alert }) },
  );
  const send = (state: string) => webhook.execute({ channelId: CHANNEL, secret: 's3cret', payload: { event: 'connection.update', data: { state } } });
  return { send, updates, alerts };
}

describe('WhatsApp channel connection updates', () => {
  it('warns the staff once when a connected number drops, naming the channel and what stops working', async () => {
    const { send, updates, alerts } = setup('connected');
    assert.deepEqual(await send('close'), { handled: true });
    assert.deepEqual(updates, ['disconnected']);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.tenantId, TENANT);
    assert.match(alerts[0]!.alert.title, /WhatsApp desconectado: Vendas/);
    assert.match(alerts[0]!.alert.lines.join(' '), /\+5545999990000.*não recebe nem responde/);
    assert.equal(alerts[0]!.alert.actionPath, '/channels');
  });

  it('says nothing for the pairing steps of a channel that was never connected, nor for a reconnection or a repeat', async () => {
    for (const before of ['created', 'connecting', 'disconnected'] as const) {
      const { send, alerts } = setup(before);
      await send('close');
      assert.equal(alerts.length, 0, `from ${before}`);
    }
    const connected = setup('connected');
    await connected.send('open');
    await connected.send('connecting');
    assert.equal(connected.alerts.length, 0);
  });
});
