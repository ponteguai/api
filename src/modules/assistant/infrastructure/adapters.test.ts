import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GatewayError } from '../../../shared/domain/errors';
import { MetricsService } from '../../../shared/infrastructure/observability/metrics';
import { InMemoryAiJobQueue } from './in-memory-ai-job-queue';
import { EvolutionGateway } from './evolution-gateway';
import { OpenAiCompatibleProvider } from './openai-provider';

interface Captured { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: any }

function fakeServer() {
  let server: Server;
  const state = { last: undefined as unknown as Captured, reply: { status: 200, body: {} as unknown }, baseUrl: '' };
  return {
    state,
    start: async () => {
      server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          state.last = { method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : null };
          response.writeHead(state.reply.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(state.reply.body));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('EvolutionGateway', () => {
  const fake = fakeServer();
  before(fake.start);
  after(fake.stop);
  const gateway = () => new EvolutionGateway({ baseUrl: `${fake.state.baseUrl}/`, apiKey: 'global-key', timeoutMs: 2_000 });

  it('creates a Baileys instance wired to our webhook with a bearer secret, ignoring groups', async () => {
    fake.state.reply = { status: 201, body: { instance: { instanceName: 'i1' }, hash: 'x', qrcode: { base64: 'data:image/png;base64,AAA', pairingCode: 'ABCD1234' } } };
    const result = await gateway().createInstance({
      instanceName: 'i1', integration: 'baileys', webhookUrl: 'https://api.example.com/webhooks/evolution/c1', webhookSecret: 's3cret',
    });
    assert.deepEqual(result, { qrBase64: 'data:image/png;base64,AAA', pairingCode: 'ABCD1234' });
    const { last } = fake.state;
    assert.equal(last.method, 'POST');
    assert.equal(last.url, '/instance/create');
    assert.equal(last.headers.apikey, 'global-key');
    assert.equal(last.body.integration, 'WHATSAPP-BAILEYS');
    assert.equal(last.body.qrcode, true);
    assert.equal(last.body.groupsIgnore, true);
    assert.equal(last.body.webhook.url, 'https://api.example.com/webhooks/evolution/c1');
    assert.equal(last.body.webhook.headers.authorization, 'Bearer s3cret');
    assert.deepEqual(last.body.webhook.events, ['MESSAGES_UPSERT', 'CONNECTION_UPDATE']);
  });

  it('creates an official Cloud API instance with the Meta credentials', async () => {
    fake.state.reply = { status: 201, body: {} };
    await gateway().createInstance({
      instanceName: 'i2', integration: 'cloud', webhookUrl: 'https://x/y', webhookSecret: 's',
      cloud: { accessToken: 'EAAG...', phoneNumberId: '1234567890', businessId: 'biz1' },
    });
    const body = fake.state.last.body;
    assert.equal(body.integration, 'WHATSAPP-BUSINESS');
    assert.equal(body.qrcode, false);
    assert.deepEqual([body.token, body.number, body.businessId], ['EAAG...', '1234567890', 'biz1']);
  });

  it('connects, reads the state and sends text', async () => {
    fake.state.reply = { status: 200, body: { base64: 'QR', pairingCode: 'PAIR' } };
    assert.deepEqual(await gateway().connect('i1'), { qrBase64: 'QR', pairingCode: 'PAIR' });
    assert.equal(fake.state.last.url, '/instance/connect/i1');

    fake.state.reply = { status: 200, body: { instance: { instanceName: 'i1', state: 'open' } } };
    assert.equal(await gateway().getState('i1'), 'open');
    fake.state.reply = { status: 200, body: { instance: { state: 'weird' } } };
    assert.equal(await gateway().getState('i1'), 'close');

    fake.state.reply = { status: 201, body: { key: { id: 'MSG1' } } };
    assert.deepEqual(await gateway().sendText('i1', '5545999990000', 'Olá!'), { providerMessageId: 'MSG1' });
    assert.equal(fake.state.last.url, '/message/sendText/i1');
    assert.deepEqual(fake.state.last.body, { number: '5545999990000', text: 'Olá!' });
  });

  it('treats deleting a missing instance as done, and surfaces other errors', async () => {
    fake.state.reply = { status: 404, body: {} };
    await gateway().deleteInstance('gone');
    assert.equal(fake.state.last.method, 'DELETE');

    fake.state.reply = { status: 400, body: { response: { message: ['instance already exists'] }, message: 'Bad Request' } };
    await assert.rejects(gateway().createInstance({ instanceName: 'i', integration: 'baileys', webhookUrl: 'u', webhookSecret: 's' }), GatewayError);
    await assert.rejects(new EvolutionGateway({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k', timeoutMs: 300 }).getState('i'), GatewayError);
  });
});

describe('OpenAiCompatibleProvider', () => {
  const fake = fakeServer();
  before(fake.start);
  after(fake.stop);
  const provider = () => new OpenAiCompatibleProvider({ apiKey: 'sk-test', baseUrl: `${fake.state.baseUrl}/v1/`, defaultModel: 'default-model', timeoutMs: 2_000 });
  const tools = [{ name: 'search_catalog' as const, description: 'Search', parameters: { type: 'object', properties: {} } }];

  it('sends messages, tools and the default model, and parses a text reply', async () => {
    fake.state.reply = { status: 200, body: { choices: [{ message: { role: 'assistant', content: '  Olá! ' } }] } };
    const result = await provider().complete({
      model: null, temperature: 0.2, tools,
      messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'oi' }],
    });
    assert.deepEqual(result, { text: 'Olá!', toolCalls: [] });
    const { last } = fake.state;
    assert.equal(last.url, '/v1/chat/completions');
    assert.equal(last.headers.authorization, 'Bearer sk-test');
    assert.equal(last.body.model, 'default-model');
    assert.equal(last.body.temperature, 0.2);
    assert.equal(last.body.tool_choice, 'auto');
    assert.deepEqual(last.body.tools[0], { type: 'function', function: { name: 'search_catalog', description: 'Search', parameters: { type: 'object', properties: {} } } });
  });

  it('parses tool calls and round-trips tool results in the wire format', async () => {
    fake.state.reply = {
      status: 200,
      body: { choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_catalog', arguments: '{"query":"iphone"}' } }] } }] },
    };
    const first = await provider().complete({ model: 'custom', temperature: 0, tools, messages: [{ role: 'user', content: 'iphone?' }] });
    assert.deepEqual(first.toolCalls, [{ id: 'call_1', name: 'search_catalog', arguments: '{"query":"iphone"}' }]);
    assert.equal(fake.state.last.body.model, 'custom');

    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Temos sim.' } }] } };
    await provider().complete({
      model: null, temperature: 0, tools: [],
      messages: [
        { role: 'user', content: 'iphone?' },
        { role: 'assistant', content: null, toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: 'call_1', content: '[{"name":"iPhone"}]' },
      ],
    });
    const wire = fake.state.last.body.messages;
    assert.deepEqual(wire[1], { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_catalog', arguments: '{"query":"iphone"}' } }] });
    assert.deepEqual(wire[2], { role: 'tool', tool_call_id: 'call_1', content: '[{"name":"iPhone"}]' });
    assert.equal(fake.state.last.body.tools, undefined, 'no tools, no tool_choice');
  });

  it('reports the tokens of an answer (to the callback and in the response), and nothing when the provider omits them', async () => {
    const seen: { inputTokens: number; outputTokens: number }[] = [];
    const counting = new OpenAiCompatibleProvider({ apiKey: 'sk-test', baseUrl: `${fake.state.baseUrl}/v1`, defaultModel: 'm', timeoutMs: 2_000, onUsage: (usage) => seen.push(usage) });
    const ask = () => counting.complete({ model: null, temperature: 0, tools: [], messages: [{ role: 'user', content: 'oi' }] });

    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Olá' } }], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127 } } };
    assert.deepEqual((await ask()).usage, { inputTokens: 120, outputTokens: 7 });
    assert.deepEqual(seen, [{ inputTokens: 120, outputTokens: 7 }]);

    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Olá' } }], usage: { prompt_tokens: 'many' } } };
    assert.equal((await ask()).usage, undefined);
    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Olá' } }] } };
    assert.equal('usage' in (await ask()), false);
    assert.equal(seen.length, 1, 'unknown usage is not reported as zero');

    const throwing = new OpenAiCompatibleProvider({ apiKey: 'k', baseUrl: `${fake.state.baseUrl}/v1`, defaultModel: 'm', onUsage: () => { throw new Error('boom'); } });
    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Olá' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } };
    assert.equal((await throwing.complete({ model: null, temperature: 0, tools: [], messages: [] })).text, 'Olá', 'a failing callback never breaks the answer');
  });

  it('feeds the token counters of the metrics', async () => {
    const metrics = new MetricsService();
    const counting = new OpenAiCompatibleProvider({ apiKey: 'k', baseUrl: `${fake.state.baseUrl}/v1`, defaultModel: 'm', onUsage: (usage) => metrics.observeLlmUsage(usage) });
    fake.state.reply = { status: 200, body: { choices: [{ message: { content: 'Olá' } }], usage: { prompt_tokens: 30, completion_tokens: 4 } } };
    await counting.complete({ model: null, temperature: 0, tools: [], messages: [] });
    await counting.complete({ model: null, temperature: 0, tools: [], messages: [] });
    const text = await metrics.render();
    assert.match(text, /ponteguai_llm_tokens_total\{direction="input"\} 60/);
    assert.match(text, /ponteguai_llm_tokens_total\{direction="output"\} 8/);
  });

  it('fails clearly on provider errors and empty answers', async () => {
    fake.state.reply = { status: 429, body: { error: { message: 'rate limited' } } };
    await assert.rejects(provider().complete({ model: null, temperature: 0, tools: [], messages: [] }), /rate limited/);
    fake.state.reply = { status: 200, body: { choices: [{ message: { content: '' } }] } };
    await assert.rejects(provider().complete({ model: null, temperature: 0, tools: [], messages: [] }), GatewayError);
    fake.state.reply = { status: 200, body: {} };
    await assert.rejects(provider().complete({ model: null, temperature: 0, tools: [], messages: [] }), GatewayError);
  });
});

describe('InMemoryAiJobQueue (test double of the durable queue)', () => {
  it('keeps one pending turn per conversation, however many messages arrived', async () => {
    const queue = new InMemoryAiJobQueue();
    for (let i = 0; i < 5; i++) await queue.enqueue('tenant-1', 'conversation-a');
    await queue.enqueue('tenant-1', 'conversation-b');
    assert.equal(queue.pending.get('conversation-a')?.merged, 5);
    const runs: string[] = [];
    assert.equal(await queue.drain((tenantId, conversationId) => Promise.resolve(void runs.push(`${tenantId}/${conversationId}`))), 2);
    assert.deepEqual(runs.sort(), ['tenant-1/conversation-a', 'tenant-1/conversation-b']);
    assert.equal(queue.pending.size, 0);
  });
});
