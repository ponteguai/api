import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeStripeRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  idempotencyKey: string | undefined;
  /** The decoded form body, bracket syntax intact (`line_items[0][price]`). */
  form: Record<string, string>;
}

interface FakePrice {
  id: string;
  object: 'price';
  active: boolean;
  currency: string;
  unit_amount: number;
  product: string;
  recurring: { interval: string; interval_count: number } | null;
}

/**
 * A fake of the Stripe REST endpoints the platform's plan management and checkout use, for pointing the API at through
 * pointing a test at it (`new StripeBillingGateway({ host, port, protocol })`): customers, products, prices (idempotent by `Idempotency-Key`), checkout sessions,
 * billing portal sessions and the default portal configuration. It does not simulate subscriptions or invoices.
 */
export class FakeStripeServer {
  readonly requests: FakeStripeRequest[] = [];
  readonly prices = new Map<string, FakePrice>();
  readonly products = new Map<string, { id: string; name: string }>();
  /** The default Billing Portal configuration: which products/prices tenants may switch between. */
  portalProducts: { product: string; prices: string[] }[] = [];
  portalConfigurationEnabled = true;
  private readonly replays = new Map<string, unknown>();
  private sequence = 0;
  /** Ids are unique per server instance: tests share a database that keeps the plans of earlier runs. */
  private readonly run = Math.random().toString(36).slice(2, 8);
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      this.collect(request)
        .then((body) => this.handle(request, response, body))
        .catch(() => {
          response.writeHead(500).end();
        });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  addPrice(price: { id: string; amountCents: number; product?: string; active?: boolean; currency?: string; interval?: string }): void {
    this.prices.set(price.id, {
      id: price.id,
      object: 'price',
      active: price.active ?? true,
      currency: price.currency ?? 'brl',
      unit_amount: price.amountCents,
      product: price.product ?? 'prod_seeded',
      recurring: { interval: price.interval ?? 'month', interval_count: 1 },
    });
  }

  requestsTo(method: string, path: string): FakeStripeRequest[] {
    return this.requests.filter((request) => request.method === method && request.path === path);
  }

  private collect(request: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks)));
      request.on('error', reject);
    });
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_fake${this.run}${this.sequence}`;
  }

  private handle(request: IncomingMessage, response: ServerResponse, body: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    const form = Object.fromEntries(new URLSearchParams(body.toString('utf8')));
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined;
    this.requests.push({ method, path: url.pathname, authorization: request.headers.authorization, idempotencyKey, form });

    const send = (status: number, payload: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      response.end(JSON.stringify(payload));
    };
    const missing = (what: string) => send(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${what}` } });

    if (method === 'POST' && idempotencyKey && this.replays.has(`${url.pathname}:${idempotencyKey}`)) return send(200, this.replays.get(`${url.pathname}:${idempotencyKey}`));
    const created = (payload: unknown) => {
      if (idempotencyKey) this.replays.set(`${url.pathname}:${idempotencyKey}`, payload);
      send(200, payload);
    };

    if (method === 'POST' && url.pathname === '/v1/customers') return created({ object: 'customer', id: this.nextId('cus') });
    if (method === 'POST' && url.pathname === '/v1/products') {
      const product = { id: this.nextId('prod'), name: form.name ?? '' };
      this.products.set(product.id, product);
      return created({ object: 'product', ...product });
    }
    if (method === 'POST' && url.pathname === '/v1/prices') {
      const price: FakePrice = {
        id: this.nextId('price'),
        object: 'price',
        active: true,
        currency: form.currency ?? 'brl',
        unit_amount: Number(form.unit_amount),
        product: form.product ?? '',
        recurring: form['recurring[interval]'] ? { interval: form['recurring[interval]'], interval_count: Number(form['recurring[interval_count]'] ?? 1) } : null,
      };
      this.prices.set(price.id, price);
      return created(price);
    }
    const priceMatch = /^\/v1\/prices\/([^/]+)$/.exec(url.pathname);
    if (priceMatch) {
      const price = this.prices.get(decodeURIComponent(priceMatch[1]!));
      if (!price) return missing('price');
      if (method === 'POST' && form.active !== undefined) price.active = form.active === 'true';
      return send(200, price);
    }
    if (method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const id = this.nextId('cs');
      return created({ object: 'checkout.session', id, url: `https://checkout.fake.test/${id}` });
    }
    if (method === 'POST' && url.pathname === '/v1/billing_portal/sessions') {
      const id = this.nextId('bps');
      return created({ object: 'billing_portal.session', id, url: `https://billing.fake.test/${id}` });
    }
    if (method === 'GET' && url.pathname === '/v1/billing_portal/configurations') {
      return send(200, { object: 'list', has_more: false, url: url.pathname, data: this.portalConfigurationEnabled ? [this.portalConfiguration()] : [] });
    }
    if (method === 'POST' && url.pathname === '/v1/billing_portal/configurations/bpc_fake') {
      const products = new Map<number, { product: string; prices: string[] }>();
      for (const [key, value] of Object.entries(form)) {
        const match = /^features\[subscription_update\]\[products\]\[(\d+)\]\[(product|prices)\](?:\[(\d+)\])?$/.exec(key);
        if (!match) continue;
        const entry = products.get(Number(match[1])) ?? { product: '', prices: [] };
        if (match[2] === 'product') entry.product = value;
        else entry.prices[Number(match[3])] = value;
        products.set(Number(match[1]), entry);
      }
      this.portalProducts = [...products.values()];
      return send(200, this.portalConfiguration());
    }
    return send(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: `Unrecognized request URL (${method} ${url.pathname})` } });
  }

  private portalConfiguration(): unknown {
    return {
      object: 'billing_portal.configuration',
      id: 'bpc_fake',
      is_default: true,
      active: true,
      features: { subscription_update: { enabled: true, default_allowed_updates: ['price'], products: this.portalProducts, proration_behavior: 'create_prorations' } },
    };
  }
}
