import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ADMIN_CLERK_USER_ID, DATABASE_ADMIN_URL, DATABASE_APP_URL, DB_MODE, LOG_DIR, MEDIA_ORIGIN, PLATFORM, PORTS, REPOS, ROOT, SMTP, STACK_DIR, STATE_FILE, urls, VERCEL } from '../lib/config.js';
import { writeState, type StackState } from '../lib/state.js';
import { createUser } from '../lib/platform.js';
import { createRoles, migrate, startDatabase } from './postgres.js';
import { freePorts, isPortOpen, startDetached, waitForHttp } from './process.js';
import { seedBig, seedDemo } from './seed.js';
import { stackDown } from './teardown.js';

const tsxArgs = (script: string, ...args: string[]) => ['--import', 'tsx', join(ROOT, 'stack', script), ...args];

/** Variables the API understands that must not leak in from the developer's shell. */
const API_BLANKS = [
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'BILLING_PLANS', 'EVOLUTION_API_URL', 'EVOLUTION_API_KEY',
  'VERCEL_API_TOKEN', 'VERCEL_PROJECT_ID', 'VERCEL_TEAM_ID', 'FRONTEND_TRUST_TOKEN', 'FRONTEND_RATE_LIMIT_PER_MINUTE',
  'PLATFORM_DOMAIN', 'EMAIL_FROM',
  'BREVO_SMTP_USER', 'BREVO_SMTP_PASS', 'MAILJET_API_KEY', 'MAILJET_SECRET_KEY', 'RESEND_API_KEY', 'SENDPULSE_SMTP_USER',
  'SENDPULSE_SMTP_PASS', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'REDIS_URL', 'DESIGN_LLM_MODEL',
];

const WITH_CLERK = process.env.E2E_WITH_CLERK === '1';

