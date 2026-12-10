import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** The `e2e` folder of ponteguai-api (this file lives in `e2e/lib`). */
export const ROOT = resolve(import.meta.dirname, '..');

/** The API repository itself: the stack runs it from its own `node_modules`. The frontends start their own app (see their `e2e/`). */
export const REPOS = {
  api: resolve(ROOT, '..'),
};

export const STACK_DIR = join(ROOT, '.stack');
export const STATE_FILE = join(STACK_DIR, 'state.json');
export const LOG_DIR = join(STACK_DIR, 'logs');

const port = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);

/** Everything listens on `localhost` ports in the 3300-3399 range (Postgres excepted). */
export const PORTS = {
  database: port('E2E_DB_PORT', 54330),
  api: port('E2E_API_PORT', 3301),
  /** Not started by the stack: the storefront's and the dashboard's own e2e projects run them on these ports. */
  storefront: port('E2E_STOREFRONT_PORT', 3302),
  dashboard: port('E2E_DASHBOARD_PORT', 3303),
  /** Second API instance with real Clerk keys, started only with E2E_WITH_CLERK=1 (the dashboard's e2e talks to it). */
  apiClerk: port('E2E_API_CLERK_PORT', 3307),
  llm: port('E2E_LLM_PORT', 3304),
  pagarme: port('E2E_PAGARME_PORT', 3305),
  edge: port('E2E_EDGE_PORT', 3306),
  smtp: port('E2E_SMTP_PORT', 3308),
  smtpInbox: port('E2E_SMTP_INBOX_PORT', 3309),
  vercel: port('E2E_VERCEL_PORT', 3310),
  /** Second API instance with a platform domain and custom domains through the fake Vercel (see PLATFORM below). */
  apiPlatform: port('E2E_API_PLATFORM_PORT', 3311),
  /** Fake Clerk Backend API: answers the API's platform-admin lookup. */
  clerk: port('E2E_CLERK_PORT', 3312),
};

/**
 * The main API and the storefront run without `PLATFORM_DOMAIN` (development: stores are `http://localhost:<port>/<slug>`).
 * Rules that exist only with a platform domain (nothing under it is a store, it cannot be a custom domain) are tested
 * against a second API instance, same database, started with this domain and with the real Vercel
 * adapter pointed at `stack/fake-vercel.ts`. The main API has no Vercel settings, so it uses the `development` provider.
 * The names are public-looking on purpose: the API rejects `.test` / `.localhost` hostnames before it ever looks at the
 * platform domain.
 */
export const PLATFORM = {
  domain: 'plataforma.e2e-ponteguai.com',
};

/** What the platform API instance sends to the fake Vercel (`VERCEL_API_TOKEN` / `VERCEL_PROJECT_ID`), and what the fake accepts. */
export const VERCEL = {
  token: 'vercel_e2e_not_a_real_token',
  projectId: 'prj_e2e_storefront',
};

/**
 * `embedded`: a throwaway Postgres started by `embedded-postgres` (no Docker). `external`: an already running server
 * (CI service container) reached through `E2E_DATABASE_ADMIN_URL`.
 */
export const DB_MODE: 'embedded' | 'external' = process.env.E2E_DATABASE_ADMIN_URL ? 'external' : 'embedded';

/** Folder where `embedded-postgres` and `pg` were installed (`npm install embedded-postgres pg`). */
export const PG_EMBEDDED_DIR = resolve(process.env.PG_EMBEDDED_DIR ?? join(tmpdir(), 'pg-e2e'));

export const DATABASE_ADMIN_URL =
  process.env.E2E_DATABASE_ADMIN_URL ?? `postgres://platform_owner:platform_owner@localhost:${PORTS.database}/platform`;

export const DATABASE_APP_URL =
  process.env.E2E_DATABASE_APP_URL ?? DATABASE_ADMIN_URL.replace(/\/\/[^@]+@/, '//platform_app:platform_app@');

/** The Clerk user whose fake `publicMetadata.role` is `admin`: the SaaS owner's back-office user. */
export const ADMIN_CLERK_USER_ID = 'user_e2e_platform_admin';

export const urls = {
  /** The API itself: fixtures talk to it directly. */
  api: `http://localhost:${PORTS.api}`,
  apiClerk: `http://localhost:${PORTS.apiClerk}`,
  apiPlatform: `http://localhost:${PORTS.apiPlatform}`,
  /** Fake Vercel (project domains API): calls to api.vercel.com of the platform API instance are redirected to it. */
  vercel: `http://localhost:${PORTS.vercel}`,
  /** Fake Clerk Backend API: calls to api.clerk.com of the locally keyed API instances are redirected to it. */
  clerk: `http://127.0.0.1:${PORTS.clerk}`,
  /** What storefront pages (server and browser) use: the API behind the e2e edge that assigns client IPs. */
  apiForStorefront: `http://localhost:${PORTS.edge}`,
  storefront: `http://localhost:${PORTS.storefront}`,
  dashboard: `http://localhost:${PORTS.dashboard}`,
  llm: `http://localhost:${PORTS.llm}`,
  pagarme: `http://localhost:${PORTS.pagarme}`,
  /** HTTP view of the fake SMTP server: every e-mail the API sent. */
  smtpInbox: `http://localhost:${PORTS.smtpInbox}`,
};

/** Credentials the API uses against the fake SMTP server (the server checks them). */
export const SMTP = { user: 'smtp-user', pass: 'smtp-pass', from: 'loja@e2e.test' };

/**
 * The API runs with `PUBLIC_API_URL` set to this (unreachable) https origin, because the storefront only renders https
 * images and the API's local storage publishes files at `<PUBLIC_API_URL>/v1/dev-uploads/<key>`. Browsers and specs map it
 * back to the API: `mediaToApi`.
 */
export const MEDIA_ORIGIN = 'https://media.e2e.test';

/** Where uploaded images are published (what `publicUrl` of an upload starts with). */
export const MEDIA_BASE = `${MEDIA_ORIGIN}/v1/dev-uploads`;

export const mediaToApi = (url: string): string => url.replace(MEDIA_ORIGIN, urls.api);
