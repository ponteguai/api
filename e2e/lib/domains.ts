import { ApiClient } from './api.js';
import { uniqueSuffix, type ProvisionedStore } from './platform.js';
import type { StackState } from './state.js';

export interface DnsInstruction {
  type: 'CNAME' | 'A' | 'TXT';
  host: string;
  value: string;
  purpose: string;
}

export interface StoreDomain {
  id: string;
  tenantId: string;
  storeId: string;
  hostname: string;
  status: 'pending' | 'active' | 'failed';
  statusReason: string | null;
  provider: 'vercel' | 'development';
  providerId: string | null;
  dnsInstructions: DnsInstruction[];
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VercelRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization?: string;
  body: unknown;
}

export interface ScriptedAnswer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** The owner of a provisioned store, talking to the API instance that has a platform domain and the Vercel adapter enabled. */
export const platformApiFor = (state: StackState, shop: ProvisionedStore): ApiClient => new ApiClient(state.urls.apiPlatform, shop.user.token, shop.tenantId);

/** A public-looking hostname (the API refuses `.test`, `.localhost`, ...), unique per call: hostnames are unique platform-wide. */
export const customHostname = (label = 'loja'): string => `${label}-${uniqueSuffix()}.e2e-lojas.com.br`;

/** A root domain (the fake Vercel knows `.com.br` as a two-label suffix), unique per call. */
export const apexHostname = (label = 'raiz'): string => `${label}-${uniqueSuffix()}.com.br`;

async function fakeVercel<T = unknown>(state: StackState, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${state.urls.vercel}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`fake Vercel ${method} ${path} -> ${response.status}`);
  return (await response.json()) as T;
}

/** "The tenant's DNS points at Vercel" (or stops doing so): what the next verify sees as `misconfigured`. */
export const setDnsConfigured = (state: StackState, hostname: string, configured = true) => fakeVercel(state, 'POST', '/__dns', { hostname, configured });

/** The hostname is in use on another Vercel account: adding it makes Vercel ask for a TXT ownership record. */
export const holdElsewhere = (state: StackState, hostname: string) => fakeVercel(state, 'POST', '/__foreign', { hostname });

/** The tenant published the TXT record Vercel asked for. */
export const publishTxt = (state: StackState, hostname: string) => fakeVercel(state, 'POST', '/__txt', { hostname });

/** The next requests of `method` about `hostname` get these answers (in order) instead of the normal ones. */
export const scriptVercel = (state: StackState, method: string, hostname: string, responses: ScriptedAnswer[], pathIncludes?: string) =>
  fakeVercel(state, 'POST', '/__script', { method, hostname, pathIncludes, responses });

/** What the API sent to Vercel about `hostname`. */
export const vercelRequests = (state: StackState, hostname: string, method?: string): Promise<VercelRequest[]> =>
  fakeVercel(state, 'GET', `/__requests?${new URLSearchParams({ hostname, ...(method ? { method } : {}) })}`);

/** The hostnames the fake Vercel currently holds on the project. */
export const vercelDomains = async (state: StackState): Promise<string[]> => (await fakeVercel<{ name: string }[]>(state, 'GET', '/__domains')).map((entry) => entry.name);

/** The API's own flow: add the domain, let the (fake) Vercel see the tenant's DNS, verify. No SQL. */
export async function addVerifiedDomain(state: StackState, shop: ProvisionedStore, hostname = customHostname()): Promise<StoreDomain> {
  const api = platformApiFor(state, shop);
  const added = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains`, { hostname });
  await setDnsConfigured(state, hostname);
  const verified = await api.post<StoreDomain>(`/stores/${shop.store.id}/domains/${added.id}/verify`);
  if (verified.status !== 'active') throw new Error(`domain ${hostname} is ${verified.status} after verification: ${verified.statusReason ?? ''}`);
  return verified;
}
