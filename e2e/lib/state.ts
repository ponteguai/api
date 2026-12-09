import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { STACK_DIR, STATE_FILE } from './config.js';

export interface StackState {
  startedAt: string;
  /** Process ids of everything `e2e:up` started, by name (killed by `e2e:down`). */
  pids: Record<string, number>;
  urls: {
    api: string;
    apiForStorefront: string;
    /** API instance started with PLATFORM_DOMAIN and the Vercel adapter (the main one has neither: development provider). */
    apiPlatform: string;
    /** Fake Vercel: steer it with `lib/domains.ts` helpers. */
    vercel: string;
    /** The frontends are started by their own e2e projects; these are the ports they listen on. */
    storefront: string;
    dashboard: string;
    llm: string;
    pagarme: string;
    smtpInbox: string;
  };
  auth: {
    privateKeyPem: string;
    publicKeyPem: string;
    webhookSecret: string;
    authorizedParty: string;
  };
  /** Fake Pagar.me keys: `secretKey` is live-shaped (`sk_live_...`, the default of the specs), `testSecretKey` is a sandbox key (`sk_test_...`: test mode). */
  pagarme: { secretKey: string; testSecretKey: string };
  /** What the platform API instance (`urls.apiPlatform`) was started with. */
  platform: { domain: string };
  /** `FRONTEND_TRUST_TOKEN` of both API instances and of the storefront the e2e project starts (random per `e2e:up`). */
  frontendTrustToken: string;
  database: { mode: 'embedded' | 'external'; adminUrl: string; appUrl: string };
  /** Read-only demo store seeded through the API (30 products); specs that change data create their own stores. */
  demo: {
    slug: string;
    tenantId: string;
    storeId: string;
    clerkUserId: string;
    /** Session token of the demo store's owner (12 h). */
    ownerToken: string;
    productIds: string[];
    productNames: string[];
  };
  /** Second read-only store with a large catalog (several pages). */
  big: { slug: string; total: number };
}

export function writeState(state: StackState): void {
  mkdirSync(STACK_DIR, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

export function stateExists(): boolean {
  return existsSync(STATE_FILE);
}

export function readState(): StackState {
  if (!existsSync(STATE_FILE)) {
    throw new Error(`The stack is not running (${STATE_FILE} is missing). Start it with "pnpm e2e:up" in ponteguai-api first.`);
  }
  return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as StackState;
}
