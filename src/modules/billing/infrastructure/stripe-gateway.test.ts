import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import Stripe from 'stripe';
import { GatewayError, UnauthenticatedError } from '../../../shared/domain/errors';
import { InvoiceNotEditableError } from '../application/ports';
import { StripeBillingGateway, StripeWebhookVerifier } from './stripe-gateway';

interface Captured {
  method?: string;
  path?: string;
  authorization?: string;
  idempotencyKey?: string;
  form: URLSearchParams;
  query: URLSearchParams;
}

describe('StripeBillingGateway (against a local fake Stripe)', () => {
  let server: Server;
  let port: number;
  let calls: Captured[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };

  before(async () => {
    server = createServer((request: IncomingMessage, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        calls.push({
          method: request.method,
          path: url.pathname,
          authorization: request.headers.authorization,
          idempotencyKey: request.headers['idempotency-key'] as string | undefined,
          form: new URLSearchParams(Buffer.concat(chunks).toString('utf8')),
          query: url.searchParams,
        });
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const gateway = () => new StripeBillingGateway({ secretKey: 'sk_test_secret', host: '127.0.0.1', port, protocol: 'http', timeoutMs: 2_000 });
  const last = () => calls[calls.length - 1]!;
  const respond = (body: unknown, status = 200) => {
    calls = [];
    reply = { status, body };
  };

  it('creates the customer with the tenant id in the metadata and an idempotency key', async () => {
    respond({ id: 'cus_1', object: 'customer' });
    const customer = await gateway().createCustomer({ tenantId: 'tenant-1', name: 'Loja Foz', email: 'dono@example.com' });

    assert.equal(customer.id, 'cus_1');
    assert.equal(last().method, 'POST');
    assert.equal(last().path, '/v1/customers');
    assert.equal(last().authorization, 'Bearer sk_test_secret');
    assert.equal(last().idempotencyKey, 'customer:tenant-1');
    assert.equal(last().form.get('metadata[tenant_id]'), 'tenant-1');
    assert.equal(last().form.get('email'), 'dono@example.com');
    assert.equal(last().form.get('preferred_locales[0]'), 'pt-BR', 'Stripe e-mails the customer in Brazilian Portuguese');
  });

  it('creates a subscription checkout session with the server-built redirects and the optional trial', async () => {
    respond({ id: 'cs_1', object: 'checkout.session', url: 'https://checkout.stripe.com/c/pay/cs_1' });
    const session = await gateway().createCheckoutSession({
      customerId: 'cus_1',
      priceId: 'price_pro',
      tenantId: 'tenant-1',
      successUrl: 'https://app.example.com/ok',
      cancelUrl: 'https://app.example.com/cancel',
      trialDays: 7,
    });

    assert.equal(session.url, 'https://checkout.stripe.com/c/pay/cs_1');
    assert.equal(last().path, '/v1/checkout/sessions');
    assert.equal(last().form.get('mode'), 'subscription');
    assert.equal(last().form.get('locale'), 'pt-BR');
    assert.equal(last().form.get('customer'), 'cus_1');
    assert.equal(last().form.get('line_items[0][price]'), 'price_pro');
    assert.equal(last().form.get('success_url'), 'https://app.example.com/ok');
    assert.equal(last().form.get('subscription_data[metadata][tenant_id]'), 'tenant-1');
    assert.equal(last().form.get('subscription_data[trial_period_days]'), '7');
  });

  it('omits the trial when there is none', async () => {
    respond({ id: 'cs_2', object: 'checkout.session', url: 'https://checkout.stripe.com/c/pay/cs_2' });
    await gateway().createCheckoutSession({
      customerId: 'cus_1',
      priceId: 'price_pro',
      tenantId: 'tenant-1',
      successUrl: 'https://app.example.com/ok',
      cancelUrl: 'https://app.example.com/cancel',
      trialDays: null,
    });
    assert.equal(last().form.has('subscription_data[trial_period_days]'), false);
  });

  it('opens the billing portal', async () => {
    respond({ id: 'bps_1', object: 'billing_portal.session', url: 'https://billing.stripe.com/p/session/bps_1' });
    const portal = await gateway().createPortalSession({ customerId: 'cus_1', returnUrl: 'https://app.example.com/billing' });
    assert.equal(portal.url, 'https://billing.stripe.com/p/session/bps_1');
    assert.equal(last().path, '/v1/billing_portal/sessions');
    assert.equal(last().form.get('return_url'), 'https://app.example.com/billing');
    assert.equal(last().form.get('locale'), 'pt-BR');
  });

  it('reads the period from the subscription items (current API) and ignores unknown statuses', async () => {
    respond({
      id: 'sub_1',
      object: 'subscription',
      customer: 'cus_1',
      status: 'active',
      currency: 'brl',
      start_date: 1_778_000_000,
      cancel_at_period_end: false,
      ended_at: null,
      items: { object: 'list', data: [{ id: 'si_1', price: { id: 'price_pro' }, current_period_start: 1_780_000_000, current_period_end: 1_782_592_000 }] },
    });
    const view = await gateway().getSubscription('sub_1');

    assert.equal(last().method, 'GET');
    assert.equal(last().path, '/v1/subscriptions/sub_1');
    assert.equal(view.status, 'active');
    assert.equal(view.customerId, 'cus_1');
    assert.equal(view.priceId, 'price_pro');
    assert.equal(view.currency, 'brl');
    assert.equal(view.startedAt.getTime(), 1_778_000_000_000);
    assert.equal(view.currentPeriodEnd?.getTime(), 1_782_592_000_000);
    assert.equal(view.endedAt, null);
  });

  it('adds the fee as an invoice item attached to the renewal invoice, idempotently', async () => {
    respond({ id: 'ii_1', object: 'invoiceitem' });
    const item = await gateway().addInvoiceItem({
      tenantId: 'tenant-1',
      customerId: 'cus_1',
      invoiceId: 'in_1',
      amountCents: 12_345,
      currency: 'brl',
      description: 'Taxa sobre faturamento',
      idempotencyKey: 'fee:in_1',
    });

    assert.equal(item.id, 'ii_1');
    assert.equal(last().path, '/v1/invoiceitems');
    assert.equal(last().idempotencyKey, 'fee:in_1');
    assert.equal(last().form.get('invoice'), 'in_1');
    assert.equal(last().form.get('amount'), '12345');
    assert.equal(last().form.get('currency'), 'brl');
    assert.equal(last().form.get('metadata[kind]'), 'revenue_fee');
  });

  it('reports an already finalized invoice as a domain error', async () => {
    respond({ error: { type: 'invalid_request_error', code: 'invoice_not_editable', message: 'You can only edit draft invoices.' } }, 400);
    await assert.rejects(
      gateway().addInvoiceItem({ tenantId: 't', customerId: 'cus_1', invoiceId: 'in_1', amountCents: 100, currency: 'brl', description: 'x', idempotencyKey: 'fee:in_1' }),
      InvoiceNotEditableError,
    );
  });

  it('turns other Stripe failures into gateway errors without leaking the key', async () => {
    respond({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer: cus_x' } }, 404);
    await assert.rejects(gateway().createPortalSession({ customerId: 'cus_x', returnUrl: 'https://app.example.com' }), (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.match(error.message, /No such customer/);
      assert.doesNotMatch(error.message, /sk_test_secret/);
      return true;
    });
  });

  it('settles a stand-alone final invoice: item first, then the invoice, both idempotent per ledger key', async () => {
    calls = [];
    reply = { status: 200, body: { id: 'in_final', object: 'invoice' } };
    const result = await gateway().createSettlementInvoice({
      tenantId: 'tenant-1',
      customerId: 'cus_1',
      amountCents: 5_000,
      currency: 'brl',
      description: 'Taxa final',
      ledgerKey: 'final:sub_1',
    });

    assert.equal(result.invoiceId, 'in_final');
    assert.deepEqual(calls.map((call) => call.path), ['/v1/invoiceitems', '/v1/invoices']);
    assert.deepEqual(calls.map((call) => call.idempotencyKey), ['final:sub_1:item', 'final:sub_1:invoice']);
    assert.equal(calls[1]!.form.get('auto_advance'), 'true');
    assert.equal(calls[1]!.form.get('pending_invoice_items_behavior'), 'include');
    assert.equal(calls[1]!.form.get('metadata[ledger_key]'), 'final:sub_1');
  });

  it('cancels a subscription now, without proration or a final invoice, idempotently', async () => {
    respond({ id: 'sub_1', object: 'subscription', status: 'canceled' });
    await gateway().cancelSubscription('sub_1');

    assert.deepEqual([last().method, last().path, last().idempotencyKey], ['DELETE', '/v1/subscriptions/sub_1', 'cancel:sub_1']);
    const params = last().form.size > 0 ? last().form : last().query;
    assert.deepEqual([params.get('prorate'), params.get('invoice_now')], ['false', 'false']);
  });

  it('ends a trial now without proration', async () => {
    respond({ id: 'sub_1', object: 'subscription', status: 'active' });
    await gateway().endTrial('sub_1');

    assert.deepEqual([last().method, last().path], ['POST', '/v1/subscriptions/sub_1']);
    assert.deepEqual([last().form.get('trial_end'), last().form.get('proration_behavior')], ['now', 'none']);
  });
});

describe('StripeWebhookVerifier', () => {
  const secret = 'whsec_test_secret';
  const verifier = () => new StripeWebhookVerifier({ secretKey: 'sk_test_secret' }, secret);
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'invoice.created', data: { object: { id: 'in_1', customer: 'cus_1' } } });
  const sign = (body: string, signingSecret = secret) => Stripe.webhooks.generateTestHeaderString({ payload: body, secret: signingSecret });

  it('accepts a correctly signed event', () => {
    const event = verifier().verify(Buffer.from(payload), sign(payload));
    assert.equal(event.id, 'evt_1');
    assert.equal(event.type, 'invoice.created');
    assert.equal(event.object.customer, 'cus_1');
  });

  it('rejects a missing, forged or tampered signature', () => {
    assert.throws(() => verifier().verify(Buffer.from(payload), undefined), UnauthenticatedError);
    assert.throws(() => verifier().verify(Buffer.from(payload), sign(payload, 'whsec_other')), UnauthenticatedError);
    assert.throws(() => verifier().verify(Buffer.from(payload.replace('cus_1', 'cus_2')), sign(payload)), UnauthenticatedError);
  });
});
