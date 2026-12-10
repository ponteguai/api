import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { NO_LIMITS, type PlanLimits } from '../modules/billing/domain/plans';
import { createSecretVault } from '../shared/infrastructure/crypto/kek-factory';
import { EnvelopeSecretVault } from '../shared/infrastructure/crypto/envelope-secret-vault';
import { KeyManagementError } from '../shared/infrastructure/crypto/key-encryption-key';
import { type DbSession, type DoctorDeps, type StripeProbe } from './doctor-checks';
import { createRedactor, formatReport, runChecks, type CheckResult } from './doctor-report';
import { parseDoctorArguments, runDoctor } from './doctor';

const DB_PASSWORD = 'dbPassw0rdSecret';
const STRIPE_KEY = 'sk_test_stripeSecretKey1234567890';
const CLERK_KEY = 'sk_test_clerkSecretKey1234567890';
const SMTP_PASS = 'smtpPassw0rdSecret';
const REDIS_PASSWORD = 'redisPassw0rdSecret';
const LLM_KEY = 'llmApiKeySecret1234567890';

const rsaPublicKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();

const baseEnv = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'development',
  DATABASE_URL: `postgres://platform_app:${DB_PASSWORD}@db.example.com:5432/platform`,
  MASTER_KEY: randomBytes(32).toString('base64'),
  CLERK_SECRET_KEY: CLERK_KEY,
  CLERK_JWT_KEY: rsaPublicKey,
  CLERK_AUTHORIZED_PARTIES: 'https://app.example.com',
  CLERK_WEBHOOK_SECRET: 'whsec_clerkWebhookSecret123',
  PUBLIC_API_URL: 'https://api.example.com',
  APP_URL: 'https://app.example.com',
  PLATFORM_DOMAIN: 'ponteguai.example.com',
});

interface Scenario {
  env?: NodeJS.ProcessEnv;
  role?: { rolsuper: boolean; rolbypassrls: boolean };
  applied?: string[];
  rls?: Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>;
  plans?: Array<{ key: string; name: string; fee_bps: number; limits: PlanLimits; is_default: boolean; status: string }>;
  currentPrices?: Array<{ key: string; stripe_price_id: string; amount_cents: number }>;
  retiredPrices?: Array<{ key: string; stripe_price_id: string }>;
  archivedPlans?: Array<{ key: string }>;
  subscribers?: Array<{ plan_key: string; stripe_price_id: string | null; n: number }>;
  connect?: () => Promise<DbSession>;
  fetch?: typeof fetch;
  redisPing?: DoctorDeps['redisPing'];
  smtpVerify?: DoctorDeps['smtpVerify'];
  stripe?: StripeProbe;
  clerkProbe?: DoctorDeps['clerkProbe'];
  vault?: DoctorDeps['vault'];
  resolveHost?: DoctorDeps['resolveHost'];
  llm?: boolean;
}

const MIGRATIONS = ['0001_init.sql', '0002_rls.sql', '0003_identity.sql'];
const goodStripe = (): StripeProbe => ({
  account: () => Promise.resolve(),
  price: () => Promise.resolve({ active: true, currency: 'brl', unit_amount: 19_900, recurring: { interval: 'month', interval_count: 1 } }),
});

const FREE = { key: 'free', name: 'Free', fee_bps: 300, limits: { ...NO_LIMITS, stores: 1, members: 2 }, is_default: true, status: 'active' };
const PRO = { key: 'pro', name: 'Pro', fee_bps: 100, limits: { ...NO_LIMITS, stores: 5, members: 10 }, is_default: false, status: 'active' };

