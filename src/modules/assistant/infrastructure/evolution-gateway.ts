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

  sendImage(): Promise<{ providerMessageId: string | null }> {
    return this.fail();
  }

  async deleteInstance(): Promise<void> {
    // nothing to delete
  }
}

export interface EvolutionOptions {
  baseUrl: string;
  /** Evolution's global key, or a gatekeeper project key when `instancePrefix` is set. */
  apiKey: string;
  /**
   * Set for a shared Evolution behind a gatekeeper: instances are created, connected and deleted through
   * `/gatekeeper` with the project key, and every other call uses the instance's own token.
   */
  instancePrefix?: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** Product images are JPEG, PNG, WebP or AVIF (the upload rules); anything unknown is sent as JPEG. */
function imageMimeType(fileName: string): string {
  const extension = fileName.toLowerCase().split('.').pop();
  if (extension === 'png') return 'image/png';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'avif') return 'image/avif';
  return 'image/jpeg';
}

type CallOptions = { allowNotFound?: boolean; headers?: Record<string, string> };

/** Evolution API v2 (Baileys or WhatsApp Cloud integrations). One instance per channel, named by the platform. */
export class EvolutionGateway implements MessagingGateway {
  constructor(private readonly options: EvolutionOptions) {}

  private get gatekeeper(): boolean {
    return Boolean(this.options.instancePrefix);
  }

  async createInstance(request: CreateInstanceRequest): Promise<{ qrBase64: string | null; pairingCode: string | null; instanceToken?: string }> {
    const webhook = {
      enabled: true,
      url: request.webhookUrl,
      byEvents: false,
      base64: false,
      headers: { authorization: `Bearer ${request.webhookSecret}`, 'content-type': 'application/json' },
      events: ['MESSAGES_UPSERT', 'CONNECTION_UPDATE'],
    };
    const integration = request.integration === 'cloud' ? 'WHATSAPP-BUSINESS' : 'WHATSAPP-BAILEYS';
    const cloud = request.cloud
      ? { token: request.cloud.accessToken, number: request.cloud.phoneNumberId, businessId: request.cloud.businessId }
      : {};

    if (!this.gatekeeper) {
      const data = await this.call('POST', '/instance/create', {
        instanceName: request.instanceName,
        qrcode: request.integration === 'baileys',
        integration,
        ...cloud,
        groupsIgnore: true,
        webhook,
      });
      return this.qr(record(data.qrcode));
    }

    // The gatekeeper only forwards the name and the integration: the webhook and settings are set afterwards with the instance's token
    if (!request.instanceName.startsWith(this.options.instancePrefix ?? '')) {
      throw new GatewayError(`Instance names must start with ${this.options.instancePrefix}`);
    }
    const data = await this.call('POST', '/gatekeeper/instances', { instanceName: request.instanceName, integration, ...cloud }, { headers: this.projectHeaders() });
    const instanceToken = typeof data.hash === 'string' ? str(data.hash) : str(record(data.hash).apikey);
    if (!instanceToken) throw new GatewayError('The WhatsApp gateway did not return the instance credential');
    try {
      const headers = { apikey: instanceToken };
      const name = encodeURIComponent(request.instanceName);
      await this.call('POST', `/webhook/set/${name}`, { webhook }, { headers });
      if (request.integration === 'baileys') {
        await this.call(
          'POST',
          `/settings/set/${name}`,
          { groupsIgnore: true, rejectCall: false, alwaysOnline: false, readMessages: false, readStatus: false, syncFullHistory: false },
          { headers },
        );
      }
    } catch (error) {
      await this.deleteInstance(request.instanceName).catch(() => undefined);
      throw error;
    }
    return { ...this.qr(record(data.qrcode)), instanceToken };
  }

  async connect(instanceName: string, token?: string | null): Promise<{ qrBase64: string | null; pairingCode: string | null }> {
    const name = encodeURIComponent(instanceName);
    if (this.gatekeeper) return this.qr(await this.call('GET', `/gatekeeper/instances/${name}/connect`, undefined, { headers: this.projectHeaders() }));
    return this.qr(await this.call('GET', `/instance/connect/${name}`, undefined, this.instanceAuth(token)));
  }

  async getState(instanceName: string, token?: string | null): Promise<ConnectionState> {
    const data = await this.call('GET', `/instance/connectionState/${encodeURIComponent(instanceName)}`, undefined, this.instanceAuth(token));
    const state = str(record(data.instance).state) ?? str(data.state);
    return state === 'open' || state === 'connecting' ? state : 'close';
  }

  async sendText(instanceName: string, phone: string, text: string, token?: string | null): Promise<{ providerMessageId: string | null }> {
    const data = await this.call('POST', `/message/sendText/${encodeURIComponent(instanceName)}`, { number: phone, text }, this.instanceAuth(token));
    return { providerMessageId: str(record(data.key).id) };
  }

  async sendImage(instanceName: string, phone: string, imageUrl: string, caption: string | null, token?: string | null): Promise<{ providerMessageId: string | null }> {
    const fileName = decodeURIComponent(new URL(imageUrl).pathname.split('/').pop() || 'foto.jpg');
    const data = await this.call(
      'POST',
      `/message/sendMedia/${encodeURIComponent(instanceName)}`,
      { number: phone, mediatype: 'image', mimetype: imageMimeType(fileName), media: imageUrl, fileName, ...(caption ? { caption } : {}) },
      this.instanceAuth(token),
    );
    return { providerMessageId: str(record(data.key).id) };
  }

  async deleteInstance(instanceName: string): Promise<void> {
    const name = encodeURIComponent(instanceName);
    if (!this.gatekeeper) {
      await this.call('DELETE', `/instance/delete/${name}`, undefined, { allowNotFound: true });
      return;
    }
    const remove = (): Promise<Record<string, unknown>> =>
      this.call('DELETE', `/gatekeeper/instances/${name}`, undefined, { allowNotFound: true, headers: this.projectHeaders() });
    try {
      await remove();
    } catch {
      // Evolution cannot delete an instance whose pairing never finished until its session is closed
      await this.call('DELETE', `/gatekeeper/instances/${name}/logout`, undefined, { allowNotFound: true, headers: this.projectHeaders() }).catch(() => undefined);
      await remove();
    }
  }

  private projectHeaders(): Record<string, string> {
    return { 'X-Project-Key': this.options.apiKey };
  }

  /** The instance's own token behind a gatekeeper; Evolution's global key otherwise. */
  private instanceAuth(token: string | null | undefined): CallOptions {
    if (!this.gatekeeper) return {};
    if (!token) throw new GatewayError('This channel has no WhatsApp credential: connect it again');
    return { headers: { apikey: token } };
  }

  private qr(data: Record<string, unknown>): { qrBase64: string | null; pairingCode: string | null } {
    return { qrBase64: str(data.base64), pairingCode: str(data.pairingCode) };
  }

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, options: CallOptions = {}): Promise<Record<string, unknown>> {
    const doFetch = this.options.fetch ?? fetch;
    let response: Response;
    try {
      response = await doFetch(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { ...(options.headers ?? { apikey: this.options.apiKey }), 'content-type': 'application/json' },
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
      const detail = str(record(json).message) ?? str(record(record(json).response).message) ?? str(record(json).error) ?? `status ${response.status}`;
      throw new GatewayError(`The WhatsApp gateway rejected the request: ${detail.slice(0, 200)}`);
    }
    return record(json);
  }
}
