import Stripe from 'stripe';
import { GatewayError, UnauthenticatedError } from '../../../shared/domain/errors';
import {
  InvoiceNotEditableError,
  type BillingEvent,
  type BillingGateway,
  type BillingWebhookVerifier,
  type StripePriceView,
  type StripeSubscriptionView,
} from '../application/ports';
import { SUBSCRIPTION_STATUSES, type SubscriptionStatus } from '../domain/subscription';

export interface StripeOptions {
  secretKey: string;
  /** Point the SDK at another host (tests use a local fake). */
  host?: string;
  port?: number;
  protocol?: 'http' | 'https';
  timeoutMs?: number;
  /** Receives the outcome class (2xx, 4xx, 5xx, error) and the duration of every HTTP call to Stripe (metrics). */
  observe?: (outcome: '2xx' | '3xx' | '4xx' | '5xx' | 'error', seconds: number) => void;
}

const toDate = (seconds: number | null | undefined): Date | null => (typeof seconds === 'number' ? new Date(seconds * 1000) : null);

/** Gateway options from the environment. */
export function stripeOptionsFromEnv(env: { STRIPE_SECRET_KEY?: string | undefined }): StripeOptions {
  return { secretKey: env.STRIPE_SECRET_KEY! };
}
const idOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') return (value as { id: string }).id;
  return null;
};

/** The SDK's own Node HTTP client, timed. Behavior is unchanged; every attempt (retries included) is observed. */
class ObservedHttpClient extends Stripe.HttpClient {
  constructor(
    private readonly inner: Stripe.HttpClient,
    private readonly observe: NonNullable<StripeOptions['observe']>,
  ) {
    super();
  }

  override getClientName(): string {
    return this.inner.getClientName();
  }

  override async makeRequest(...args: Parameters<Stripe.HttpClient['makeRequest']>): ReturnType<Stripe.HttpClient['makeRequest']> {
    const started = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - started) / 1e9;
    try {
      const response = await this.inner.makeRequest(...args);
      this.observe(`${Math.floor(response.getStatusCode() / 100)}xx` as '2xx', elapsed());
      return response;
    } catch (error) {
      this.observe('error', elapsed());
      throw error;
    }
  }
}

function createClient(options: StripeOptions): Stripe {
  return new Stripe(options.secretKey, {
    host: options.host,
    port: options.port,
    protocol: options.protocol,
    timeout: options.timeoutMs ?? 20_000,
    maxNetworkRetries: 1,
    appInfo: { name: 'ponteguai-api' },
    ...(options.observe ? { httpClient: new ObservedHttpClient(Stripe.createNodeHttpClient(), options.observe) } : {}),
  });
}

function isInvoiceNotEditable(error: unknown): boolean {
  if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) return false;
  const code = error.code ?? '';
  return code.startsWith('invoice_') || /finaliz|no longer editable|not editable|already (paid|been finalized)/i.test(error.message);
}

/** Converts Stripe failures into the platform's errors. The message is Stripe's own, without credentials. */
async function call<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (isInvoiceNotEditable(error)) throw new InvoiceNotEditableError();
    if (error instanceof Stripe.errors.StripeError) throw new GatewayError(`Stripe rejected the request: ${error.message.slice(0, 200)}`);
    throw new GatewayError('Could not reach Stripe');
  }
}

export class StripeBillingGateway implements BillingGateway {
  private readonly stripe: Stripe;

  constructor(options: StripeOptions) {
    this.stripe = createClient(options);
  }

  async createCustomer(input: { tenantId: string; name: string; email: string | null }): Promise<{ id: string }> {
    // The idempotency key makes concurrent "first checkout" requests share one customer
    const customer = await call(() =>
      this.stripe.customers.create(
        { name: input.name, ...(input.email ? { email: input.email } : {}), preferred_locales: ['pt-BR'], metadata: { tenant_id: input.tenantId } },
        { idempotencyKey: `customer:${input.tenantId}` },
      ),
    );
    return { id: customer.id };
  }

