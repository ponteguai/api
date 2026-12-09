import { BusinessRuleError, GatewayError } from '../../../shared/domain/errors';
import type { ConnectionState, CreateInstanceRequest, MessagingGateway } from '../application/ports';

/** Used when the deployment has no Evolution API configured: channels cannot be created or used. */
export class UnavailableMessagingGateway implements MessagingGateway {
  private fail(): Promise<never> {
    return Promise.reject(new BusinessRuleError('WhatsApp is not enabled on this deployment'));
  }

  createInstance(): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
    return this.fail();
  }

  connect(): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
    return this.fail();
  }

  getState(): Promise<ConnectionState> {
    return this.fail();
  }

  sendText(): Promise<{ providerMessageId: string | null }> {
    return this.fail();
  }

  async deleteInstance(): Promise<void> {
    // nothing to delete
  }
}

export interface EvolutionOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** Evolution API v2 (Baileys or WhatsApp Cloud integrations). One instance per channel, named by the platform. */
export class EvolutionGateway implements MessagingGateway {
  constructor(private readonly options: EvolutionOptions) {}

  async createInstance(request: CreateInstanceRequest): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
    const body = {
      instanceName: request.instanceName,
      qrcode: request.integration === 'baileys',
      integration: request.integration === 'cloud' ? 'WHATSAPP-BUSINESS' : 'WHATSAPP-BAILEYS',
      ...(request.cloud
        ? { token: request.cloud.accessToken, number: request.cloud.phoneNumberId, businessId: request.cloud.businessId }
        : {}),
      groupsIgnore: true,
      webhook: {
        enabled: true,
        url: request.webhookUrl,
        byEvents: false,
        base64: false,
        headers: { authorization: `Bearer ${request.webhookSecret}`, 'content-type': 'application/json' },
        events: ['MESSAGES_UPSERT', 'CONNECTION_UPDATE'],
      },
    };
    const data = await this.call('POST', '/instance/create', body);
    return this.qr(record(data.qrcode));
  }

  async connect(instanceName: string): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
    return this.qr(await this.call('GET', `/instance/connect/${encodeURIComponent(instanceName)}`));
  }

  async getState(instanceName: string): Promise<ConnectionState> {
    const data = await this.call('GET', `/instance/connectionState/${encodeURIComponent(instanceName)}`);
    const state = str(record(data.instance).state) ?? str(data.state);
    return state === 'open' || state === 'connecting' ? state : 'close';
  }

  async sendText(instanceName: string, phone: string, text: string): Promise<{ providerMessageId: string | null }> {
    const data = await this.call('POST', `/message/sendText/${encodeURIComponent(instanceName)}`, { number: phone, text });
    return { providerMessageId: str(record(data.key).id) };
  }

  async deleteInstance(instanceName: string): Promise<void> {
    await this.call('DELETE', `/instance/delete/${encodeURIComponent(instanceName)}`, undefined, { allowNotFound: true });
  }

  private qr(data: Record<string, unknown>): { qrBase64: string | null; pairingCode: string | null } {
    return { qrBase64: str(data.base64), pairingCode: str(data.pairingCode) };
  }

  private async call(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    options: { allowNotFound?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const doFetch = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { apikey: this.options.apiKey, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
    } catch {
      throw new GatewayError('Could not reach the WhatsApp gateway');
    }

    if (options.allowNotFound && response.status === 404) return {};
    let json: unknown = {};
    try {
      json = await response.json();
    } catch {
      /* empty or non-JSON body */
    }
    if (!response.ok) {
      const detail = str(record(json).message) ?? str(record(record(json).response).message) ?? `status ${response.status}`;
      throw new GatewayError(`The WhatsApp gateway rejected the request: ${detail.slice(0, 200)}`);
    }
    return record(json);
  }
}
