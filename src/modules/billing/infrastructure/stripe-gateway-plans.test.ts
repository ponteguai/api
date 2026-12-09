import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { GatewayError } from '../../../shared/domain/errors';
import { StripeBillingGateway } from './stripe-gateway';
import { FakeStripeServer } from './testing/fake-stripe-server';

describe('StripeBillingGateway plan management (against the fake Stripe server)', () => {
  const stripe = new FakeStripeServer();
  let gateway: StripeBillingGateway;

  before(async () => {
    const base = new URL(await stripe.start());
    gateway = new StripeBillingGateway({ secretKey: 'sk_test_x', host: base.hostname, port: Number(base.port), protocol: 'http', timeoutMs: 2_000 });
  });
  after(() => stripe.stop());

  it('creates a product and a monthly BRL price, and the same idempotency key returns the same objects', async () => {
    const product = await gateway.createProduct({ name: 'Pro', planKey: 'pro', idempotencyKey: 'plan:1:product' });
    const again = await gateway.createProduct({ name: 'Pro', planKey: 'pro', idempotencyKey: 'plan:1:product' });
    assert.equal(again.id, product.id);

    const price = await gateway.createPrice({ productId: product.id, amountCents: 19_900, planKey: 'pro', idempotencyKey: 'plan:1:price:19900:1' });
    assert.equal((await gateway.createPrice({ productId: product.id, amountCents: 19_900, planKey: 'pro', idempotencyKey: 'plan:1:price:19900:1' })).id, price.id);
    assert.deepEqual(await gateway.getPrice(price.id), { id: price.id, productId: product.id, active: true, currency: 'brl', amountCents: 19_900, interval: 'month', intervalCount: 1 });
  });

  it('answers null for a price Stripe does not know, and wraps other Stripe failures', async () => {
    assert.equal(await gateway.getPrice('price_missing'), null);
    const broken = new StripeBillingGateway({ secretKey: 'sk_test_x', host: '127.0.0.1', port: 1, protocol: 'http', timeoutMs: 500 });
    await assert.rejects(broken.getPrice('price_x'), GatewayError);
  });

  it('deactivates a price', async () => {
    stripe.addPrice({ id: 'price_old', amountCents: 1_000 });
    await gateway.deactivatePrice('price_old');
    assert.equal((await gateway.getPrice('price_old'))?.active, false);
  });

  it('adds the new price to the portal configuration next to the ones already allowed, once', async () => {
    stripe.portalProducts = [{ product: 'prod_a', prices: ['price_a1'] }];
    assert.equal(await gateway.allowPriceInPortal({ productId: 'prod_a', priceId: 'price_a2' }), 'done');
    assert.equal(await gateway.allowPriceInPortal({ productId: 'prod_a', priceId: 'price_a2' }), 'done');
    assert.equal(await gateway.allowPriceInPortal({ productId: 'prod_b', priceId: 'price_b1' }), 'done');
    assert.deepEqual(stripe.portalProducts, [
      { product: 'prod_a', prices: ['price_a1', 'price_a2'] },
      { product: 'prod_b', prices: ['price_b1'] },
    ]);
  });

  it('reports a manual step when there is no default portal configuration or Stripe refuses', async () => {
    stripe.portalConfigurationEnabled = false;
    assert.equal(await gateway.allowPriceInPortal({ productId: 'prod_a', priceId: 'price_a3' }), 'manual');
    stripe.portalConfigurationEnabled = true;
    const unreachable = new StripeBillingGateway({ secretKey: 'sk_test_x', host: '127.0.0.1', port: 1, protocol: 'http', timeoutMs: 500 });
    assert.equal(await unreachable.allowPriceInPortal({ productId: 'prod_a', priceId: 'price_a3' }), 'manual');
  });
});