  async createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    tenantId: string;
    successUrl: string;
    cancelUrl: string;
    trialDays: number | null;
  }): Promise<{ url: string }> {
    const session = await call(() =>
      this.stripe.checkout.sessions.create({
        mode: 'subscription',
        locale: 'pt-BR',
        customer: input.customerId,
        client_reference_id: input.tenantId,
        line_items: [{ price: input.priceId, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        allow_promotion_codes: true,
        subscription_data: {
          metadata: { tenant_id: input.tenantId },
          ...(input.trialDays ? { trial_period_days: input.trialDays } : {}),
        },
      }),
    );
    if (!session.url) throw new GatewayError('Stripe did not return a checkout URL');
    return { url: session.url };
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const session = await call(() => this.stripe.billingPortal.sessions.create({ customer: input.customerId, return_url: input.returnUrl, locale: 'pt-BR' }));
    return { url: session.url };
  }

  async getSubscription(id: string): Promise<StripeSubscriptionView> {
    const subscription = await call(() => this.stripe.subscriptions.retrieve(id));
    // Newer API versions keep the period on the items, older ones on the subscription itself
    const item = subscription.items?.data?.[0];
    const legacy = subscription as unknown as { current_period_start?: number; current_period_end?: number };
    const status = (SUBSCRIPTION_STATUSES as readonly string[]).includes(subscription.status) ? (subscription.status as SubscriptionStatus) : 'incomplete';

    return {
      id: subscription.id,
      customerId: idOf(subscription.customer) ?? '',
      status,
      priceId: idOf(item?.price),
      currency: subscription.currency ?? null,
      startedAt: toDate(subscription.start_date) ?? new Date(),
      currentPeriodStart: toDate(item?.current_period_start ?? legacy.current_period_start),
      currentPeriodEnd: toDate(item?.current_period_end ?? legacy.current_period_end),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      endedAt: toDate(subscription.ended_at),
    };
  }

  async cancelSubscription(id: string): Promise<void> {
    await call(() => this.stripe.subscriptions.cancel(id, { invoice_now: false, prorate: false }, { idempotencyKey: `cancel:${id}` }));
  }

  async endTrial(id: string): Promise<void> {
    // No idempotency key: a later trial-less change must not replay this answer, and a repeat finds the trial already over
    await call(() => this.stripe.subscriptions.update(id, { trial_end: 'now', proration_behavior: 'none' }));
  }

  async addInvoiceItem(input: {
    tenantId: string;
    customerId: string;
    invoiceId: string;
    amountCents: number;
    currency: string;
    description: string;
    idempotencyKey: string;
  }): Promise<{ id: string }> {
    const item = await call(() =>
      this.stripe.invoiceItems.create(
        {
          customer: input.customerId,
          invoice: input.invoiceId,
          amount: input.amountCents,
          currency: input.currency,
          description: input.description,
          metadata: { tenant_id: input.tenantId, kind: 'revenue_fee' },
        },
        { idempotencyKey: input.idempotencyKey },
      ),
    );
    return { id: item.id };
  }

  async createSettlementInvoice(input: {
    tenantId: string;
    customerId: string;
    amountCents: number;
    currency: string;
    description: string;
    ledgerKey: string;
  }): Promise<{ invoiceId: string }> {
    const metadata = { tenant_id: input.tenantId, kind: 'revenue_fee', ledger_key: input.ledgerKey };
    await call(() =>
      this.stripe.invoiceItems.create(
        { customer: input.customerId, amount: input.amountCents, currency: input.currency, description: input.description, metadata },
        { idempotencyKey: `${input.ledgerKey}:item` },
      ),
    );
    const invoice = await call(() =>
      this.stripe.invoices.create(
        {
          customer: input.customerId,
          currency: input.currency,
          collection_method: 'charge_automatically',
          auto_advance: true,
          pending_invoice_items_behavior: 'include',
          metadata,
        },
        { idempotencyKey: `${input.ledgerKey}:invoice` },
      ),
    );
    return { invoiceId: invoice.id };
  }

  async createProduct(input: { name: string; planKey: string; idempotencyKey: string }): Promise<{ id: string }> {
    const product = await call(() =>
      this.stripe.products.create({ name: input.name, metadata: { plan_key: input.planKey, kind: 'platform_plan' } }, { idempotencyKey: input.idempotencyKey }),
    );
    return { id: product.id };
  }

  async createPrice(input: { productId: string; amountCents: number; planKey: string; idempotencyKey: string }): Promise<{ id: string }> {
    const price = await call(() =>
      this.stripe.prices.create(
        {
          product: input.productId,
          unit_amount: input.amountCents,
          currency: 'brl',
          recurring: { interval: 'month', interval_count: 1 },
          metadata: { plan_key: input.planKey },
        },
        { idempotencyKey: input.idempotencyKey },
      ),
    );
    return { id: price.id };
  }

  async getPrice(id: string): Promise<StripePriceView | null> {
    try {
      const price = await this.stripe.prices.retrieve(id);
      return {
        id: price.id,
        productId: idOf(price.product),
        active: price.active,
        currency: price.currency,
        amountCents: price.unit_amount ?? null,
        interval: price.recurring?.interval ?? null,
        intervalCount: price.recurring?.interval_count ?? null,
      };
    } catch (error) {
      if (error instanceof Stripe.errors.StripeInvalidRequestError && (error.code === 'resource_missing' || error.statusCode === 404)) return null;
      if (error instanceof Stripe.errors.StripeError) throw new GatewayError(`Stripe rejected the request: ${error.message.slice(0, 200)}`);
      throw new GatewayError('Could not reach Stripe');
    }
  }

  async deactivatePrice(id: string): Promise<void> {
    await call(() => this.stripe.prices.update(id, { active: false }));
  }

  async allowPriceInPortal(input: { productId: string; priceId: string }): Promise<'done' | 'manual'> {
    try {
      const configurations = await this.stripe.billingPortal.configurations.list({ is_default: true, limit: 1 });
      const configuration = configurations.data[0];
      const update = configuration?.features.subscription_update;
      if (!configuration || !update?.enabled) return 'manual';
      const products = (update.products ?? []).map((entry) => ({ product: entry.product, prices: [...entry.prices] }));
      const entry = products.find((candidate) => candidate.product === input.productId);
      if (entry) {
        if (!entry.prices.includes(input.priceId)) entry.prices.push(input.priceId);
      } else {
        products.push({ product: input.productId, prices: [input.priceId] });
      }
      await this.stripe.billingPortal.configurations.update(configuration.id, { features: { subscription_update: { enabled: true, products } } });
      return 'done';
    } catch {
      return 'manual';
    }
  }
}

export class StripeWebhookVerifier implements BillingWebhookVerifier {
  private readonly stripe: Stripe;

  constructor(
    options: StripeOptions,
    private readonly signingSecret: string,
  ) {
    this.stripe = createClient(options);
  }

  verify(rawBody: Buffer, signature: string | undefined): BillingEvent {
    if (!signature) throw new UnauthenticatedError('Missing Stripe signature');
    try {
      const event = this.stripe.webhooks.constructEvent(rawBody, signature, this.signingSecret);
      return { id: event.id, type: event.type, object: event.data.object as unknown as Record<string, unknown> };
    } catch {
      throw new UnauthenticatedError('Invalid Stripe signature');
    }
  }
}
