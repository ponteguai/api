import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConflictError } from '../../../shared/domain/errors';
import type { Channel } from '../domain/conversation';
import { ChannelBuyerWhatsapp, pickNotificationChannel } from './buyer-whatsapp';
import type { ChannelRepository, MessagingGateway } from './ports';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STORE = '22222222-2222-4222-8222-222222222222';
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: 'c1',
  tenantId: TENANT,
  storeId: STORE,
  name: 'Vendas',
  provider: 'evolution',
  integration: 'baileys',
  instanceName: 'ch-1',
  status: 'connected',
  phoneNumber: '554599990000',
  webhookSecretHash: 'x',
  instanceTokenCiphertext: null,
  agentId: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

describe('pickNotificationChannel', () => {
  it('takes a connected channel of the store, a plain number before the Cloud API, then the oldest', () => {
    const channels = [
      channel({ id: 'other-store', storeId: 'x' }),
      channel({ id: 'down', status: 'disconnected' }),
      channel({ id: 'cloud', integration: 'cloud', createdAt: new Date('2025-01-01T00:00:00Z') }),
      channel({ id: 'new', createdAt: new Date('2026-06-01T00:00:00Z') }),
      channel({ id: 'old' }),
    ];
    assert.equal(pickNotificationChannel(channels, STORE)?.id, 'old');
    assert.equal(pickNotificationChannel([channels[0]!, channels[1]!], STORE), null);
  });
});

describe('ChannelBuyerWhatsapp', () => {
  const setup = (channels: Channel[], sendText?: MessagingGateway['sendText']) => {
    const sent: { instance: string; phone: string; text: string; token: string | null | undefined }[] = [];
    const logs: string[] = [];
    const gateway = {
      sendText: sendText ?? (async (instance: string, phone: string, text: string, token?: string | null) => {
        sent.push({ instance, phone, text, token });
        return { providerMessageId: null };
      }),
    } as unknown as MessagingGateway;
    const sender = new ChannelBuyerWhatsapp(runner, { list: async () => channels } as unknown as ChannelRepository, gateway, { seal: async () => null, open: async () => 'tok' }, (message) => logs.push(message));
    return { sender, sent, logs };
  };
  const input = { tenantId: TENANT, storeId: STORE, phone: '5545999990000', text: 'Olá' };

  it('sends through the store\'s connected channel with its own token', async () => {
    const { sender, sent } = setup([channel()]);
    assert.equal(await sender.send(input), 'sent');
    assert.deepEqual(sent, [{ instance: 'ch-1', phone: '5545999990000', text: 'Olá', token: 'tok' }]);
  });

  it('says there is no channel when the store has no connected one', async () => {
    const { sender, sent } = setup([channel({ status: 'created' })]);
    assert.equal(await sender.send(input), 'no_channel');
    assert.equal(sent.length, 0);
  });

  it('turns a gateway failure into "failed" without leaking the number or the text', async () => {
    const { sender, logs } = setup([channel()], async () => {
      throw new ConflictError('5545999990000 Olá');
    });
    assert.equal(await sender.send(input), 'failed');
    assert.deepEqual(logs, ['buyer WhatsApp notification failed']);
  });
});
