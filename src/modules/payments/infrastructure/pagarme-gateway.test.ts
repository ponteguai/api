import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GatewayError, GatewayRejectedError } from '../../../shared/domain/errors';
import { PagarmeGateway } from './pagarme-gateway';

interface Captured {
  method?: string;
  url?: string;
  authorization?: string;
  body: unknown;
}

describe('PagarmeGateway', () => {
  let server: Server;
  let baseUrl: string;
  let last: Captured;
  let reply: { status: number; body: unknown } = { status: 200, body: {} };

  before(async () => {
    server = createServer((request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        last = { method: request.method, url: request.url, authorization: request.headers.authorization, body: raw ? JSON.parse(raw) : null };
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const gateway = () => new PagarmeGateway({ baseUrl, timeoutMs: 2_000 });
  const request = {
    orderCode: '11111111-2222-4333-8444-555555555555',
    items: [{ name: 'iPhone 15', unitAmountCents: 450_000, quantity: 2 }],
    totalCents: 900_000,
    acceptedMethods: ['pix', 'credit_card', 'boleto'] as ('pix' | 'credit_card' | 'boleto')[],
    maxInstallments: 3,
    expiresInMinutes: 1_440,
  };

  it('creates a payment link with Basic auth and the documented payload', async () => {
    reply = { status: 200, body: { id: 'pl_123', url: 'https://checkout.pagar.me/pl_123', status: 'active' } };
    const result = await gateway().createPaymentLink('sk_test_secret', request);

    assert.deepEqual(result, { providerLinkId: 'pl_123', url: 'https://checkout.pagar.me/pl_123' });
    assert.equal(last.method, 'POST');
    assert.equal(last.url, '/paymentlinks');
    assert.equal(last.authorization, `Basic ${Buffer.from('sk_test_secret:').toString('base64')}`);
    const body = last.body as Record<string, any>;
    assert.equal(body.type, 'order');
    assert.equal(body.order_code, request.orderCode);
    assert.equal(body.max_paid_sessions, 1);
    assert.equal(body.expires_in, 1_440);
    assert.deepEqual(body.payment_settings.accepted_payment_methods, ['pix', 'credit_card', 'boleto']);
    assert.deepEqual(body.payment_settings.credit_card_settings, {
      operation_type: 'auth_and_capture',
      installments_setup: { max_installments: 3, amount: 900_000 },
    });
    assert.deepEqual(body.payment_settings.boleto_settings, { due_in: 3 });
    assert.ok(body.payment_settings.pix_settings.expires_in > 0);
    assert.deepEqual(body.cart_settings.items, [
      { name: 'iPhone 15', description: 'iPhone 15', amount: 450_000, default_quantity: 2 },
    ]);
  });

  it('only sends settings for the accepted methods', async () => {
    reply = { status: 200, body: { id: 'pl_1', url: 'https://x' } };
    await gateway().createPaymentLink('sk_test_secret', { ...request, acceptedMethods: ['pix'] });
    const settings = (last.body as any).payment_settings;
    assert.deepEqual(Object.keys(settings).sort(), ['accepted_payment_methods', 'pix_settings']);
  });

  it('reads the provider order and its charges, which are the source of truth for payment state', async () => {
    reply = {
      status: 200,
      body: {
        id: 'or_9', code: request.orderCode, status: 'paid', amount: 900_000,
        charges: [
          { id: 'ch_1', status: 'paid', payment_method: 'credit_card', amount: 900_000, paid_amount: 900_000, canceled_amount: 100_000 },
          { id: 'ch_2', status: 'failed', payment_method: 'pix', amount: 900_000 },
          { status: 'paid' },
        ],
      },
    };
    const order = await gateway().getOrder('sk_live_secret', 'or_9');
    assert.equal(last.method, 'GET');
    assert.equal(last.url, '/orders/or_9');
    assert.deepEqual(order, {
      id: 'or_9',
      code: request.orderCode,
      status: 'paid',
      amountCents: 900_000,
      charges: [
        { id: 'ch_1', status: 'paid', paymentMethod: 'credit_card', amountCents: 900_000, paidAmountCents: 900_000, canceledAmountCents: 100_000 },
        { id: 'ch_2', status: 'failed', paymentMethod: 'pix', amountCents: 900_000, paidAmountCents: 0, canceledAmountCents: 0 },
      ],
    });
  });

  it('cancels (refunds) part of a charge with DELETE /charges/{id} and reads what came back', async () => {
    reply = {
      status: 200,
      body: { id: 'ch_1', status: 'partial_canceled', canceled_amount: 25_000, last_transaction: { status: 'refunded' } },
    };
    const result = await gateway().refundCharge('sk_test_secret', 'ch_1', { amountCents: 25_000 });
    assert.equal(last.method, 'DELETE');
    assert.equal(last.url, '/charges/ch_1');
    assert.equal(last.authorization, `Basic ${Buffer.from('sk_test_secret:').toString('base64')}`);
    assert.deepEqual(last.body, { amount: 25_000 });
    assert.deepEqual(result, { chargeStatus: 'partial_canceled', canceledAmountCents: 25_000, lastTransactionStatus: 'refunded' });

    await gateway().refundCharge('sk_test_secret', 'ch/1', { amountCents: 100, reasonCode: '4352' });
    assert.equal(last.url, '/charges/ch%2F1', 'the charge id is encoded');
    assert.deepEqual(last.body, { amount: 100, reason: '4352' });

    reply = { status: 200, body: { id: 'ch_2', status: 'processing', last_transaction: { status: 'pending_refund' } } };
    assert.deepEqual(await gateway().refundCharge('sk_test_secret', 'ch_2', { amountCents: 100 }), { chargeStatus: 'processing', canceledAmountCents: null, lastTransactionStatus: 'pending_refund' });
  });

  it('separates a refusal by the provider, an outage and rejected credentials, without leaking keys', async () => {
    reply = { status: 422, body: { message: 'Charge already canceled with key sk_test_abcdef123456' } };
    await assert.rejects(gateway().refundCharge('sk_test_x', 'ch_1', { amountCents: 1 }), (error: Error) => {
      assert.ok(error instanceof GatewayRejectedError);
      assert.ok(!error.message.includes('abcdef123456'));
      return true;
    });
    reply = { status: 401, body: { message: 'denied' } };
    await assert.rejects(gateway().refundCharge('sk_test_x', 'ch_1', { amountCents: 1 }), GatewayRejectedError);
    reply = { status: 503, body: { message: 'down' } };
    await assert.rejects(gateway().refundCharge('sk_test_x', 'ch_1', { amountCents: 1 }), (error: Error) => error instanceof GatewayError && !(error instanceof GatewayRejectedError));
  });

  it('maps provider failures to GatewayError without leaking the secret', async () => {
    reply = { status: 401, body: { message: 'Authorization has been denied' } };
    await assert.rejects(gateway().getOrder('sk_test_topsecret', 'or_1'), (error: Error) => {
      assert.ok(error instanceof GatewayError);
      assert.ok(!error.message.includes('topsecret'));
      return true;
    });

    reply = { status: 422, body: { message: 'The request is invalid.' } };
    await assert.rejects(gateway().createPaymentLink('sk_test_x', request), /invalid/);

    reply = { status: 200, body: { id: 'pl_1' } };
    await assert.rejects(gateway().createPaymentLink('sk_test_x', request), GatewayError);
  });

  it('reports network failures and timeouts as GatewayError', async () => {
    const unreachable = new PagarmeGateway({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
    await assert.rejects(unreachable.getOrder('sk_test_x', 'or_1'), GatewayError);
  });

  it('targets the sandbox for test keys and production otherwise', async () => {
    const seen: string[] = [];
    const spy = new PagarmeGateway({
      fetch: (async (url: string) => {
        seen.push(url);
        return new Response(JSON.stringify({ id: 'or_1', status: 'paid' }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await spy.getOrder('sk_test_abc', 'or_1');
    await spy.getOrder('sk_live_abc', 'or_1');
    assert.deepEqual(seen, ['https://sdx-api.pagar.me/core/v5/orders/or_1', 'https://api.pagar.me/core/v5/orders/or_1']);
  });
});
