import { GatewayError } from '../../../shared/domain/errors';
import { toPostalCodeAddress, type PostalCodeAddress } from '../domain/postal-code';
import type { PostalCodeProvider } from '../application/ports';

export interface HttpProviderOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3_000;
const asRecord = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});

async function getJson(name: string, url: string, options: HttpProviderOptions): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timed out' : 'unreachable';
    throw new GatewayError(`${name} ${reason}`);
  }
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, body };
}

/** BrasilAPI (several CEP databases behind one endpoint): 404 means the CEP does not exist. */
export class BrasilApiPostalCodes implements PostalCodeProvider {
  readonly name = 'brasilapi';

  constructor(private readonly options: HttpProviderOptions = {}) {}

  async lookup(digits: string): Promise<PostalCodeAddress | null> {
    const { status, body } = await getJson(this.name, `https://brasilapi.com.br/api/cep/v1/${digits}`, this.options);
    if (status === 404) return null;
    if (status !== 200) throw new GatewayError(`${this.name} answered ${status}`);
    const data = asRecord(body);
    const address = toPostalCodeAddress(digits, { street: data.street, neighborhood: data.neighborhood, city: data.city, state: data.state });
    if (!address) throw new GatewayError(`${this.name} answered an unexpected body`);
    return address;
  }
}

/** ViaCEP (Correios data): an unknown CEP is a 200 with `{ "erro": true }`. */
export class ViaCepPostalCodes implements PostalCodeProvider {
  readonly name = 'viacep';

  constructor(private readonly options: HttpProviderOptions = {}) {}

  async lookup(digits: string): Promise<PostalCodeAddress | null> {
    const { status, body } = await getJson(this.name, `https://viacep.com.br/ws/${digits}/json/`, this.options);
    if (status !== 200) throw new GatewayError(`${this.name} answered ${status}`);
    const data = asRecord(body);
    if (data.erro === true || data.erro === 'true') return null;
    const address = toPostalCodeAddress(digits, { street: data.logradouro, neighborhood: data.bairro, city: data.localidade, state: data.uf });
    if (!address) throw new GatewayError(`${this.name} answered an unexpected body`);
    return address;
  }
}
