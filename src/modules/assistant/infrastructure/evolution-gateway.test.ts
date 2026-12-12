import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayError } from '../../../shared/domain/errors';
import { EvolutionGateway } from './evolution-gateway';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function recorder(answer: (call: Call) => { status?: number; json?: unknown }) {
  const calls: Call[] = [];
  const fetchStub = (async (url: string, init: RequestInit) => {
    const call: Call = {
      method: String(init.method),
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, json = {} } = answer(call);
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  return { calls, fetch: fetchStub };
}

const request = {
  instanceName: 'ponteguai-abc',
  integration: 'baileys' as const,
  webhookUrl: 'https://api.example.com/webhooks/evolution/abc',
  webhookSecret: 'secret',
};

describe('EvolutionGateway behind a gatekeeper', () => {
  const gatekeeper = (answer: Parameters<typeof recorder>[0]) => {
    const rec = recorder(answer);
    return { rec, gateway: new EvolutionGateway({ baseUrl: 'https://wa.example.com/', apiKey: 'project-key', instancePrefix: 'ponteguai-', fetch: rec.fetch }) };
  };

  it('creates through the gatekeeper with the project key, then sets the webhook with the instance token', async () => {
    const { rec, gateway } = gatekeeper((call) =>
      call.url.endsWith('/gatekeeper/instances') ? { status: 201, json: { hash: 'instance-token', qrcode: { base64: 'data:qr', pairingCode: null } } } : { status: 201 },
    );

    const created = await gateway.createInstance(request);

    assert.deepEqual(created, { qrBase64: 'data:qr', pairingCode: null, instanceToken: 'instance-token' });
    const [create, webhook, settings] = rec.calls;
    assert.equal(create!.url, 'https://wa.example.com/gatekeeper/instances');
    assert.equal(create!.headers['X-Project-Key'], 'project-key');
    assert.equal(create!.headers.apikey, undefined, 'the project key is not sent as an Evolution key');
    assert.deepEqual(create!.body, { instanceName: 'ponteguai-abc', integration: 'WHATSAPP-BAILEYS' });
    assert.equal(webhook!.url, 'https://wa.example.com/webhook/set/ponteguai-abc');
    assert.equal(webhook!.headers.apikey, 'instance-token');
    assert.match(JSON.stringify(webhook!.body), /Bearer secret/);
    assert.equal(settings!.url, 'https://wa.example.com/settings/set/ponteguai-abc');
  });

  it('accepts the token as hash.apikey and deletes the instance when the webhook cannot be set', async () => {
    const { rec, gateway } = gatekeeper((call) => {
      if (call.url.endsWith('/gatekeeper/instances')) return { status: 201, json: { hash: { apikey: 'token-2' } } };
      if (call.url.includes('/webhook/set/')) return { status: 400, json: { message: 'bad webhook' } };
      return {};
    });

    await assert.rejects(gateway.createInstance(request), GatewayError);

    const last = rec.calls[rec.calls.length - 1]!;
    assert.equal(last.method, 'DELETE');
    assert.equal(last.url, 'https://wa.example.com/gatekeeper/instances/ponteguai-abc');
    assert.equal(last.headers['X-Project-Key'], 'project-key');
  });

  it('refuses a name outside the prefix and a response without the instance token', async () => {
    const { rec, gateway } = gatekeeper(() => ({ status: 201, json: {} }));
    await assert.rejects(gateway.createInstance({ ...request, instanceName: 'ch-abc' }), /must start with ponteguai-/);
    await assert.rejects(gateway.createInstance(request), /did not return the instance credential/);
    assert.equal(rec.calls.length, 1, 'the first request never left');
  });

  it('reads the state and sends with the instance token, and connects with the project key', async () => {
    const { rec, gateway } = gatekeeper((call) =>
      call.url.includes('connectionState') ? { json: { instance: { state: 'open' } } } : call.url.includes('sendText') ? { json: { key: { id: 'wamid' } } } : { json: { base64: 'qr' } },
    );

    assert.equal(await gateway.getState('ponteguai-abc', 'instance-token'), 'open');
    assert.deepEqual(await gateway.sendText('ponteguai-abc', '5511999990000', 'oi', 'instance-token'), { providerMessageId: 'wamid' });
    assert.deepEqual(await gateway.connect('ponteguai-abc', null), { qrBase64: 'qr', pairingCode: null });

    assert.equal(rec.calls[0]!.headers.apikey, 'instance-token');
    assert.equal(rec.calls[1]!.headers.apikey, 'instance-token');
    assert.equal(rec.calls[2]!.url, 'https://wa.example.com/gatekeeper/instances/ponteguai-abc/connect');
    assert.equal(rec.calls[2]!.headers['X-Project-Key'], 'project-key');
  });

  it('fails clearly for a channel that has no token', async () => {
    const { rec, gateway } = gatekeeper(() => ({}));
    await assert.rejects(gateway.sendText('ponteguai-abc', '5511999990000', 'oi', null), /no WhatsApp credential/);
    assert.equal(rec.calls.length, 0);
  });

  it('closes the session and retries when Evolution cannot delete a half-paired instance', async () => {
    let deletes = 0;
    const { rec, gateway } = gatekeeper((call) => (call.url.endsWith('/logout') ? {} : call.method === 'DELETE' && ++deletes === 1 ? { status: 400, json: { message: 'not connected' } } : {}));

    await gateway.deleteInstance('ponteguai-abc');

    assert.deepEqual(rec.calls.map((call) => `${call.method} ${call.url.replace('https://wa.example.com', '')}`), [
      'DELETE /gatekeeper/instances/ponteguai-abc',
      'DELETE /gatekeeper/instances/ponteguai-abc/logout',
      'DELETE /gatekeeper/instances/ponteguai-abc',
    ]);
  });
});

describe('EvolutionGateway with the global key', () => {
  it('keeps creating, sending and deleting directly with the global key', async () => {
    const rec = recorder(() => ({ json: { qrcode: { base64: 'qr' }, state: 'open', key: { id: 'm1' } } }));
    const gateway = new EvolutionGateway({ baseUrl: 'https://evolution.example.com', apiKey: 'global-key', fetch: rec.fetch });

    assert.deepEqual(await gateway.createInstance({ ...request, instanceName: 'ch-abc' }), { qrBase64: 'qr', pairingCode: null });
    await gateway.sendText('ch-abc', '5511999990000', 'oi');
    await gateway.deleteInstance('ch-abc');

    assert.deepEqual(rec.calls.map((call) => call.url.replace('https://evolution.example.com', '')), ['/instance/create', '/message/sendText/ch-abc', '/instance/delete/ch-abc']);
    for (const call of rec.calls) assert.equal(call.headers.apikey, 'global-key');
  });
});

describe('EvolutionGateway.sendImage', () => {
  it('sends a product photo by URL with its caption, file name and image type', async () => {
    const rec = recorder(() => ({ status: 201, json: { key: { id: 'msg-1' } } }));
    const gateway = new EvolutionGateway({ baseUrl: 'https://wa.example.com', apiKey: 'global-key', fetch: rec.fetch });

    const sent = await gateway.sendImage('ponteguai-abc', '5511999990000', 'https://cdn.example.com/t/s/products/foto%201.webp', 'Sauvage · R$ 599,00');

    assert.deepEqual(sent, { providerMessageId: 'msg-1' });
    assert.equal(rec.calls[0]!.url, 'https://wa.example.com/message/sendMedia/ponteguai-abc');
    assert.deepEqual(rec.calls[0]!.body, {
      number: '5511999990000',
      mediatype: 'image',
      mimetype: 'image/webp',
      media: 'https://cdn.example.com/t/s/products/foto%201.webp',
      fileName: 'foto 1.webp',
      caption: 'Sauvage · R$ 599,00',
    });
  });

  it('omits the caption for the following photos of a product', async () => {
    const rec = recorder(() => ({ status: 201, json: {} }));
    const gateway = new EvolutionGateway({ baseUrl: 'https://wa.example.com', apiKey: 'global-key', fetch: rec.fetch });
    await gateway.sendImage('ponteguai-abc', '5511999990000', 'https://cdn.example.com/a.jpg', null);
    assert.equal((rec.calls[0]!.body as Record<string, unknown>).caption, undefined);
    assert.equal((rec.calls[0]!.body as Record<string, unknown>).mimetype, 'image/jpeg');
  });
});