async function main(): Promise<void> {
  const ports = [PORTS.api, PORTS.apiPlatform, PORTS.llm, PORTS.pagarme, PORTS.vercel, PORTS.edge, PORTS.smtp, PORTS.smtpInbox, PORTS.clerk, ...(DB_MODE === 'embedded' ? [PORTS.database] : [])];
  if (WITH_CLERK) ports.push(PORTS.apiClerk);
  await freePorts(ports);
  if (!existsSync(join(REPOS.api, 'node_modules'))) throw new Error(`Dependencies of ${REPOS.api} are not installed (run "pnpm install" there).`);
  rmSync(STACK_DIR, { recursive: true, force: true });
  mkdirSync(LOG_DIR, { recursive: true });
  const pids: Record<string, number> = {};
  const track = (name: string, pid: number | null) => {
    if (pid) pids[name] = pid;
    writeState({ pids } as StackState); // lets stack:down clean up even if a later step fails
  };

  try {
    console.log('> database');
    track('postgres', await startDatabase());
    await createRoles();
    migrate();

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const auth: StackState['auth'] = {
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      webhookSecret: `whsec_${randomBytes(24).toString('base64')}`,
      authorizedParty: urls.dashboard,
    };
    // `sk_test_*` puts a store in test mode (its orders are test orders), so most specs run on a live-shaped key
    const pagarme = { secretKey: 'sk_live_e2e_not_a_real_key', testSecretKey: 'sk_test_e2e_not_a_real_key' };
    const platform: StackState['platform'] = { domain: PLATFORM.domain };
    // The same secret on both API instances and the dev storefront, so the storefront's server-side calls take the trusted-frontend path
    const frontendTrustToken = randomBytes(30).toString('hex');

    console.log('> fakes (LLM, Pagar.me, Vercel, SMTP sink, Clerk Backend API)');
    track('llm', startDetached('llm', process.execPath, tsxArgs('fake-llm.ts', String(PORTS.llm)), { cwd: ROOT }));
    track('pagarme', startDetached('pagarme', process.execPath, tsxArgs('fake-pagarme.ts', String(PORTS.pagarme)), { cwd: ROOT }));
    track('vercel', startDetached('vercel', process.execPath, tsxArgs('fake-vercel.ts', String(PORTS.vercel), VERCEL.token, VERCEL.projectId), { cwd: ROOT }));
    track('smtp', startDetached('smtp', process.execPath, tsxArgs('fake-smtp.ts', String(PORTS.smtp), String(PORTS.smtpInbox), SMTP.user, SMTP.pass), { cwd: ROOT }));
    track('clerk', startDetached('clerk', process.execPath, tsxArgs('fake-clerk.ts', String(PORTS.clerk), ADMIN_CLERK_USER_ID), { cwd: ROOT }));
    await waitForHttp(`${urls.llm}/health`, 60_000);
    await waitForHttp(`${urls.pagarme}/health`, 60_000);
    await waitForHttp(`${urls.vercel}/health`, 60_000);
    await waitForHttp(`${urls.smtpInbox}/health`, 60_000);
    await waitForHttp(`${urls.clerk}/v1/users?limit=1`, 60_000, (status) => status === 200);

    console.log('> API');
    const apiEnv: Record<string, string> = {
      ...Object.fromEntries(API_BLANKS.map((name) => [name, ''])),
      NODE_ENV: 'development',
      PORT: String(PORTS.api),
      DATABASE_URL: DATABASE_APP_URL,
      DATABASE_POOL_MAX: '10',
      MASTER_KEY: randomBytes(32).toString('base64'),
      MASTER_KEY_ID: 'e2e-1',
      CLERK_SECRET_KEY: 'sk_test_e2e_unused',
      CLERK_JWT_KEY: auth.publicKeyPem.replace(/\r?\n/g, '\\n'),
      CLERK_AUTHORIZED_PARTIES: auth.authorizedParty,
      CLERK_WEBHOOK_SECRET: auth.webhookSecret,
      // Published image URLs are `<PUBLIC_API_URL>/v1/dev-uploads/<key>`: the storefront only renders https images, so the API
      // is told to be at this (unreachable) https origin and the specs map it back to the real one (`mediaToApi`)
      PUBLIC_API_URL: MEDIA_ORIGIN,
      APP_URL: urls.dashboard,
      // One proxy hop (stack/edge-proxy.ts) sets the client address, as Caddy would in production
      TRUST_PROXY_HOPS: '1',
      LLM_API_KEY: 'e2e-fake-key',
      LLM_API_URL: `${urls.llm}/v1`,
      LLM_MODEL: 'fake-design',
      DESIGN_AI_PER_HOUR: '1000',
      E2E_PAGARME_FAKE_URL: urls.pagarme,
      FRONTEND_TRUST_TOKEN: frontendTrustToken,
      // Platform admin = `publicMetadata.role === "admin"` of the Clerk user, read from the Backend API: the fake serves it
      // (calls to api.clerk.com are redirected by stack/preload/redirect-fetch.mjs)
      E2E_CLERK_FAKE_URL: urls.clerk,
      // E-mail goes to the fake SMTP server (every provider but `smtp` is unconfigured)
      EMAIL_PROVIDERS: 'smtp',
      EMAIL_FROM: SMTP.from,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(PORTS.smtp),
      SMTP_SECURE: 'false',
      SMTP_USER: SMTP.user,
      SMTP_PASS: SMTP.pass,
      // Image uploads: files go to a folder of this repo (published under MEDIA_ORIGIN, see PUBLIC_API_URL above)
      STORAGE_PROVIDER: 'local',
      STORAGE_LOCAL_DIR: join(STACK_DIR, 'uploads'),
      UPLOADS_PER_STORE_PER_MINUTE: '1000',
    };
    const preload = pathToFileURL(join(ROOT, 'stack', 'preload', 'redirect-fetch.mjs')).href;
    track('api', startDetached('api', process.execPath, ['--import', 'tsx', '--import', preload, 'src/main.ts'], { cwd: REPOS.api, env: apiEnv }));
    // Same database, but with a platform domain and the real Vercel adapter against the fake: see PLATFORM in lib/config.ts.
    // The main API has no VERCEL_* settings and therefore runs the `development` domain provider.
    const platformApiEnv = {
      ...apiEnv,
      PORT: String(PORTS.apiPlatform),
      PLATFORM_DOMAIN: platform.domain,
      VERCEL_API_TOKEN: VERCEL.token,
      VERCEL_PROJECT_ID: VERCEL.projectId,
      E2E_VERCEL_FAKE_URL: urls.vercel,
    };
    track('api-platform', startDetached('api-platform', process.execPath, ['--import', 'tsx', '--import', preload, 'src/main.ts'], { cwd: REPOS.api, env: platformApiEnv }));
    await waitForHttp(`${urls.api}/v1/public/openapi.json`, 180_000, (status) => status === 200);
    await waitForHttp(`${urls.apiPlatform}/v1/public/openapi.json`, 180_000, (status) => status === 200);

    track('edge', startDetached('edge', process.execPath, tsxArgs('edge-proxy.ts', String(PORTS.edge), urls.api), { cwd: ROOT }));
    await waitForHttp(`${urls.apiForStorefront}/v1/public/openapi.json`, 60_000, (status) => status === 200);

    console.log('> seeding demo store through the API');
    const base: Omit<StackState, 'demo' | 'big'> = {
      startedAt: new Date().toISOString(),
      pids,
      urls,
      auth,
      pagarme,
      platform,
      frontendTrustToken,
      database: { mode: DB_MODE, adminUrl: DATABASE_ADMIN_URL, appUrl: DATABASE_APP_URL },
    };
    const [demo, big] = await Promise.all([seedDemo(base), seedBig(base), createUser(base, 'platform-admin', { clerkUserId: ADMIN_CLERK_USER_ID })]);

    if (WITH_CLERK) await startClerkApi(track, apiEnv, preload);

    const state: StackState = { ...base, pids, demo, big };
    writeState(state);
    console.log(`Stack is up. State written to ${STATE_FILE}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    await stackDown();
    process.exit(1);
  }
}

/**
 * The dashboard signs in with real Clerk sessions, which the locally keyed API cannot verify. A second API instance
 * (same database, same fakes) is started with the Clerk development instance's keys and only the dashboard talks to it.
 */
async function startClerkApi(track: (name: string, pid: number | null) => void, apiEnv: Record<string, string>, preload: string): Promise<void> {
  const secret = process.env.CLERK_SECRET_KEY;
  const jwtKey = process.env.CLERK_JWT_KEY;
  if (!secret || !jwtKey) {
    throw new Error('E2E_WITH_CLERK=1 needs CLERK_SECRET_KEY and CLERK_JWT_KEY (Clerk dashboard > API keys > JWT public key) of a development instance.');
  }
  if (await isPortOpen(PORTS.apiClerk)) throw new Error(`Port ${PORTS.apiClerk} is already in use.`);

  console.log('> API for the dashboard (real Clerk keys)');
  // The dashboard's test user is a platform admin when its Clerk publicMetadata has role "admin" (set it in the Clerk dashboard):
  // this instance talks to the real Clerk, not to the fake one the other instances use.
  const { E2E_CLERK_FAKE_URL: _fakeClerk, ...realClerkEnv } = apiEnv;
  const clerkApiEnv = {
    ...realClerkEnv,
    PORT: String(PORTS.apiClerk),
    CLERK_SECRET_KEY: secret,
    CLERK_JWT_KEY: jwtKey.replace(/\r?\n/g, '\\n'),
    CLERK_WEBHOOK_SECRET: '',
  };
  track('api-clerk', startDetached('api-clerk', process.execPath, ['--import', 'tsx', '--import', preload, 'src/main.ts'], { cwd: REPOS.api, env: clerkApiEnv }));
  await waitForHttp(`${urls.apiClerk}/v1/public/openapi.json`, 180_000, (status) => status === 200);
}

await main();
