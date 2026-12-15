import type { BillingGateway, StripePriceView } from '../../application/ports';

/** An in-memory `BillingGateway` for plan management tests: idempotent products/prices, scriptable portal and faults. */
export class FakeBillingGateway {
  products: string[] = [];
  prices = new Map<string, StripePriceView>();
  /** idempotency key -> id */
  created = new Map<string, string>();
  deactivated: string[] = [];
  portal: 'done' | 'manual' = 'done';
  portalCalls: { productId: string; priceId: string }[] = [];
  failCreatePrice = false;
  failDeactivate = false;

  gateway: BillingGateway = {
    createCustomer: async () => ({ id: 'cus_x' }),
    createCheckoutSession: async () => ({ url: 'https://x' }),
    createPortalSession: async () => ({ url: 'https://x' }),
    getSubscription: async () => {
      throw new Error('not used');
    },
    cancelSubscription: async () => undefined,
    endTrial: async () => undefined,
    addInvoiceItem: async () => ({ id: 'ii' }),
    createSettlementInvoice: async () => ({ invoiceId: 'in' }),
    createProduct: async ({ idempotencyKey }) => {
      const id = this.created.get(idempotencyKey) ?? `prod_${this.created.size + 1}`;
      this.created.set(idempotencyKey, id);
      if (!this.products.includes(id)) this.products.push(id);
      return { id };
    },
    createPrice: async ({ productId, amountCents, idempotencyKey }) => {
      if (this.failCreatePrice) throw new Error('Stripe rejected the request');
      const id = this.created.get(idempotencyKey) ?? `price_new${this.created.size + 1}`;
      this.created.set(idempotencyKey, id);
      this.prices.set(id, { id, productId, active: true, currency: 'brl', amountCents, interval: 'month', intervalCount: 1 });
      return { id };
    },
    getPrice: async (id) => this.prices.get(id) ?? null,
    deactivatePrice: async (id) => {
      if (this.failDeactivate) throw new Error('boom');
      this.deactivated.push(id);
    },
    allowPriceInPortal: async (input) => {
      this.portalCalls.push(input);
      return this.portal;
    },
  };
}
