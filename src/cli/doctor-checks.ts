import { createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { loadEnv, resolveStorageProvider, type Env } from '../shared/infrastructure/config/env';
import { buildSmtpConfigs, type SmtpConfig } from '../shared/infrastructure/email/provider-config';
import type { VaultSetup } from '../shared/infrastructure/crypto/kek-factory';
import { OpenAiCompatibleProvider } from '../modules/assistant/infrastructure/openai-provider';
import { LIMIT_KEYS, type PlanLimits } from '../modules/billing/domain/plans';
import { clerkFrontendApiUrl, parseMcpResourceUrl } from '../modules/mcp/domain/resource';
import type { Check, CheckOutcome } from './doctor-report';

/** A short-lived connection to the runtime database. */
export interface DbSession {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<T[]>;
  close(): Promise<void>;
}

export interface StripeProbe {
  /** Retrieves the platform account: proves the secret key works. */
  account(): Promise<void>;
  price(id: string): Promise<{ active: boolean; currency: string; unit_amount: number | null; recurring: { interval: string; interval_count: number } | null }>;
}

/** Everything the doctor touches outside the process. Real implementations live in doctor-deps.ts; tests pass fakes. */
export interface DoctorDeps {
  source: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  connectDb(connectionString: string): Promise<DbSession>;
  redisPing(url: string, timeouts: { connectMs: number; commandMs: number }): Promise<string>;
  smtpVerify(config: SmtpConfig): Promise<void>;
  stripe(secretKey: string): StripeProbe;
  clerkProbe(secretKey: string): Promise<void>;
  vault(env: Env): VaultSetup;
  resolveHost(hostname: string): Promise<string[]>;
  migrationFiles(): string[];
}

export interface DoctorOptions {
  /** Makes a real (paid) model call. Off by default. */
  llm: boolean;
}

const pass = (detail: string): CheckOutcome => ({ status: 'PASS', detail });
const warn = (detail: string): CheckOutcome => ({ status: 'WARN', detail });
const fail = (detail: string): CheckOutcome => ({ status: 'FAIL', detail });
const skip = (detail: string): CheckOutcome => ({ status: 'SKIP', detail });

const message = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/;

interface PlanRow extends Record<string, unknown> {
  key: string;
  name: string;
  fee_bps: number;
  limits: PlanLimits;
  is_default: boolean;
  status: string;
}

/** Entitled subscriptions per plan and price. They are tenant data: read in the system scope, inside a transaction that is always rolled back. */
async function subscriberRows(connection: DbSession): Promise<{ plan_key: string; stripe_price_id: string | null; n: number }[]> {
  await connection.query('begin read only');
  try {
    await connection.query(`select set_config('app.system', 'on', true)`);
    return await connection.query<{ plan_key: string; stripe_price_id: string | null; n: number }>(
      `select plan_key, stripe_price_id, count(*)::int as n from subscriptions where plan_key is not null and status in ('trialing', 'active', 'past_due') group by plan_key, stripe_price_id`,
    );
  } finally {
    await connection.query('rollback');
  }
}

function enabledIntegrations(env: Env): string[] {
  const smtp = buildSmtpConfigs(env).map((config) => config.name);
  return [
    env.REDIS_URL ? 'redis' : null,
    env.STRIPE_SECRET_KEY ? 'stripe-billing' : null,
    env.CLERK_WEBHOOK_SECRET ? 'clerk-webhook' : null,
    env.VERCEL_API_TOKEN ? 'vercel-domains' : null,
    env.FRONTEND_TRUST_TOKEN ? 'trusted-frontend' : null,
    env.EVOLUTION_API_URL ? 'evolution-whatsapp' : null,
    env.LLM_API_KEY ? 'llm' : null,
    smtp.length > 0 ? `email(${smtp.join(',')})` : null,
    env.SENTRY_DSN ? 'sentry' : null,
    env.MCP_ENABLED === 'true' ? 'mcp' : null,
    resolveStorageProvider(env) !== 'none' ? `storage(${resolveStorageProvider(env)})` : null,
  ].filter((value): value is string => value !== null);
}

/** Builds the ordered list of checks. Pure with respect to `deps`: nothing here reads the process environment. */
export function buildChecks(deps: DoctorDeps, options: DoctorOptions): { checks: Check[]; close: () => Promise<unknown> } {
  let parsed: { env: Env } | { error: string } | undefined;
  const environment = (): { env: Env } | { error: string } => {
    if (!parsed) {
      try {
        parsed = { env: loadEnv(deps.source) };
      } catch (error) {
        parsed = { error: message(error) };
      }
    }
    return parsed;
  };
  /** Wraps a check that needs a valid environment. */
  const withEnv = (name: string, run: (env: Env) => Promise<CheckOutcome>): Check => ({
    name,
    run: () => {
      const result = environment();
      return 'error' in result ? Promise.resolve(skip('the environment is invalid (see "environment")')) : run(result.env);
    },
  });

  // One database session shared by the database checks, closed at the end
  let session: Promise<DbSession> | undefined;
  const db = (env: Env) => (session ??= deps.connectDb(env.DATABASE_URL));
  const withDb = (name: string, run: (session: DbSession, env: Env) => Promise<CheckOutcome>): Check =>
    withEnv(name, async (env) => {
      let connection: DbSession;
      try {
        connection = await db(env);
      } catch {
        return skip('no database connection (see "database")');
      }
      return run(connection, env);
    });

  const checks: Check[] = [
    {
      name: 'environment',
      run: () => {
        const result = environment();
        if ('error' in result) return Promise.resolve(fail(result.error));
        const integrations = enabledIntegrations(result.env);
        return Promise.resolve(pass(`valid (${result.env.NODE_ENV}); optional integrations enabled: ${integrations.length ? integrations.join(', ') : 'none'}`));
      },
    },
    withEnv('database', async (env) => {
      try {
        const [row] = await (await db(env)).query<{ who: string }>('select current_user as who');
        return pass(`connected as ${row?.who ?? 'unknown role'}`);
      } catch (error) {
        return fail(`cannot connect: ${message(error)}`);
      }
    }),
    withDb('database role', async (connection) => {
      const [role] = await connection.query<{ rolsuper: boolean; rolbypassrls: boolean; who: string }>(
        'select rolsuper, rolbypassrls, current_user as who from pg_roles where rolname = current_user',
      );
      if (!role) return fail('the connected role is not listed in pg_roles');
      if (role.rolsuper || role.rolbypassrls) {
        return fail(`${role.who} ${role.rolsuper ? 'is a superuser' : 'has BYPASSRLS'}: row-level security would not protect tenants. Connect as the runtime role (platform_app).`);
      }
      return pass(`${role.who} is not a superuser and does not bypass RLS`);
    }),
    withDb('migrations', async (connection) => {
      const expected = deps.migrationFiles();
      let applied: Set<string>;
      try {
        applied = new Set((await connection.query<{ name: string }>('select name from migrations.applied')).map((row) => row.name));
      } catch (error) {
        return fail(`cannot read migrations.applied (run pnpm db:migrate, or the runtime role cannot read it: the baseline migration grants that): ${message(error)}`);
      }
      const pending = expected.filter((name) => !applied.has(name));
      if (pending.length > 0) return fail(`${pending.length} pending: ${pending.join(', ')}. Run pnpm db:migrate.`);
      const ahead = [...applied].filter((name) => !expected.includes(name));
      return ahead.length > 0
        ? warn(`all ${expected.length} of this build are applied; the database also has ${ahead.length} newer migration(s) (a newer version was deployed)`)
        : pass(`${expected.length}/${expected.length} applied`);
    }),
    withDb('row-level security', async (connection) => {
      const tables = await connection.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(`
        select c.relname, c.relrowsecurity, c.relforcerowsecurity
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and (c.relname in ('tenants', 'users') or exists (
            select 1 from information_schema.columns col
            where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'tenant_id'))
        order by c.relname`);
      if (tables.length === 0) return fail('no tenant tables found: is the schema migrated?');
      const missing = tables.filter((table) => !(table.relrowsecurity && table.relforcerowsecurity)).map((table) => table.relname);
      return missing.length > 0
        ? fail(`RLS is not enabled AND forced on: ${missing.join(', ')}`)
        : pass(`enabled and forced on all ${tables.length} tenant tables`);
    }),
    withEnv('key encryption (KEK)', async (env) => {
      const { vault, provider } = deps.vault(env);
      const context = { tenantId: randomUUID(), purpose: 'doctor:round-trip' };
      const probe = randomBytes(16).toString('hex');
      try {
        const sealed = await vault.encrypt(probe, context);
        if ((await vault.decrypt(sealed, context)) !== probe) return fail('decrypted value differs from what was encrypted');
        // the wrap must be bound to its tenant: another tenant's context must not open it
        const openedElsewhere = await vault.decrypt(sealed, { ...context, tenantId: randomUUID() }).then(
          () => true,
          () => false,
        );
        if (openedElsewhere) return fail('a secret decrypted under another tenant: the key wrapping is not bound to the tenant');
      } catch (error) {
        return fail(`${provider} KEK round trip failed: ${message(error)}`);
      }
      return pass(`${provider} KEK ${vault.activeKeyId}: encrypt/decrypt ok, bound to the tenant`);
    }),
    withEnv('redis', async (env) => {
      if (!env.REDIS_URL) {
        return env.NODE_ENV === 'production' ? warn('REDIS_URL is not set: rate limits are per process (only correct for a single instance)') : skip('REDIS_URL is not set (in-memory rate limits)');
      }
      try {
        const reply = await deps.redisPing(env.REDIS_URL, { connectMs: env.REDIS_CONNECT_TIMEOUT_MS, commandMs: env.REDIS_COMMAND_TIMEOUT_MS });
        return reply === 'PONG' ? pass('PING answered PONG') : fail(`unexpected reply to PING: ${reply}`);
      } catch (error) {
        return fail(`cannot reach Redis: ${message(error)}`);
      }
    }),
    withEnv('stripe: api key', async (env) => {
      if (!env.STRIPE_SECRET_KEY) return skip('STRIPE_SECRET_KEY is not set: billing is off');
      try {
        await deps.stripe(env.STRIPE_SECRET_KEY).account();
        const mode = env.STRIPE_SECRET_KEY.startsWith('sk_live_') || env.STRIPE_SECRET_KEY.startsWith('rk_live_') ? 'live' : 'test';
        if (env.NODE_ENV === 'production' && mode === 'test') return warn('the key works but it is a TEST mode key in production');
        return pass(`account reachable (${mode} mode key)`);
      } catch (error) {
        return fail(`Stripe rejected the key: ${message(error)}`);
      }
    }),
    withEnv('stripe: webhook secret', (env) => {
      if (!env.STRIPE_SECRET_KEY) return Promise.resolve(skip('billing is off'));
      return Promise.resolve(
        env.STRIPE_WEBHOOK_SECRET && /^whsec_\S{16,}$/.test(env.STRIPE_WEBHOOK_SECRET)
          ? pass('looks like a Stripe signing secret (whsec_...)')
          : fail('STRIPE_WEBHOOK_SECRET must be the endpoint signing secret, starting with whsec_'),
      );
    }),
    withDb('billing plans', async (connection, env) => {
      const plans = await connection.query<PlanRow>('select key, name, fee_bps, limits, is_default, status from billing_plans order by sort_order, key');
      const defaults = plans.filter((plan) => plan.is_default);
      if (defaults.length !== 1) return fail(`${defaults.length} default plans in billing_plans: exactly one is required (the baseline migration seeds it)`);
      const fallback = defaults[0]!;

      const prices = await connection.query<{ key: string }>(
        `select p.key from billing_plan_prices pr join billing_plans p on p.id = pr.plan_id where pr.status = 'current' and p.status = 'active'`,
      );
      const billingOff = env.STRIPE_SECRET_KEY ? '' : ' (billing is off, so no plan is enforced yet)';
      if (fallback.fee_bps === 0 && LIMIT_KEYS.every((key) => (fallback.limits[key] ?? null) === null)) {
        return warn(`default plan "${fallback.key}" still has fee 0 and unlimited limits: set its fee and limits with PATCH /v1/admin/billing/plans/:id${billingOff}`);
      }
      return pass(`${plans.length} plan(s), ${prices.length} on sale, default "${fallback.key}"${billingOff}`);
    }),
    withDb('stripe: plan prices', async (connection, env) => {
      if (!env.STRIPE_SECRET_KEY) return skip('billing is off');
      const stripe = deps.stripe(env.STRIPE_SECRET_KEY);
      const current = await connection.query<{ key: string; stripe_price_id: string; amount_cents: number }>(
        `select p.key, pr.stripe_price_id, pr.amount_cents from billing_plan_prices pr join billing_plans p on p.id = pr.plan_id where pr.status = 'current' order by p.key`,
      );
      const problems: string[] = [];
      for (const row of current) {
        try {
          const price = await stripe.price(row.stripe_price_id);
          const issues = [
            price.active ? null : 'inactive',
            price.recurring?.interval === 'month' && price.recurring.interval_count === 1 ? null : 'not a monthly recurring price',
            price.currency.toLowerCase() === 'brl' ? null : `currency ${price.currency.toUpperCase()} (fees are charged in BRL)`,
            price.unit_amount === row.amount_cents ? null : `Stripe amount ${price.unit_amount ?? 'unknown'} differs from the database (${row.amount_cents})`,
          ].filter(Boolean);
          if (issues.length > 0) problems.push(`${row.key} (${row.stripe_price_id}): ${issues.join(', ')}`);
        } catch (error) {
          problems.push(`${row.key} (${row.stripe_price_id}): ${message(error)}`);
        }
      }
      if (problems.length > 0) return fail(problems.join('; '));

      const notes: string[] = [];
      const counts = await subscriberRows(connection);
      const retired = await connection.query<{ key: string; stripe_price_id: string }>(
        `select p.key, pr.stripe_price_id from billing_plan_prices pr join billing_plans p on p.id = pr.plan_id where pr.status = 'retired'`,
      );
      const grandfathered = retired.map((price) => ({ ...price, n: counts.filter((row) => row.stripe_price_id === price.stripe_price_id).reduce((sum, row) => sum + Number(row.n), 0) })).filter((price) => price.n > 0);
      if (grandfathered.length > 0) notes.push(`INFO retired prices still in use: ${grandfathered.map((price) => `${price.key} ${price.stripe_price_id} (${price.n})`).join(', ')}`);
      const archived = await connection.query<{ key: string }>(`select key from billing_plans where status = 'archived'`);
      const archivedInUse = archived.map((plan) => ({ key: plan.key, n: counts.filter((row) => row.plan_key === plan.key).reduce((sum, row) => sum + Number(row.n), 0) })).filter((plan) => plan.n > 0);
      if (archivedInUse.length > 0) notes.push(`INFO archived plans with subscribers: ${archivedInUse.map((plan) => `${plan.key} (${plan.n})`).join(', ')}`);
      return pass([`${current.length} current price(s): active, monthly, BRL, amounts match the database`, ...notes].join('; '));
    }),
    withEnv('clerk: secret key', async (env) => {
      try {
        await deps.clerkProbe(env.CLERK_SECRET_KEY);
        return pass('Clerk Backend API answered a harmless read (the platform admin check uses the same API: users.getUser)');
      } catch (error) {
        return fail(`Clerk rejected the secret key: ${message(error)}`);
      }
    }),
    withEnv('platform admin (clerk role)', () =>
      Promise.resolve({
        status: 'PASS',
        detail: 'a platform admin is a Clerk user with publicMetadata.role = "admin"; the API reads it from Clerk (30 s cache), nothing to configure here',
        hints: [
          'Clerk Dashboard > Users > the person > Public metadata > {"role":"admin"} (never "Unsafe metadata": the user can edit that one). No redeploy needed; effect within 30 s, and removing it revokes within 30 s.',
          'Whoever can edit users in the Clerk Dashboard can create admins: keep its seats few, and use a Clerk application dedicated to Ponteguai (a shared instance would share the role).',
        ],
      } satisfies CheckOutcome),
    ),
    withEnv('clerk: session verification', (env) => {
      const problems: string[] = [];
      const notes: string[] = [];
      if (!env.CLERK_JWT_KEY) notes.push('CLERK_JWT_KEY is not set (tokens are verified through the network)');
      else {
        try {
          const key = createPublicKey(env.CLERK_JWT_KEY);
          if (key.asymmetricKeyType !== 'rsa') problems.push(`CLERK_JWT_KEY is a ${key.asymmetricKeyType ?? 'unknown'} key, expected RSA`);
        } catch {
          problems.push('CLERK_JWT_KEY is not a valid PEM public key');
        }
      }
      if (env.CLERK_AUTHORIZED_PARTIES.length === 0) (env.NODE_ENV === 'production' ? problems : notes).push('CLERK_AUTHORIZED_PARTIES is empty: any frontend origin could obtain accepted tokens');
      else if (env.NODE_ENV === 'production' && env.CLERK_AUTHORIZED_PARTIES.some((origin) => !origin.startsWith('https://'))) notes.push('some authorized parties are not https');
      if (!env.CLERK_WEBHOOK_SECRET) notes.push('CLERK_WEBHOOK_SECRET is not set: /webhooks/clerk answers 503 and users sync only on first request');
      else if (!/^whsec_\S{8,}$/.test(env.CLERK_WEBHOOK_SECRET)) problems.push('CLERK_WEBHOOK_SECRET must start with whsec_');
      if (problems.length > 0) return Promise.resolve(fail(problems.join('; ')));
      return Promise.resolve(notes.length > 0 ? warn(notes.join('; ')) : pass('JWT key parses, authorized parties and webhook secret are set'));
    }),
    withEnv('vercel (custom domains)', async (env) => {
      if (!env.VERCEL_API_TOKEN || !env.VERCEL_PROJECT_ID) {
        return skip(env.NODE_ENV === 'production' ? 'Vercel is not configured: custom domains are disabled in production (set VERCEL_API_TOKEN and VERCEL_PROJECT_ID)' : 'Vercel is not configured: custom domains use the development adapter (verify marks a domain active)');
      }
      const base = 'https://api.vercel.com';
      const team = env.VERCEL_TEAM_ID ? `teamId=${encodeURIComponent(env.VERCEL_TEAM_ID)}` : '';
      const get = (path: string, extra?: string) => {
        const query = [extra, team].filter(Boolean).join('&');
        return deps.fetch(`${base}${path}${query ? `?${query}` : ''}`, { headers: { authorization: `Bearer ${env.VERCEL_API_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
      };
      const project = encodeURIComponent(env.VERCEL_PROJECT_ID);
      try {
        const user = await get('/v2/user');
        if (user.status === 401) return fail(`Vercel rejected the API token (HTTP ${user.status})`);
        // A token scoped to one project cannot read the account or the team (403/404); the plan is then unknown, not an error.
        if (!user.ok && user.status !== 403 && user.status !== 404) return fail(`unexpected answer from Vercel (HTTP ${user.status})`);
        let plan = user.ok ? (((await user.json()) as { user?: { billing?: { plan?: string } } }).user?.billing?.plan ?? '').toLowerCase() : '';

        if (env.VERCEL_TEAM_ID) {
          const teamReply = await deps.fetch(`${base}/v2/teams/${encodeURIComponent(env.VERCEL_TEAM_ID)}`, { headers: { authorization: `Bearer ${env.VERCEL_API_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
          if (teamReply.ok) plan = (((await teamReply.json()) as { billing?: { plan?: string } }).billing?.plan ?? plan).toLowerCase();
        }

        const projectReply = await get(`/v9/projects/${project}`);
        if (projectReply.status === 404 || projectReply.status === 403) return fail(`project ${env.VERCEL_PROJECT_ID} was not found or the token cannot access it (HTTP ${projectReply.status})`);
        if (!projectReply.ok) return fail(`unexpected answer from Vercel for the project (HTTP ${projectReply.status})`);

        const domainsReply = await get(`/v9/projects/${project}/domains`, 'limit=100');
        if (!domainsReply.ok) return fail(`cannot list the project's domains (HTTP ${domainsReply.status})`);
        const listing = (await domainsReply.json()) as { domains?: unknown[]; pagination?: { next?: number | null } };
        const count = `${listing.domains?.length ?? 0}${listing.pagination?.next ? '+' : ''}`;

        if (plan === 'hobby') {
          return warn(`token and project are fine (${count} domain(s) configured), but the Vercel plan is Hobby: it is for non-commercial use and limits domains per project; use Pro for a production storefront`);
        }
        return pass(`token valid, project reachable, ${count} domain(s) configured${plan ? ` (plan: ${plan})` : ''}`);
      } catch (error) {
        return fail(`cannot reach Vercel: ${message(error)}`);
      }
    }),
    withEnv('evolution (WhatsApp)', async (env) => {
      if (!env.EVOLUTION_API_URL || !env.EVOLUTION_API_KEY) return skip('Evolution API is not configured: WhatsApp channels are disabled');
      try {
        const base = env.EVOLUTION_API_URL.replace(/\/+$/, '');
        // Behind a gatekeeper the project key cannot list instances: asking for one that does not exist proves the key (404 = accepted)
        const response = env.EVOLUTION_INSTANCE_PREFIX
          ? await deps.fetch(`${base}/gatekeeper/instances/${env.EVOLUTION_INSTANCE_PREFIX}doctor-probe/connect`, { headers: { 'X-Project-Key': env.EVOLUTION_API_KEY }, signal: AbortSignal.timeout(10_000) })
          : await deps.fetch(`${base}/instance/fetchInstances`, { headers: { apikey: env.EVOLUTION_API_KEY }, signal: AbortSignal.timeout(10_000) });
        if (response.ok || (env.EVOLUTION_INSTANCE_PREFIX && response.status === 404)) return pass(env.EVOLUTION_INSTANCE_PREFIX ? `gatekeeper reachable, project key accepted (instances ${env.EVOLUTION_INSTANCE_PREFIX}*)` : 'instances endpoint reachable');
        return fail(response.status === 401 || response.status === 403 ? `the API key was rejected (HTTP ${response.status})` : `unexpected answer (HTTP ${response.status})`);
      } catch (error) {
        return fail(`cannot reach Evolution: ${message(error)}`);
      }
    }),
    withEnv('e-mail providers', async (env) => {
      const configs = buildSmtpConfigs(env);
      if (configs.length === 0) return warn('no provider configured: invitations and notifications cannot be e-mailed');
      const good: string[] = [];
      const bad: string[] = [];
      for (const config of configs) {
        try {
          await deps.smtpVerify(config);
          good.push(config.name);
        } catch (error) {
          bad.push(`${config.name}: ${message(error)}`);
        }
      }
      if (bad.length === 0) return pass(`verified: ${good.join(', ')}`);
      return good.length > 0 ? warn(`working: ${good.join(', ')}; failing: ${bad.join('; ')}`) : fail(bad.join('; '));
    }),
    withEnv('supabase storage', async (env) => {
      const provider = resolveStorageProvider(env);
      if (provider === 'none') return skip('no image storage configured: uploads answer 503 (set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY)');
      if (provider === 'local') return warn(`STORAGE_PROVIDER=local writes images to ${env.STORAGE_LOCAL_DIR}: development only`);
      const url = `${env.SUPABASE_URL}/storage/v1/bucket/${encodeURIComponent(env.STORAGE_BUCKET)}`;
      try {
        const response = await deps.fetch(url, { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY!, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY!}` }, signal: AbortSignal.timeout(10_000) });
        if (response.status === 401 || response.status === 403) return fail(`Supabase rejected the service role key (HTTP ${response.status})`);
        if (response.status === 400 || response.status === 404) return fail(`bucket "${env.STORAGE_BUCKET}" does not exist: create it (public)`);
        if (!response.ok) return fail(`unexpected answer from Supabase Storage (HTTP ${response.status})`);
        const bucket = (await response.json()) as { public?: boolean; file_size_limit?: number | null; allowed_mime_types?: string[] | null };
        if (bucket.public !== true) return fail(`bucket "${env.STORAGE_BUCKET}" is not public: uploaded images would not load on storefronts`);
        // A signed upload URL fixes the object path but not its size or type: the bucket is what enforces them
        const problems: string[] = [];
        if (!bucket.allowed_mime_types || bucket.allowed_mime_types.length === 0) problems.push('no allowed_mime_types: any file type could be uploaded with a signed URL');
        else if (bucket.allowed_mime_types.some((type) => !/^image\/(jpeg|png|webp|avif)$/.test(type))) {
          problems.push(`allowed_mime_types includes ${bucket.allowed_mime_types.filter((type) => !/^image\/(jpeg|png|webp|avif)$/.test(type)).join(', ')} (the API accepts jpeg, png, webp, avif only; never svg)`);
        }
        if (bucket.allowed_mime_types && bucket.allowed_mime_types.length > 0) {
          const missing = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'].filter((type) => !bucket.allowed_mime_types!.includes(type));
          if (missing.length > 0) problems.push(`allowed_mime_types lacks ${missing.join(', ')}: those uploads would be refused by the storage (run pnpm storage:setup)`);
        }
        if (!bucket.file_size_limit) problems.push('no file_size_limit: the size is only checked when the ticket is requested');
        else if (bucket.file_size_limit > env.UPLOAD_MAX_BYTES) problems.push(`file_size_limit (${bucket.file_size_limit}) is above UPLOAD_MAX_BYTES (${env.UPLOAD_MAX_BYTES})`);
        return problems.length > 0 ? warn(`bucket "${env.STORAGE_BUCKET}" is public, but ${problems.join('; ')}`) : pass(`bucket "${env.STORAGE_BUCKET}" is public, limited to ${bucket.file_size_limit} bytes and image types`);
      } catch (error) {
        return fail(`cannot reach Supabase Storage: ${message(error)}`);
      }
    }),
    withEnv('public urls', async (env) => {
      const production = env.NODE_ENV === 'production';
      const problems: string[] = [];
      const notes: string[] = [];
      const hosts = new Set<string>();
      const urlVar = (name: 'PUBLIC_API_URL' | 'APP_URL') => {
        const raw = deps.source[name];
        if (!raw) return;
        if (raw.endsWith('/')) (production ? problems : notes).push(`${name} has a trailing slash`);
        try {
          const url = new URL(raw);
          if (url.protocol !== 'https:' && !LOOPBACK.test(url.hostname)) (production ? problems : notes).push(`${name} is not https`);
          hosts.add(url.hostname);
        } catch {
          problems.push(`${name} is not a valid URL`);
        }
      };
      urlVar('PUBLIC_API_URL');
      urlVar('APP_URL');
      if (production && !deps.source.PUBLIC_API_URL) problems.push('PUBLIC_API_URL is not set: webhook URLs shown to tenants cannot be built');
      for (const name of ['PLATFORM_DOMAIN'] as const) {
        const value = deps.source[name]?.trim();
        if (!value) continue;
        if (/[/:?#@*\s]/.test(value)) problems.push(`${name} must be a bare host name (no scheme, port, path, wildcard or spaces)`);
        else hosts.add(value.toLowerCase());
      }
      for (const host of hosts) {
        if (LOOPBACK.test(host)) continue;
        try {
          if ((await deps.resolveHost(host)).length === 0) throw new Error('no records');
        } catch {
          (production ? problems : notes).push(`${host} does not resolve in DNS`);
        }
      }
      if (problems.length > 0) return fail(problems.join('; '));
      if (notes.length > 0) return warn(notes.join('; '));
      return hosts.size > 0 ? pass(`${[...hosts].join(', ')}: https, no trailing slash, resolves`) : skip('no public URL is configured');
    }),
    withEnv('mcp server', async (env) => {
      if (env.MCP_ENABLED !== 'true') {
        return skip('MCP_ENABLED is not true: /mcp and /.well-known/oauth-protected-resource/mcp answer 404 and AI clients cannot connect. Set MCP_ENABLED=true, MCP_RESOURCE_URL and CLERK_PUBLISHABLE_KEY to offer the authenticated MCP server.');
      }
      const production = env.NODE_ENV === 'production';
      let resource: ReturnType<typeof parseMcpResourceUrl>;
      let authorizationServer: string;
      try {
        resource = parseMcpResourceUrl(env.MCP_RESOURCE_URL ?? '', { production });
        authorizationServer = clerkFrontendApiUrl(env.CLERK_PUBLISHABLE_KEY ?? '');
      } catch (error) {
        return fail(message(error));
      }
      const hints = [
        `Clerk Dashboard > Agents > MCP servers > add this exact URL: ${resource.url}`,
        'In that MCP server: turn "Include Audience" ON (tokens then carry aud = the URL above; the API rejects tokens without it), and clients must send the "resource" parameter (current MCP clients do).',
        'Set the OAuth refresh-token grace period to 30 seconds (Clerk Dashboard > OAuth settings).',
        `The URL must be public HTTPS (Claude connectors and the Dashboard checks call it from the internet). Route ${resource.origin}/mcp and ${resource.metadataUrl} to this API unmodified and keep the Host header.`,
        'Each company\'s owner must enable "AI access" in the dashboard (default off); until then every tool except whoami and list_tenants refuses to run.',
      ];
      const problems: string[] = [];
      if (production && env.TRUST_PROXY_HOPS === 0) problems.push('TRUST_PROXY_HOPS is 0: behind a proxy the Host and client IP the API sees are the proxy\'s, so requests may be refused as misdirected');
      if (env.PUBLIC_API_URL && new URL(env.PUBLIC_API_URL).host !== resource.host) problems.push(`MCP_RESOURCE_URL is on ${resource.host} but PUBLIC_API_URL is ${new URL(env.PUBLIC_API_URL).host}: check it is the address clients really use`);
      if (!LOOPBACK.test(new URL(resource.origin).hostname)) {
        try {
          if ((await deps.resolveHost(new URL(resource.origin).hostname)).length === 0) throw new Error('no records');
        } catch {
          problems.push(`${resource.host} does not resolve in DNS`);
        }
      }
      try {
        const response = await deps.fetch(`${authorizationServer}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) problems.push(`Clerk's authorization server answered HTTP ${response.status} for its OAuth metadata: is the publishable key of this instance, and are OAuth applications enabled?`);
        else if (!(await response.json() as { registration_endpoint?: string }).registration_endpoint) problems.push('Clerk\'s OAuth metadata has no registration_endpoint: enable dynamic client registration for MCP clients in the Dashboard');
      } catch (error) {
        problems.push(`cannot reach Clerk's authorization server: ${message(error)}`);
      }
      const detail = `enabled at ${resource.url}; tokens come from ${authorizationServer}`;
      return problems.length > 0 ? { status: 'WARN', detail: `${detail}; ${problems.join('; ')}`, hints } : { status: 'PASS', detail, hints };
    }),
    withEnv('llm', async (env) => {
      if (!env.LLM_API_KEY) return skip('LLM_API_KEY is not set: agents and design suggestions are disabled');
      if (!options.llm) return skip('not run (a real model call costs money): pass --llm to test it');
      const started = Date.now();
      try {
        const response = await new OpenAiCompatibleProvider({ apiKey: env.LLM_API_KEY, baseUrl: env.LLM_API_URL, defaultModel: env.LLM_MODEL, fetch: deps.fetch, timeoutMs: 30_000 }).complete({
          model: null,
          temperature: 0,
          tools: [],
          messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        });
        return pass(`${env.LLM_MODEL} answered in ${Date.now() - started} ms (${(response.text ?? '').trim().slice(0, 20) || 'empty reply'})`);
      } catch (error) {
        return fail(`the model call failed: ${message(error)}`);
      }
    }),
  ];

  return { checks, close: (): Promise<unknown> => (session ? session.then((connection) => connection.close()).catch(() => undefined) : Promise.resolve()) };
}
