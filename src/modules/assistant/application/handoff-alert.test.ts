import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StaffAlert } from '../../../shared/application/staff-alerts.port';
import type { ChatMessage } from '../domain/conversation';
import { HandoffAlerter, HANDOFF_TRANSCRIPT_MESSAGES } from './handoff-alert';

const TENANT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2030-03-04T15:00:00Z');
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};
const message = (sender: ChatMessage['sender'], body: string): ChatMessage => ({
  id: body,
  tenantId: TENANT,
  conversationId: 'c1',
  direction: sender === 'contact' ? 'in' : 'out',
  sender,
  body,
  providerMessageId: null,
  createdAt: NOW,
});
const input = { tenantId: TENANT, storeId: 's1', conversationId: 'c1', contactName: 'Maria', contactPhone: '5545999990001', reason: 'Reembolso', summary: 'Quer devolver o Sauvage que chegou quebrado.' };

function setup(options: { messages?: ChatMessage[]; send?: 'sent' | 'no_channel' | 'failed'; failRead?: boolean; withWhatsapp?: boolean } = {}) {
  const emails: StaffAlert[] = [];
  const whatsapp: { phone: string; text: string }[] = [];
  const logs: string[] = [];
  let asked = 0;
  const alerter = new HandoffAlerter({
    runner,
    conversations: {
      listMessages: async (_id: string, limit: number) => {
        asked = limit;
        if (options.failRead) throw new Error('db');
        return options.messages ?? [message('contact', 'Cheguei quebrado!'), message('agent', 'Sinto muito, vou chamar uma pessoa.')];
      },
    },
    alerts: { notify: async (_t, alert) => void emails.push(alert) },
    whatsapp:
      options.withWhatsapp === false
        ? undefined
        : {
            send: async (sent) => {
              whatsapp.push({ phone: sent.phone, text: sent.text });
              return options.send ?? 'sent';
            },
          },
    appUrl: 'https://app.example.com',
    log: (m) => void logs.push(m),
  });
  return { alerter, emails, whatsapp, logs, asked: () => asked };
}

describe('the alert to the staff when the agent hands a conversation over', () => {
  it('e-mails the reason, the agent\'s summary and the last messages', async () => {
    const { alerter, emails, asked } = setup();
    await alerter.notify(input);
    assert.equal(asked(), HANDOFF_TRANSCRIPT_MESSAGES);
    assert.equal(emails.length, 1);
    assert.deepEqual(emails[0]!.lines, [
      'Cliente: Maria (+5545999990001)',
      'Motivo: Reembolso',
      'Resumo do agente: Quer devolver o Sauvage que chegou quebrado.',
      'Últimas mensagens:',
      'Cliente: Cheguei quebrado!',
      'Agente: Sinto muito, vou chamar uma pessoa.',
    ]);
    assert.equal(emails[0]!.actionPath, '/conversations');
  });

  it('also writes to the store\'s staff number on WhatsApp, only when it has one', async () => {
    const withNumber = setup();
    await withNumber.alerter.notify({ ...input, handoffAlertPhone: '+55 (45) 99999-0002' });
    assert.equal(withNumber.whatsapp.length, 1);
    assert.equal(withNumber.whatsapp[0]!.phone, '5545999990002');
    assert.match(withNumber.whatsapp[0]!.text, /Atendimento humano necessário/);
    assert.match(withNumber.whatsapp[0]!.text, /Resumo: Quer devolver/);
    assert.match(withNumber.whatsapp[0]!.text, /https:\/\/app\.example\.com\/conversations/);

    const without = setup();
    await without.alerter.notify({ ...input, handoffAlertPhone: null });
    assert.equal(without.whatsapp.length, 0);
    const unusable = setup();
    await unusable.alerter.notify({ ...input, handoffAlertPhone: '123' });
    assert.equal(unusable.whatsapp.length, 0);
  });

  it('flattens what the customer wrote, caps long messages and works without a summary or without any messages', async () => {
    const long = 'a'.repeat(500);
    const { alerter, emails } = setup({ messages: [message('contact', `linha 1\n\nlinha 2 ${long}`)] });
    await alerter.notify({ ...input, summary: null });
    const lines = emails[0]!.lines;
    assert.ok(!lines.some((line) => line.startsWith('Resumo')));
    assert.ok(lines.at(-1)!.startsWith('Cliente: linha 1 linha 2'));
    assert.ok(lines.at(-1)!.length <= 'Cliente: '.length + 160);

    const empty = setup({ messages: [] });
    await empty.alerter.notify(input);
    assert.ok(!empty.emails[0]!.lines.includes('Últimas mensagens:'));
  });

  it('never throws: a failed read still sends the alert, a failed WhatsApp send is only logged', async () => {
    const unreadable = setup({ failRead: true });
    await unreadable.alerter.notify(input);
    assert.equal(unreadable.emails.length, 1);
    assert.ok(unreadable.logs.length > 0);

    const lost = setup({ send: 'no_channel' });
    await lost.alerter.notify({ ...input, handoffAlertPhone: '+55 45 99999-0002' });
    assert.ok(lost.logs.some((entry) => entry.includes('no_channel')));
    assert.equal(lost.emails.length, 1);
  });
});
