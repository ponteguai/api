import { GatewayError, GatewayRejectedError } from '../../../shared/domain/errors';
import type { PaymentGateway, PaymentLinkRequest, RefundChargeRequest, RefundChargeResult } from '../application/ports';
import type { ProviderCharge, ProviderOrder } from '../domain/payment';
import { deriveCredentialMode } from '../domain/gateway-credentials';

const PRODUCTION_URL = 'https://api.pagar.me/core/v5';
const SANDBOX_URL = 'https://sdx-api.pagar.me/core/v5';

export interface PagarmeGatewayOptions {
  /** Forces a base URL (tests); by default it follows the key: sk_test_* -> sandbox, otherwise production. */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const truncate = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);
/** Provider messages reach API clients: keep them short and never let something that looks like a key through. */
const safeMessage = (text: string) => truncate(text.replace(/\b(?:sk|pk|ak)_(?:test_)?[A-Za-z0-9]{6,}/g, '[key]'), 160);

export class PagarmeGateway implements PaymentGateway {
  constructor(private readonly options: PagarmeGatewayOptions = {}) {}

  async createPaymentLink(secretKey: string, request: PaymentLinkRequest): Promise<{ providerLinkId: string; url: string }> {
    const methods = request.acceptedMethods;
    const paymentSettings: Record<string, unknown> = { accepted_payment_methods: methods };
    if (methods.includes('credit_card')) {
      paymentSettings.credit_card_settings = {
        operation_type: 'auth_and_capture',
        installments_setup: { max_installments: request.maxInstallments, amount: request.totalCents },
      };
    }
    if (methods.includes('boleto')) paymentSettings.boleto_settings = { due_in: 3 };
    if (methods.includes('pix')) paymentSettings.pix_settings = { expires_in: 86_400 };

    const body = {
      type: 'order',
      name: truncate(`Pedido ${request.orderCode.slice(0, 8)}`, 64),
      order_code: request.orderCode,
      // One successful payment per link: the same link cannot be paid twice
      max_paid_sessions: 1,
      expires_in: request.expiresInMinutes,
      payment_settings: paymentSettings,
      cart_settings: {
        items: request.items.map((item) => ({
          name: truncate(item.name, 64),
          description: truncate(item.name, 255),
          amount: item.unitAmountCents,
          default_quantity: item.quantity,
        })),
      },
    };

    const data = await this.request(secretKey, 'POST', '/paymentlinks', body);
    const id = typeof data.id === 'string' ? data.id : null;
    const url = typeof data.url === 'string' ? data.url : null;
    if (!id || !url) throw new GatewayError('Pagar.me returned an unexpected response when creating the payment link');
    return { providerLinkId: id, url };
  }

  async getOrder(secretKey: string, providerOrderId: string): Promise<ProviderOrder> {
    const data = await this.request(secretKey, 'GET', `/orders/${encodeURIComponent(providerOrderId)}`);
    const charges = Array.isArray(data.charges) ? (data.charges as Record<string, unknown>[]) : [];
    return {
      id: typeof data.id === 'string' ? data.id : providerOrderId,
      code: typeof data.code === 'string' ? data.code : null,
      status: typeof data.status === 'string' ? data.status : 'unknown',
      amountCents: typeof data.amount === 'number' ? data.amount : null,
      charges: charges.flatMap((charge): ProviderCharge[] => {
        if (!charge || typeof charge !== 'object' || typeof charge.id !== 'string') return [];
        const amount = typeof charge.amount === 'number' ? charge.amount : 0;
        return [
          {
            id: charge.id,
            status: typeof charge.status === 'string' ? charge.status : 'unknown',
            paymentMethod: typeof charge.payment_method === 'string' ? charge.payment_method : null,
            amountCents: amount,
            paidAmountCents: typeof charge.paid_amount === 'number' ? charge.paid_amount : charge.status === 'paid' ? amount : 0,
            canceledAmountCents: typeof charge.canceled_amount === 'number' ? charge.canceled_amount : 0,
          },
        ];
      }),
    };
  }

  /** `DELETE /charges/{id}` with the amount cancels (refunds) part or all of a paid charge. */
  async refundCharge(secretKey: string, chargeId: string, request: RefundChargeRequest): Promise<RefundChargeResult> {
    const body: Record<string, unknown> = { amount: request.amountCents };
    if (request.reasonCode) body.reason = request.reasonCode;
    const data = await this.request(secretKey, 'DELETE', `/charges/${encodeURIComponent(chargeId)}`, body);
    const transaction = data.last_transaction && typeof data.last_transaction === 'object' ? (data.last_transaction as Record<string, unknown>) : {};
    return {
      chargeStatus: typeof data.status === 'string' ? data.status : null,
      canceledAmountCents: typeof data.canceled_amount === 'number' ? data.canceled_amount : null,
      lastTransactionStatus: typeof transaction.status === 'string' ? transaction.status : null,
    };
  }

  private baseUrl(secretKey: string): string {
    return this.options.baseUrl ?? (deriveCredentialMode(secretKey) === 'test' ? SANDBOX_URL : PRODUCTION_URL);
  }

  private async request(secretKey: string, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<Record<string, unknown>> {
    const doFetch = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${this.baseUrl(secretKey)}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'ponteguai-api/1.0',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new GatewayError('Could not reach Pagar.me');
    }

    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    const record = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};

    if (response.status === 401 || response.status === 403) {
      throw new GatewayRejectedError('Pagar.me rejected the stored credentials; update the secret key');
    }
    if (response.status >= 500) throw new GatewayError(`Pagar.me is unavailable (status ${response.status})`);
    if (!response.ok) {
      const message = typeof record.message === 'string' ? safeMessage(record.message) : `status ${response.status}`;
      throw new GatewayRejectedError(`Pagar.me rejected the request: ${message}`);
    }
    return record;
  }
}