function deps(scenario: Scenario = {}) {
  const calls = { connect: 0, fetch: [] as string[], closed: 0, queries: [] as string[] };
  const source = scenario.env ?? baseEnv();
  const plans = scenario.plans ?? [FREE, PRO];
  const current = scenario.currentPrices ?? [{ key: 'pro', stripe_price_id: 'price_pro', amount_cents: 19_900 }];
  const session: DbSession = {
    query: ((sql: string) => {
      calls.queries.push(sql);
      if (sql.includes('current_user as who') && sql.includes('pg_roles')) return Promise.resolve([{ ...(scenario.role ?? { rolsuper: false, rolbypassrls: false }), who: 'platform_app' }]);
      if (sql.includes('current_user as who')) return Promise.resolve([{ who: 'platform_app' }]);
      if (sql.includes('migrations.applied')) return Promise.resolve((scenario.applied ?? MIGRATIONS).map((name) => ({ name })));
      if (sql.includes('pg_class')) {
        return Promise.resolve(scenario.rls ?? ['customers', 'orders', 'tenants'].map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
      }
      if (sql.includes('from billing_plans order by')) return Promise.resolve(plans);
      if (sql.includes("pr.status = 'current' and p.status = 'active'")) return Promise.resolve(current.filter((row) => plans.some((plan) => plan.key === row.key && plan.status === 'active')).map((row) => ({ key: row.key })));
      if (sql.includes("pr.status = 'current'")) return Promise.resolve(current);
      if (sql.includes("pr.status = 'retired'")) return Promise.resolve(scenario.retiredPrices ?? []);
      if (sql.includes("status = 'archived'")) return Promise.resolve(scenario.archivedPlans ?? []);
      if (sql.includes('from subscriptions')) return Promise.resolve(scenario.subscribers ?? []);
      if (sql === 'begin read only' || sql === 'rollback' || sql.includes('set_config')) return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected query: ${sql}`));
    }) as DbSession['query'],
    close: () => {
      calls.closed += 1;
      return Promise.resolve();
    },
  };
  const real: DoctorDeps = {
    source,
    fetch: ((url: string) => {
      calls.fetch.push(String(url));
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as typeof fetch,
    connectDb: () => {
      calls.connect += 1;
      return scenario.connect ? scenario.connect() : Promise.resolve(session);
    },
    redisPing: () => Promise.resolve('PONG'),
    smtpVerify: () => Promise.resolve(),
    stripe: () => scenario.stripe ?? goodStripe(),
    clerkProbe: () => Promise.resolve(),
    vault: (env) => createSecretVault(env),
    resolveHost: () => Promise.resolve(['203.0.113.10']),
    migrationFiles: () => MIGRATIONS,
  };
  const deps: DoctorDeps = {
    ...real,
    ...(scenario.fetch ? { fetch: scenario.fetch } : {}),
    ...(scenario.redisPing ? { redisPing: scenario.redisPing } : {}),
    ...(scenario.smtpVerify ? { smtpVerify: scenario.smtpVerify } : {}),
    ...(scenario.clerkProbe ? { clerkProbe: scenario.clerkProbe } : {}),
    ...(scenario.vault ? { vault: scenario.vault } : {}),
    ...(scenario.resolveHost ? { resolveHost: scenario.resolveHost } : {}),
  };
  return { deps, calls };
}

async function diagnose(scenario: Scenario = {}) {
  const { deps: built, calls } = deps(scenario);
  const report = await runDoctor(built, { llm: scenario.llm ?? false });
  const byName = (name: string): CheckResult => report.results.find((result) => result.name === name) ?? assert.fail(`no check named ${name}`);
  return { report, byName, calls, text: JSON.stringify(report) + formatReport(report) };
}

describe('doctor', () => {
  it('passes on a healthy minimal setup and says which optional integrations are on', async () => {
    const { report, byName } = await diagnose();
    assert.equal(report.ok, true, formatReport(report));
    for (const name of ['environment', 'database', 'database role', 'migrations', 'row-level security', 'key encryption (KEK)', 'clerk: secret key', 'clerk: session verification', 'public urls']) {
      assert.equal(byName(name).status, 'PASS', `${name}: ${byName(name).detail}`);
    }
    assert.match(byName('environment').detail, /optional integrations enabled: clerk-webhook$/);
    assert.equal(byName('redis').status, 'SKIP');
    assert.equal(byName('stripe: api key').status, 'SKIP');
    assert.equal(byName('llm').status, 'SKIP');
    assert.equal(report.summary.FAIL, 0);
  });

  describe('environment and database', () => {
    it('fails on an invalid environment, and skips everything that depends on it without touching the network', async () => {
      const { report, byName, calls } = await diagnose({ env: { ...baseEnv(), MASTER_KEY: 'too-short' } });
      assert.equal(report.ok, false);
      assert.equal(byName('environment').status, 'FAIL');
      assert.match(byName('environment').detail, /MASTER_KEY/);
      assert.equal(byName('database').status, 'SKIP');
      assert.equal(byName('key encryption (KEK)').status, 'SKIP');
      assert.equal(calls.connect, 0);
    });

    it('reports a database that cannot be reached, without echoing the connection string or the password', async () => {
      const { byName, text } = await diagnose({ connect: () => Promise.reject(new Error(`password authentication failed for postgres://platform_app:${DB_PASSWORD}@db.example.com:5432/platform`)) });
      assert.equal(byName('database').status, 'FAIL');
      assert.equal(byName('database role').status, 'SKIP');
      assert.equal(byName('migrations').status, 'SKIP');
      assert.ok(!text.includes(DB_PASSWORD), 'the password must never be printed');
      assert.ok(!text.includes('postgres://platform_app'), 'nor the connection string');
    });

    it('fails when the runtime role is a superuser or bypasses RLS', async () => {
      for (const role of [{ rolsuper: true, rolbypassrls: false }, { rolsuper: false, rolbypassrls: true }]) {
        const { byName, report } = await diagnose({ role });
        assert.equal(byName('database role').status, 'FAIL');
        assert.match(byName('database role').detail, /superuser|BYPASSRLS/);
        assert.equal(report.ok, false);
      }
    });

    it('fails on pending migrations, warns when the database is ahead of this build', async () => {
      const behind = await diagnose({ applied: ['0001_init.sql'] });
      assert.equal(behind.byName('migrations').status, 'FAIL');
      assert.match(behind.byName('migrations').detail, /2 pending: 0002_rls.sql, 0003_identity.sql/);
      const ahead = await diagnose({ applied: [...MIGRATIONS, '0099_from_a_newer_release.sql'] });
      assert.equal(ahead.byName('migrations').status, 'WARN');
    });

    it('fails when RLS is not enabled AND forced on every tenant table, naming the tables', async () => {
      const { byName } = await diagnose({
        rls: [
          { relname: 'customers', relrowsecurity: true, relforcerowsecurity: true },
          { relname: 'orders', relrowsecurity: true, relforcerowsecurity: false },
          { relname: 'ai_jobs', relrowsecurity: false, relforcerowsecurity: false },
        ],
      });
      assert.equal(byName('row-level security').status, 'FAIL');
      assert.match(byName('row-level security').detail, /orders, ai_jobs|ai_jobs, orders/);
      assert.ok(!byName('row-level security').detail.includes('customers'));
    });

    it('closes the database session', async () => {
      const { calls } = await diagnose();
      assert.equal(calls.closed, 1);
      assert.equal(calls.connect, 1, 'one shared session for all database checks');
    });
  });

  describe('key encryption', () => {
    it('proves the KEK can encrypt and decrypt, in development and in production alike', async () => {
      const ok = await diagnose();
      assert.match(ok.byName('key encryption (KEK)').detail, /local KEK local-1: encrypt\/decrypt ok, bound to the tenant/);
      const production = await diagnose({ env: { ...baseEnv(), NODE_ENV: 'production' } });
      assert.equal(production.byName('key encryption (KEK)').status, 'PASS');
    });

    it('fails when the key service is unavailable, with the cause', async () => {
      const failingVault: DoctorDeps['vault'] = (env) => {
        const real = createSecretVault(env);
        const broken = Object.create(real.vault) as EnvelopeSecretVault;
        broken.encrypt = () => Promise.reject(new KeyManagementError('unavailable', 'key service encrypt failed (AccessDeniedException)'));
        return { ...real, vault: broken };
      };
      const { byName } = await diagnose({ vault: failingVault });
      assert.equal(byName('key encryption (KEK)').status, 'FAIL');
      assert.match(byName('key encryption (KEK)').detail, /AccessDeniedException/);
    });

    it('fails if a ciphertext opens under another tenant (the binding is broken)', async () => {
      const leakyVault: DoctorDeps['vault'] = (env) => {
        const real = createSecretVault(env);
        const leaky = Object.create(real.vault) as EnvelopeSecretVault;
        let plaintext = '';
        leaky.encrypt = (value) => ((plaintext = value), Promise.resolve('sealed'));
        leaky.decrypt = () => Promise.resolve(plaintext);
        return { ...real, vault: leaky };
      };
      const { byName } = await diagnose({ vault: leakyVault });
      assert.equal(byName('key encryption (KEK)').status, 'FAIL');
      assert.match(byName('key encryption (KEK)').detail, /another tenant/);
    });
  });

  describe('integrations', () => {
    it('redis: pings when configured, fails with a redacted error, warns in production when absent', async () => {
      const env = { ...baseEnv(), REDIS_URL: `rediss://default:${REDIS_PASSWORD}@cache.example.com:6380` };
      assert.equal((await diagnose({ env })).byName('redis').status, 'PASS');
      const down = await diagnose({ env, redisPing: () => Promise.reject(new Error(`connect ETIMEDOUT rediss://default:${REDIS_PASSWORD}@cache.example.com:6380`)) });
      assert.equal(down.byName('redis').status, 'FAIL');
      assert.ok(!down.text.includes(REDIS_PASSWORD));
      const none = await diagnose({ env: { ...baseEnv(), NODE_ENV: 'production' } });
      assert.equal(none.byName('redis').status, 'WARN');
    });

    describe('stripe', () => {
      const env = { ...baseEnv(), STRIPE_SECRET_KEY: STRIPE_KEY, STRIPE_WEBHOOK_SECRET: 'whsec_stripeWebhookSecret123' };

      it('passes with a working key, a signing secret and monthly BRL prices that match the database', async () => {
        const { byName } = await diagnose({ env });
        assert.deepEqual(['stripe: api key', 'stripe: webhook secret', 'billing plans', 'stripe: plan prices'].map((name) => byName(name).status), ['PASS', 'PASS', 'PASS', 'PASS']);
        assert.match(byName('stripe: plan prices').detail, /1 current price\(s\)/);
        assert.match(byName('billing plans').detail, /2 plan\(s\), 1 on sale, default "free"/);
      });

      it('fails on a rejected key and a malformed webhook secret', async () => {
        const rejected: StripeProbe = { ...goodStripe(), account: () => Promise.reject(new Error(`Invalid API Key provided: ${STRIPE_KEY}`)) };
        const { byName, text } = await diagnose({ env: { ...env, STRIPE_WEBHOOK_SECRET: 'not-a-signing-secret' }, stripe: rejected });
        assert.equal(byName('stripe: api key').status, 'FAIL');
        assert.equal(byName('stripe: webhook secret').status, 'FAIL');
        assert.ok(!text.includes(STRIPE_KEY));
      });

      it('fails for every current price that is inactive, not monthly, not BRL or differs from the database, naming the plan', async () => {
        const bad = (price: Awaited<ReturnType<StripeProbe['price']>>): StripeProbe => ({ ...goodStripe(), price: () => Promise.resolve(price) });
        const ok = { active: true, currency: 'brl', unit_amount: 19_900, recurring: { interval: 'month', interval_count: 1 } };
        const inactive = await diagnose({ env, stripe: bad({ ...ok, active: false }) });
        assert.match(inactive.byName('stripe: plan prices').detail, /pro \(price_pro\): inactive/);
        const yearly = await diagnose({ env, stripe: bad({ ...ok, recurring: { interval: 'year', interval_count: 1 } }) });
        assert.match(yearly.byName('stripe: plan prices').detail, /not a monthly recurring price/);
        const oneOff = await diagnose({ env, stripe: bad({ ...ok, recurring: null }) });
        assert.equal(oneOff.byName('stripe: plan prices').status, 'FAIL');
        const usd = await diagnose({ env, stripe: bad({ ...ok, currency: 'usd' }) });
        assert.match(usd.byName('stripe: plan prices').detail, /currency USD/);
        const changed = await diagnose({ env, stripe: bad({ ...ok, unit_amount: 24_900 }) });
        assert.match(changed.byName('stripe: plan prices').detail, /Stripe amount 24900 differs from the database \(19900\)/);
        const missing = await diagnose({ env, stripe: { ...goodStripe(), price: () => Promise.reject(new Error('No such price: price_pro')) } });
        assert.match(missing.byName('stripe: plan prices').detail, /No such price/);
      });

      it('lists retired prices and archived plans that still have subscribers as information', async () => {
        const { byName } = await diagnose({
          env,
          retiredPrices: [{ key: 'pro', stripe_price_id: 'price_pro_old' }, { key: 'pro', stripe_price_id: 'price_pro_older' }],
          archivedPlans: [{ key: 'legacy' }, { key: 'empty' }],
          subscribers: [{ plan_key: 'pro', stripe_price_id: 'price_pro_old', n: 3 }, { plan_key: 'legacy', stripe_price_id: null, n: 2 }],
        });
        const detail = byName('stripe: plan prices').detail;
        assert.equal(byName('stripe: plan prices').status, 'PASS');
        assert.match(detail, /INFO retired prices still in use: pro price_pro_old \(3\)(?!.*older)/);
        assert.match(detail, /INFO archived plans with subscribers: legacy \(2\)(?!.*empty)/);
      });

      it('reads the subscribers in the system scope inside a transaction that is always rolled back', async () => {
        const { calls } = await diagnose({ env, subscribers: [] });
        const begin = calls.queries.indexOf('begin read only');
        assert.ok(begin >= 0);
        assert.match(calls.queries[begin + 1]!, /set_config\('app.system', 'on', true\)/);
        assert.equal(calls.queries[calls.queries.indexOf('rollback')], 'rollback');
      });

      it('billing plans: fails without exactly one default plan and warns about an untouched default plan', async () => {
        const none = await diagnose({ env, plans: [PRO] });
        assert.equal(none.byName('billing plans').status, 'FAIL');
        assert.match(none.byName('billing plans').detail, /0 default plans/);

        const untouched = await diagnose({ env, plans: [{ ...FREE, fee_bps: 0, limits: NO_LIMITS }, PRO] });
        assert.equal(untouched.byName('billing plans').status, 'WARN');
        assert.match(untouched.byName('billing plans').detail, /default plan "free" still has fee 0 and unlimited/);
        // Any limit set (here only an AI one) counts as configured
        const onlyAi = await diagnose({ env, plans: [{ ...FREE, fee_bps: 0, limits: { ...NO_LIMITS, aiRepliesPerMonth: 100 } }, PRO] });
        assert.equal(onlyAi.byName('billing plans').status, 'PASS');

        const twoDefaults = await diagnose({ env, plans: [FREE, { ...PRO, is_default: true }] });
        assert.match(twoDefaults.byName('billing plans').detail, /2 default plans/);
      });

      it('billing plans: says that nothing is enforced while billing is off, and the price check is skipped', async () => {
        const off = await diagnose();
        assert.equal(off.byName('billing plans').status, 'PASS');
        assert.match(off.byName('billing plans').detail, /billing is off/);
        assert.equal(off.byName('stripe: plan prices').status, 'SKIP');
        const noDefault = await diagnose({ plans: [] });
        assert.equal(noDefault.byName('billing plans').status, 'FAIL');
      });
    });

    describe('clerk', () => {
      it('explains the platform admin role (no secrets) and probes the Backend API the role check uses', async () => {
        const probed: string[] = [];
        const result = await diagnose({ clerkProbe: (key) => (probed.push(key), Promise.resolve()) });
        assert.equal(probed.length, 1);
        const check = result.byName('platform admin (clerk role)');
        assert.equal(check.status, 'PASS');
        assert.match(check.detail, /publicMetadata\.role = "admin"/);
        assert.ok(!result.text.includes('PLATFORM_ADMIN_USER_IDS'));
        assert.match(result.text, /Public metadata/);
        assert.match(result.text, /Unsafe metadata/);
        assert.equal(result.byName('clerk: secret key').status, 'PASS');
      });

      it('fails on a rejected secret key (redacted) and on an unparsable or non-RSA JWT key', async () => {
        const rejected = await diagnose({ clerkProbe: () => Promise.reject(new Error(`Unauthorized for ${CLERK_KEY}`)) });
        assert.equal(rejected.byName('clerk: secret key').status, 'FAIL');
        assert.ok(!rejected.text.includes(CLERK_KEY));

        const garbage = await diagnose({ env: { ...baseEnv(), CLERK_JWT_KEY: '-----BEGIN PUBLIC KEY-----\nnot a key\n-----END PUBLIC KEY-----' } });
        assert.equal(garbage.byName('clerk: session verification').status, 'FAIL');
        assert.match(garbage.byName('clerk: session verification').detail, /not a valid PEM/);

        const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
        const wrongType = await diagnose({ env: { ...baseEnv(), CLERK_JWT_KEY: ec } });
        assert.match(wrongType.byName('clerk: session verification').detail, /expected RSA/);
      });

      it('warns about missing optional settings and rejects a malformed webhook secret', async () => {
        const env = { ...baseEnv() };
        delete env.CLERK_JWT_KEY;
        delete env.CLERK_AUTHORIZED_PARTIES;
        delete env.CLERK_WEBHOOK_SECRET;
        const warned = await diagnose({ env });
        assert.equal(warned.byName('clerk: session verification').status, 'WARN');
        assert.match(warned.byName('clerk: session verification').detail, /AUTHORIZED_PARTIES.*WEBHOOK_SECRET/);
        const bad = await diagnose({ env: { ...baseEnv(), CLERK_WEBHOOK_SECRET: 'plain-secret' } });
        assert.equal(bad.byName('clerk: session verification').status, 'FAIL');
      });
    });

    it('vercel: validates the token and the project, counts domains, warns on Hobby, and skips when not configured', async () => {
      const token = 'vercel_token_value_123456';
      const env = { ...baseEnv(), VERCEL_API_TOKEN: token, VERCEL_PROJECT_ID: 'prj_store' };
      const vercel = (options: { userStatus?: number; teamStatus?: number; plan?: string; projectStatus?: number; domainsStatus?: number; next?: number | null; seen?: { url: string; auth: string }[] } = {}) =>
        ((url: string, init: RequestInit) => {
          const path = new URL(String(url)).pathname;
          options.seen?.push({ url: String(url), auth: String((init.headers as Record<string, string>).authorization) });
          const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
          if (path === '/v2/user') return json(options.userStatus ?? 200, { user: { billing: { plan: options.plan ?? 'pro' } } });
          if (path.startsWith('/v2/teams/')) return json(options.teamStatus ?? 200, { billing: { plan: options.plan ?? 'pro' } });
          if (path.endsWith('/domains')) return json(options.domainsStatus ?? 200, { domains: [{ name: 'a.com' }, { name: 'b.com' }], pagination: { next: options.next ?? null } });
          return json(options.projectStatus ?? 200, { id: 'prj_store' });
        }) as typeof fetch;

      const seen: { url: string; auth: string }[] = [];
      const ok = await diagnose({ env: { ...env, VERCEL_TEAM_ID: 'team_1' }, fetch: vercel({ seen }) });
      assert.equal(ok.byName('vercel (custom domains)').status, 'PASS', ok.byName('vercel (custom domains)').detail);
      assert.match(ok.byName('vercel (custom domains)').detail, /2 domain\(s\) configured \(plan: pro\)/);
      assert.match(ok.byName('environment').detail, /vercel-domains/);
      assert.ok(seen.every((call) => call.url.startsWith('https://api.vercel.com/') && call.auth === `Bearer ${token}`));
      assert.ok(seen.some((call) => call.url.includes('teamId=team_1')));
      assert.ok(!ok.text.includes(token));

      assert.match((await diagnose({ env, fetch: vercel({ next: 123 }) })).byName('vercel (custom domains)').detail, /2\+ domain/);
      const hobby = await diagnose({ env, fetch: vercel({ plan: 'hobby' }) });
      assert.equal(hobby.byName('vercel (custom domains)').status, 'WARN');
      assert.match(hobby.byName('vercel (custom domains)').detail, /Hobby/);
      assert.match((await diagnose({ env, fetch: vercel({ userStatus: 401 }) })).byName('vercel (custom domains)').detail, /rejected the API token/);
      const scoped = await diagnose({ env: { ...env, VERCEL_TEAM_ID: 'team_1' }, fetch: vercel({ userStatus: 404, teamStatus: 403 }) });
      assert.equal(scoped.byName('vercel (custom domains)').status, 'PASS', scoped.byName('vercel (custom domains)').detail);
      assert.match(scoped.byName('vercel (custom domains)').detail, /2 domain\(s\) configured$/);
      assert.match((await diagnose({ env, fetch: vercel({ projectStatus: 404 }) })).byName('vercel (custom domains)').detail, /prj_store was not found/);
      assert.equal((await diagnose({ env, fetch: vercel({ domainsStatus: 500 }) })).byName('vercel (custom domains)').status, 'FAIL');
      const unreachable = await diagnose({ env, fetch: (() => Promise.reject(new Error(`getaddrinfo ENOTFOUND api.vercel.com (Bearer ${token})`))) });
      assert.equal(unreachable.byName('vercel (custom domains)').status, 'FAIL');
      assert.ok(!unreachable.text.includes(token));
      assert.equal((await diagnose()).byName('vercel (custom domains)').status, 'SKIP');
    });

    it('supabase storage: skipped when absent; checks the bucket is public with type and size limits; never prints the key', async () => {
      const key = 'sb_secret_service_role_key_0123456789';
      const env = { ...baseEnv(), SUPABASE_URL: 'https://abc.supabase.co', SUPABASE_SERVICE_ROLE_KEY: key };
      const bucket = (body: unknown, status = 200) => ((() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch);
      const good = { public: true, file_size_limit: 5 * 1024 * 1024, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'] };

      assert.equal((await diagnose()).byName('supabase storage').status, 'SKIP');
      const seen: { url: string; headers: unknown }[] = [];
      const passing = await diagnose({ env, fetch: ((url: string, init: RequestInit) => (seen.push({ url: String(url), headers: init.headers }), Promise.resolve(new Response(JSON.stringify(good))))) as typeof fetch });
      assert.equal(passing.byName('supabase storage').status, 'PASS', passing.byName('supabase storage').detail);
      assert.equal(seen[0]!.url, 'https://abc.supabase.co/storage/v1/bucket/ponteguai-public');
      assert.match(passing.byName('environment').detail, /storage\(supabase\)/);
      assert.ok(!passing.text.includes(key));

      assert.equal((await diagnose({ env, fetch: bucket({ ...good, public: false }) })).byName('supabase storage').status, 'FAIL');
      assert.match((await diagnose({ env, fetch: bucket({ message: 'not found' }, 404) })).byName('supabase storage').detail, /does not exist/);
      assert.match((await diagnose({ env, fetch: bucket({}, 401) })).byName('supabase storage').detail, /rejected the service role key/);
      const noLimits = await diagnose({ env, fetch: bucket({ public: true, file_size_limit: null, allowed_mime_types: null }) });
      assert.equal(noLimits.byName('supabase storage').status, 'WARN');
      assert.match(noLimits.byName('supabase storage').detail, /allowed_mime_types.*file_size_limit/);
      assert.match((await diagnose({ env, fetch: bucket({ ...good, allowed_mime_types: ['image/svg+xml', 'image/png'] }) })).byName('supabase storage').detail, /svg/);
      assert.match((await diagnose({ env, fetch: bucket({ ...good, file_size_limit: 50 * 1024 * 1024 }) })).byName('supabase storage').detail, /above UPLOAD_MAX_BYTES/);
      const unreachable = await diagnose({ env, fetch: () => Promise.reject(new Error(`getaddrinfo ENOTFOUND ${key}`)) });
      assert.equal(unreachable.byName('supabase storage').status, 'FAIL');
      assert.ok(!unreachable.text.includes(key), 'the redaction layer masks the secret even inside error messages');
      assert.equal((await diagnose({ env: { ...baseEnv(), STORAGE_PROVIDER: 'local' } })).byName('supabase storage').status, 'WARN');
    });

    it('evolution: reachable, rejected key, and unreachable', async () => {
      const env = { ...baseEnv(), EVOLUTION_API_URL: 'https://evolution.example.com/', EVOLUTION_API_KEY: 'evolution-key-123456' };
      const status = (code: number) => (() => Promise.resolve(new Response('{}', { status: code }))) as typeof fetch;
      assert.equal((await diagnose({ env, fetch: status(200) })).byName('evolution (WhatsApp)').status, 'PASS');
      assert.match((await diagnose({ env, fetch: status(401) })).byName('evolution (WhatsApp)').detail, /API key was rejected/);
      assert.equal((await diagnose({ env, fetch: status(502) })).byName('evolution (WhatsApp)').status, 'FAIL');
      const seen: string[] = [];
      await diagnose({ env, fetch: ((url: string) => (seen.push(String(url)), Promise.resolve(new Response('{}')))) as typeof fetch });
      assert.deepEqual(seen, ['https://evolution.example.com/instance/fetchInstances']);
    });

    it('evolution behind a gatekeeper: the project key is proven with an instance that does not exist', async () => {
      const env = { ...baseEnv(), EVOLUTION_API_URL: 'https://evolution.example.com/', EVOLUTION_API_KEY: 'project-key-123456', EVOLUTION_INSTANCE_PREFIX: 'ponteguai-' };
      const status = (code: number) => (() => Promise.resolve(new Response('{}', { status: code }))) as typeof fetch;
      assert.equal((await diagnose({ env, fetch: status(404) })).byName('evolution (WhatsApp)').status, 'PASS');
      assert.match((await diagnose({ env, fetch: status(401) })).byName('evolution (WhatsApp)').detail, /API key was rejected/);
      const seen: Array<[string, unknown]> = [];
      await diagnose({ env, fetch: ((url: string, init: RequestInit) => (seen.push([String(url), init.headers]), Promise.resolve(new Response('{}', { status: 404 })))) as typeof fetch });
      assert.deepEqual(seen, [['https://evolution.example.com/gatekeeper/instances/ponteguai-doctor-probe/connect', { 'X-Project-Key': 'project-key-123456' }]]);
    });

    it('e-mail: verifies every configured provider, warns on partial failure, fails when none works', async () => {
      const env = { ...baseEnv(), EMAIL_FROM: 'loja@example.com', BREVO_SMTP_USER: 'brevo-user', BREVO_SMTP_PASS: SMTP_PASS, RESEND_API_KEY: 're_resendKey123456' };
      assert.match((await diagnose({ env })).byName('e-mail providers').detail, /verified: brevo, resend/);

      const partial = await diagnose({ env, smtpVerify: (config) => (config.name === 'brevo' ? Promise.reject(new Error(`535 auth failed for ${SMTP_PASS}`)) : Promise.resolve()) });
      assert.equal(partial.byName('e-mail providers').status, 'WARN');
      assert.ok(!partial.text.includes(SMTP_PASS));

      assert.equal((await diagnose({ env, smtpVerify: () => Promise.reject(new Error('timeout')) })).byName('e-mail providers').status, 'FAIL');
      assert.equal((await diagnose()).byName('e-mail providers').status, 'WARN', 'no provider at all');
    });

    it('llm: skipped by default (it costs money), runs one call with --llm, reports failures', async () => {
      const env = { ...baseEnv(), LLM_API_KEY: LLM_KEY, LLM_API_URL: 'https://llm.example.com/v1', LLM_MODEL: 'tiny-model' };
      const urls: string[] = [];
      const llmFetch = ((url: string) => (urls.push(String(url)), Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 })))) as typeof fetch;

      const off = await diagnose({ env, fetch: llmFetch });
      assert.equal(off.byName('llm').status, 'SKIP');
      assert.match(off.byName('llm').detail, /--llm/);
      assert.deepEqual(urls, [], 'no request was made without the flag');

      const on = await diagnose({ env, fetch: llmFetch, llm: true });
      assert.equal(on.byName('llm').status, 'PASS');
      assert.deepEqual(urls, ['https://llm.example.com/v1/chat/completions'], 'exactly one call');

      const failing = await diagnose({ env, llm: true, fetch: (() => Promise.resolve(new Response(JSON.stringify({ error: { message: `bad key ${LLM_KEY}` } }), { status: 401 }))) });
      assert.equal(failing.byName('llm').status, 'FAIL');
      assert.ok(!failing.text.includes(LLM_KEY));
    });
  });

  describe('public urls', () => {
    it('fails in production for http, trailing slashes, URLs in domain settings and names that do not resolve', async () => {
      const production: NodeJS.ProcessEnv = { ...baseEnv(), NODE_ENV: 'production', REDIS_URL: 'redis://cache:6379' };
      assert.equal((await diagnose({ env: production })).byName('public urls').status, 'PASS');

      const http = await diagnose({ env: { ...production, PUBLIC_API_URL: 'http://api.example.com' } });
      assert.match(http.byName('public urls').detail, /PUBLIC_API_URL is not https/);
      const slash = await diagnose({ env: { ...production, APP_URL: 'https://app.example.com/' } });
      assert.match(slash.byName('public urls').detail, /APP_URL has a trailing slash/);
      const wildcard = await diagnose({ env: { ...production, PLATFORM_DOMAIN: '*.example.com' } });
      assert.match(wildcard.byName('public urls').detail, /PLATFORM_DOMAIN must be a bare host name \(no scheme, port, path, wildcard/);
      const dns = await diagnose({ env: production, resolveHost: (host) => (host === 'api.example.com' ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(['1.1.1.1'])) });
      assert.match(dns.byName('public urls').detail, /api\.example\.com does not resolve/);
      assert.equal(dns.byName('public urls').status, 'FAIL');
      const missing = { ...production };
      delete missing.PUBLIC_API_URL;
      assert.match((await diagnose({ env: missing })).byName('public urls').detail, /PUBLIC_API_URL is not set/);
    });

    it('only warns outside production, and accepts loopback addresses without DNS', async () => {
      const dev = await diagnose({ env: { ...baseEnv(), PUBLIC_API_URL: 'http://localhost:3001/', APP_URL: 'http://localhost:3000' }, resolveHost: () => Promise.reject(new Error('ENOTFOUND')) });
      assert.equal(dev.byName('public urls').status, 'WARN');
      assert.ok(!/localhost/.test(dev.byName('public urls').detail.replace(/PUBLIC_API_URL has a trailing slash/, '')));
    });
  });

  describe('mcp server', () => {
    const key = `pk_test_${Buffer.from('lucky-owl-12.clerk.accounts.dev$').toString('base64')}`;
    const enabled = (): NodeJS.ProcessEnv => ({ ...baseEnv(), MCP_ENABLED: 'true', MCP_RESOURCE_URL: 'https://api.example.com/mcp', CLERK_PUBLISHABLE_KEY: key });
    const clerkMetadata = (body: unknown, status = 200): typeof fetch => (() => Promise.resolve(new Response(JSON.stringify(body), { status })));

    it('is skipped (and says the endpoint answers 404) while the kill switch is off', async () => {
      const result = (await diagnose()).byName('mcp server');
      assert.equal(result.status, 'SKIP');
      assert.match(result.detail, /404/);
    });

    it('passes when the URL, DNS and Clerk\'s OAuth metadata are right, and prints the exact Dashboard steps without any secret', async () => {
      const { byName, text } = await diagnose({ env: enabled(), fetch: clerkMetadata({ registration_endpoint: 'https://lucky-owl-12.clerk.accounts.dev/oauth/register' }) });
      const result = byName('mcp server');
      assert.equal(result.status, 'PASS', result.detail);
      assert.match(result.detail, /https:\/\/api\.example\.com\/mcp/);
      const hints = result.hints!.join('\n');
      assert.match(hints, /Agents > MCP servers.*https:\/\/api\.example\.com\/mcp/);
      assert.match(hints, /Include Audience/);
      assert.match(hints, /30 seconds/);
      assert.match(hints, /\.well-known\/oauth-protected-resource\/mcp/);
      assert.match(hints, /AI access/);
      assert.ok(!text.includes(CLERK_KEY), 'no secret is printed');
      assert.match(formatReport((await diagnose({ env: enabled(), fetch: clerkMetadata({ registration_endpoint: 'x' }) })).report), /- Clerk Dashboard > Agents > MCP servers/);
    });

    it('warns about what would break the connection: Clerk metadata, dynamic registration, DNS, a mismatched host', async () => {
      assert.match((await diagnose({ env: enabled(), fetch: clerkMetadata({}, 404) })).byName('mcp server').detail, /HTTP 404/);
      assert.match((await diagnose({ env: enabled(), fetch: clerkMetadata({ issuer: 'x' }) })).byName('mcp server').detail, /registration_endpoint/);
      const down = await diagnose({ env: enabled(), fetch: (() => Promise.reject(new Error('ETIMEDOUT'))) });
      assert.equal(down.byName('mcp server').status, 'WARN');
      assert.match(down.byName('mcp server').detail, /cannot reach Clerk/);
      const noDns = await diagnose({ env: enabled(), fetch: clerkMetadata({ registration_endpoint: 'x' }), resolveHost: () => Promise.reject(new Error('ENOTFOUND')) });
      assert.match(noDns.byName('mcp server').detail, /api\.example\.com does not resolve/);
      const elsewhere = await diagnose({ env: { ...enabled(), PUBLIC_API_URL: 'https://other.example.com' }, fetch: clerkMetadata({ registration_endpoint: 'x' }) });
      assert.match(elsewhere.byName('mcp server').detail, /PUBLIC_API_URL is other\.example\.com/);
    });

    it('fails when enabled with an invalid configuration (the environment check says why too)', async () => {
      const bad = await diagnose({ env: { ...enabled(), MCP_RESOURCE_URL: 'https://api.example.com/v1/mcp' } });
      assert.equal(bad.byName('environment').status, 'FAIL');
      assert.equal(bad.report.ok, false);
    });
  });

  describe('runner and output', () => {
    it('turns a crashing check into FAIL without hiding the others, and exits non-zero through the report', async () => {
      const redact = createRedactor({});
      const report = await runChecks(
        [
          { name: 'first', run: () => Promise.resolve({ status: 'PASS', detail: 'fine' }) },
          { name: 'second', run: () => Promise.reject(new Error('exploded')) },
          { name: 'third', run: () => Promise.resolve({ status: 'WARN', detail: 'meh' }) },
          { name: 'fourth', run: () => Promise.resolve({ status: 'SKIP', detail: 'n/a' }) },
        ],
        redact,
      );
      assert.equal(report.ok, false);
      assert.deepEqual(report.summary, { PASS: 1, WARN: 1, FAIL: 1, SKIP: 1 });
      assert.match(report.results[1]!.detail, /check crashed: exploded/);
      assert.match(formatReport(report), /^PASS +first +fine$/m);
      assert.match(formatReport(report), /^FAIL +second +check crashed: exploded$/m);
      assert.match(formatReport(report), /1 passed, 1 warning\(s\), 1 failed, 1 skipped/);
    });

    it('masks the value of every secret-looking environment variable, even inside messages it does not know about', () => {
      const redact = createRedactor({ SMTP_PASS: 'plainPassword99', DATABASE_URL: 'postgres://app:p%40ss-w0rd@host/db', CLERK_SECRET_KEY: 'abc', NODE_ENV: 'production', COMPANY: 'Ponteguai' });
      const out = redact('login failed with plainPassword99 and p@ss-w0rd at postgres://app:p%40ss-w0rd@host/db for Ponteguai');
      assert.ok(!out.includes('plainPassword99') && !out.includes('p@ss-w0rd') && !out.includes('p%40ss-w0rd'));
      assert.ok(out.includes('Ponteguai'), 'ordinary variables are not masked');
    });

    it('prints machine-readable JSON with the same results', async () => {
      const { report } = await diagnose();
      const parsed = JSON.parse(JSON.stringify(report)) as typeof report;
      assert.equal(parsed.ok, true);
      assert.ok(parsed.results.every((result) => ['PASS', 'WARN', 'FAIL', 'SKIP'].includes(result.status) && typeof result.name === 'string'));
    });

    it('never prints a secret, whatever fails (all integrations broken at once)', async () => {
      const env: NodeJS.ProcessEnv = {
        ...baseEnv(),
        STRIPE_SECRET_KEY: STRIPE_KEY,
        STRIPE_WEBHOOK_SECRET: 'whsec_stripeWebhookSecret123',
        REDIS_URL: `redis://:${REDIS_PASSWORD}@cache:6379`,
        EMAIL_FROM: 'a@example.com',
        BREVO_SMTP_USER: 'brevo-user',
        BREVO_SMTP_PASS: SMTP_PASS,
        LLM_API_KEY: LLM_KEY,
      };
      const boom = (secret: string) => () => Promise.reject(new Error(`failed using ${secret}`));
      const result = await diagnose({
        env,
        llm: true,
        connect: boom(`postgres://platform_app:${DB_PASSWORD}@db.example.com/platform`),
        redisPing: boom(REDIS_PASSWORD),
        smtpVerify: boom(SMTP_PASS),
        clerkProbe: boom(CLERK_KEY),
        stripe: { account: boom(STRIPE_KEY), price: boom(STRIPE_KEY) },
        fetch: boom(LLM_KEY),
      });
      for (const secret of [DB_PASSWORD, STRIPE_KEY, CLERK_KEY, SMTP_PASS, REDIS_PASSWORD, LLM_KEY, env.MASTER_KEY as string, 'whsec_stripeWebhookSecret123']) {
        assert.ok(!result.text.includes(secret), `${secret.slice(0, 10)}... leaked`);
      }
      assert.equal(result.report.ok, false);
    });

    it('parses the command line', () => {
      assert.deepEqual(parseDoctorArguments([]), { json: false, llm: false, help: false });
      assert.deepEqual(parseDoctorArguments(['--json', '--llm']), { json: true, llm: true, help: false });
      assert.throws(() => parseDoctorArguments(['--fix']), /Unknown argument/);
    });
  });
});
