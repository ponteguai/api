import { z } from 'zod';
import { clerkFrontendApiUrl, parseMcpResourceUrl } from '../../../modules/mcp/domain/resource';
import { buildSmtpConfigs } from '../email/provider-config';

const masterKey = z
  .string()
  .min(1, 'MASTER_KEY is required')
  .refine((value) => Buffer.from(value, 'base64').length === 32, 'MASTER_KEY must be 32 bytes encoded as base64');

/** Vercel AI Gateway: OpenAI-compatible, models are addressed as `provider/model`. */
const AI_GATEWAY_HOST = 'ai-gateway.vercel.sh';

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_URL: z.string().min(1),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    // The key encryption key: every secret's data key is wrapped by MASTER_KEY, which also derives the theme preview
    // signing key. Losing or changing it makes the stored secrets unreadable.
    MASTER_KEY: masterKey,
    MASTER_KEY_ID: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/)
      .default('local-1'),
    CLERK_SECRET_KEY: z.string().min(1, 'CLERK_SECRET_KEY is required'),
    // PEM public key: verifies session tokens without a network call. `\n` escapes are accepted.
    CLERK_JWT_KEY: z
      .string()
      .optional()
      .transform((value) => (value ? value.replace(/\\n/g, '\n') : undefined)),
    // Frontend origins allowed to obtain session tokens (the token's `azp` claim), comma separated.
    CLERK_AUTHORIZED_PARTIES: z
      .string()
      .optional()
      .transform((value) =>
        (value ?? '')
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    CLERK_WEBHOOK_SECRET: z.string().optional(),
    // Public base URL of this API (used to build the webhook URL shown to tenants), e.g. https://api.example.com
    PUBLIC_API_URL: z
      .string()
      .url()
      .optional()
      .transform((value) => value?.replace(/\/+$/, '')),
    // Domain the platform itself serves: stores live at <PLATFORM_DOMAIN>/<slug>; nothing under it is a store.
    PLATFORM_DOMAIN: z
      .string()
      .optional()
      .transform((value) => value?.trim().toLowerCase() || undefined),
    // Custom domains through the Vercel project that hosts the storefront (Vercel issues and renews the certificates).
    // VERCEL_API_TOKEN and VERCEL_PROJECT_ID go together; without them custom domains use the development adapter
    // (refused in production). VERCEL_TEAM_ID is optional (team projects).
    VERCEL_API_TOKEN: z.string().min(1).optional(),
    VERCEL_PROJECT_ID: z.string().min(1).max(100).optional(),
    VERCEL_TEAM_ID: z.string().min(1).max(100).optional(),
    // Shared secret (min 32 chars) a trusted server-side frontend (the storefront on Vercel) sends as X-Frontend-Token
    // so the API rate limits per visitor IP (X-Client-Ip) instead of per shared egress IP.
    FRONTEND_TRUST_TOKEN: z.string().min(32, 'FRONTEND_TRUST_TOKEN must have at least 32 characters').optional(),
    // Requests per minute that ALL trusted-frontend calls without a visitor IP (X-Client-Ip) share on the public read endpoints.
    FRONTEND_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(100).max(1_000_000).default(6000),
    // Number of reverse proxies in front of the API (for the client IP used by rate limiting).
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
    // Shared rate limiting (and readiness checks). Without it limits are per process: fine for one instance only.
    // Use rediss:// for TLS.
    REDIS_URL: z
      .string()
      .refine((value) => /^rediss?:\/\/\S+$/.test(value), 'must be a redis:// or rediss:// URL')
      .optional(),
    REDIS_KEY_PREFIX: z.string().regex(/^[A-Za-z0-9:_-]{0,40}$/, 'at most 40 characters: letters, digits, : _ -').default('ponteguai:'),
    REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
    REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(50).max(10_000).default(500),
    // --- Observability ---
    // Structured JSON logs (pretty-printed in development when pino-pretty is installed).
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    // Optional error tracking. Only unexpected 5xx exceptions and unhandled rejections are sent, scrubbed of secrets.
    SENTRY_DSN: z.string().url().optional(),
    SENTRY_ENVIRONMENT: z.string().min(1).max(64).optional(),
    SENTRY_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
    // GET /health/ready: how long each dependency check may take.
    HEALTH_CHECK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
    // On SIGTERM: stop accepting, drain in-flight requests, stop the AI worker, close the pool; hard exit after this.
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
    // WhatsApp through an Evolution API deployment (Baileys or the official Cloud API). Both or none.
    EVOLUTION_API_URL: z.string().url().optional(),
    EVOLUTION_API_KEY: z.string().optional(),
    // A shared Evolution behind a gatekeeper (project keys): EVOLUTION_API_KEY is then the project key and every instance
    // must start with this prefix, e.g. `ponteguai-`. Unset when the API holds Evolution's own global key.
    EVOLUTION_INSTANCE_PREFIX: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,30}-$/, 'lowercase letters, digits, - or _, ending with a hyphen, e.g. ponteguai-')
      .optional(),
    // Language model for the WhatsApp agents: an OpenAI-compatible chat completions endpoint, by default the Vercel
    // AI Gateway (https://ai-gateway.vercel.sh/v1, model ids are `provider/model`). Without a key, agents stay silent.
    LLM_API_KEY: z.string().optional(),
    LLM_API_URL: z.string().url().default('https://ai-gateway.vercel.sh/v1'),
    LLM_MODEL: z.string().min(1).default('openai/gpt-4o-mini'),
    // Another provider directly (Gemini, Google AI Studio key): LLM_API_URL=https://generativelanguage.googleapis.com/v1beta/openai, LLM_MODEL=gemini-2.5-flash
    // How long the agent waits for a customer's follow-up messages before answering.
    AI_DEBOUNCE_MS: z.coerce.number().int().min(0).max(30_000).default(1500),
    // Durable AI queue worker (Postgres). 0 disables the worker in this process (e.g. API-only replicas).
    AI_WORKER_CONCURRENCY: z.coerce.number().int().min(0).max(32).default(2),
    // Base poll interval (each wait is jittered to 50-150% of it).
    AI_WORKER_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
    // Attempts per job (the first included) before it is buried as dead and the staff alerted.
    AI_JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    // A running job whose lock is older than this is considered abandoned (the worker refreshes it while it runs).
    AI_JOB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
    // Retry delay: base * 2^(attempt-1), capped, with jitter.
    AI_JOB_BACKOFF_BASE_MS: z.coerce.number().int().min(100).max(600_000).default(5_000),
    AI_JOB_BACKOFF_MAX_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(600_000),
    // Platform alerts by e-mail (comma separated; empty = no alerts): the health monitor checks the platform every
    // HEALTH_MONITOR_INTERVAL_SECONDS and writes when something stays wrong (AI queue backed up, AI jobs dead, an
    // integration failing, the MCP server unreachable) and again when it recovers. ALERT_QUEUE_BACKLOG_SECONDS is how long
    // a due AI job may wait before the queue counts as backed up; a problem that lasts is repeated every ALERT_REMINDER_HOURS.
    PLATFORM_ALERT_EMAILS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        const emails = (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
        if (emails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
          ctx.addIssue({ code: 'custom', message: 'PLATFORM_ALERT_EMAILS must be a comma separated list of e-mail addresses' });
          return z.NEVER;
        }
        return emails;
      }),
    HEALTH_MONITOR_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(3_600).default(300),
    ALERT_QUEUE_BACKLOG_SECONDS: z.coerce.number().int().min(60).max(3_600).default(300),
    ALERT_REMINDER_HOURS: z.coerce.number().int().min(1).max(168).default(6),
    // WhatsApp reminders to buyers of unpaid orders (only for stores that turned them on, and only when WhatsApp is configured):
    // the job looks for due reminders every PAYMENT_REMINDER_INTERVAL_SECONDS. It always runs; each store opts in with notifyBuyersWhatsappOnUnpaid.
    PAYMENT_REMINDER_INTERVAL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
    // Review requests to buyers after delivery (by e-mail and WhatsApp, only for stores that turned them on): the job looks for
    // due requests every REVIEW_REQUEST_INTERVAL_SECONDS. It always runs; each store opts in per channel.
    REVIEW_REQUEST_INTERVAL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(900),
    // Transactional e-mail. Providers are tried in EMAIL_PROVIDERS order (default: brevo, mailjet, resend, sendpulse, smtp);
    // those without credentials are skipped.
    EMAIL_FROM: z.string().email().optional(),
    EMAIL_FROM_NAME: z.string().min(1).max(100).default('Ponteguai'),
    SUPPORT_EMAIL: z.string().email().optional(),
    // Base URL of the dashboard, used for links in e-mails (e.g. /invite?token=...).
    APP_URL: z
      .string()
      .url()
      .optional()
      .transform((value) => value?.replace(/\/+$/, '')),
    EMAIL_PROVIDERS: z.string().optional(),
    BREVO_SMTP_HOST: z.string().optional(),
    BREVO_SMTP_PORT: z.string().optional(),
    BREVO_SMTP_USER: z.string().optional(),
    BREVO_SMTP_PASS: z.string().optional(),
    MAILJET_SMTP_HOST: z.string().optional(),
    MAILJET_SMTP_PORT: z.string().optional(),
    MAILJET_API_KEY: z.string().optional(),
    MAILJET_SECRET_KEY: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),
    SENDPULSE_SMTP_HOST: z.string().optional(),
    SENDPULSE_SMTP_PORT: z.string().optional(),
    SENDPULSE_SMTP_USER: z.string().optional(),
    SENDPULSE_SMTP_PASS: z.string().optional(),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.string().optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_SECURE: z.enum(['true', 'false']).optional(),
    // Platform billing through Stripe: leave STRIPE_SECRET_KEY unset to run without plans or limits.
    STRIPE_SECRET_KEY: z.string().min(1).optional(),
    // Signing secret of the webhook endpoint POST /webhooks/stripe (whsec_...)
    STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
    // Image uploads. Default: `supabase` when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set, otherwise `none`
    // (the upload endpoint answers 503). `local` writes to STORAGE_LOCAL_DIR and is refused in production.
    STORAGE_PROVIDER: z.enum(['none', 'local', 'supabase']).optional(),
    SUPABASE_URL: z
      .string()
      .url()
      .optional()
      .transform((value) => value?.replace(/\/+$/, '')),
    // Server-side only (it bypasses Supabase RLS): never sent to browsers or logged.
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),
    STORAGE_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,62}$/, 'a bucket name: lowercase letters, digits, dot, underscore, hyphen').default('ponteguai-public'),
    STORAGE_LOCAL_DIR: z.string().min(1).max(200).default('.uploads'),
    // Largest accepted image, in bytes (default 5 MB).
    UPLOAD_MAX_BYTES: z.coerce.number().int().min(10_000).max(25 * 1024 * 1024).default(5 * 1024 * 1024),
    // Upload tickets each store may request per minute.
    UPLOADS_PER_STORE_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(30),
    // Serves GET /v1/openapi.json (the authenticated API contract). Default: on outside production, off in production.
    ENABLE_ADMIN_OPENAPI: z.enum(['true', 'false']).optional(),
    // Shared secrets of carrier webhooks, per carrier code: {"<code>": {"<name>": "<secret>"}} (what each gateway's parseWebhook reads).
    CARRIER_WEBHOOK_SECRETS: z
      .string()
      .optional()
      .transform((value, ctx): Record<string, Record<string, string>> => {
        if (!value) return {};
        try {
          return z.record(z.string(), z.record(z.string(), z.string().min(8))).parse(JSON.parse(value));
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be JSON like {"<carrier code>":{"<name>":"<secret of 8+ characters>"}}' });
          return z.NEVER;
        }
      }),
    // How often carriers that can be polled are polled (0 = never). Only matters once such an integration is registered.
    CARRIER_SYNC_INTERVAL_MS: z.coerce.number().int().min(0).max(86_400_000).default(300_000),
    CARRIER_SYNC_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
    // How long `pnpm audit:purge` keeps audit entries when run without --older-than-days. Nothing in the API deletes them.
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(730),
    // Authenticated MCP server (AI clients such as Claude, Cursor or VS Code, signed in through Clerk OAuth). Global kill
    // switch: when not `true`, /mcp and /.well-known/oauth-protected-resource/mcp answer 404. Each company also has to opt in.
    MCP_ENABLED: z.enum(['true', 'false']).default('false'),
    // The public URL clients enter (https in production), ending in /mcp. It is the audience every token must carry and the
    // host every request must be addressed to, so it must be exactly what the outside world uses.
    MCP_RESOURCE_URL: z.string().optional(),
    // Identifies the Clerk instance (and so its OAuth authorization server) the MCP tokens come from.
    CLERK_PUBLISHABLE_KEY: z.string().optional(),
    // Longest a single MCP request may take before it is answered with a 504.
    MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
    // The platform admin health page (GET /v1/admin/health) asks the public MCP server (compose service `mcp`) whether it is
    // up through this internal URL. `off` skips the check (deployments without that server).
    MCP_HEALTH_URL: z.union([z.literal('off'), z.string().url()]).default('http://mcp:3100/health'),
  })
  .superRefine((env, ctx) => {
    if (env.MCP_ENABLED !== 'true') return;
    for (const name of ['MCP_RESOURCE_URL', 'CLERK_PUBLISHABLE_KEY'] as const) {
      if (!env[name]) ctx.addIssue({ code: 'custom', path: [name], message: `${name} is required when MCP_ENABLED=true` });
    }
    if (env.MCP_RESOURCE_URL) {
      try {
        parseMcpResourceUrl(env.MCP_RESOURCE_URL, { production: env.NODE_ENV === 'production' });
      } catch (error) {
        ctx.addIssue({ code: 'custom', path: ['MCP_RESOURCE_URL'], message: error instanceof Error ? error.message : 'invalid URL' });
      }
    }
    if (env.CLERK_PUBLISHABLE_KEY) {
      try {
        clerkFrontendApiUrl(env.CLERK_PUBLISHABLE_KEY);
      } catch (error) {
        ctx.addIssue({ code: 'custom', path: ['CLERK_PUBLISHABLE_KEY'], message: error instanceof Error ? error.message : 'invalid key' });
      }
    }
  })
  .superRefine((env, ctx) => {
    if (!env.STRIPE_SECRET_KEY) return;
    for (const name of ['STRIPE_WEBHOOK_SECRET', 'APP_URL'] as const) {
      if (!env[name]) ctx.addIssue({ code: 'custom', path: [name], message: `${name} is required when STRIPE_SECRET_KEY is set` });
    }
  })
  .superRefine((env, ctx) => {
    try {
      if (buildSmtpConfigs(env).length > 0 && !env.EMAIL_FROM) {
        ctx.addIssue({ code: 'custom', path: ['EMAIL_FROM'], message: 'EMAIL_FROM is required when an e-mail provider is configured' });
      }
    } catch (error) {
      ctx.addIssue({ code: 'custom', path: ['EMAIL_PROVIDERS'], message: error instanceof Error ? error.message : 'invalid e-mail settings' });
    }
  })
  .superRefine((env, ctx) => {
    // The Gateway routes by `provider/model`: a bare `gpt-4o-mini` would only fail later, at the first customer message
    let host: string;
    try {
      host = new URL(env.LLM_API_URL).hostname;
    } catch {
      return;
    }
    if (host !== AI_GATEWAY_HOST) return;
    const model = env.LLM_MODEL;
    if (!model.includes('/')) {
      ctx.addIssue({ code: 'custom', path: ['LLM_MODEL'], message: 'LLM_MODEL must be a Vercel AI Gateway model id: provider/model, e.g. openai/gpt-4o-mini' });
    }
  })
  .superRefine((env, ctx) => {
    const provider = resolveStorageProvider(env);
    if (provider === 'supabase') {
      for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'] as const) {
        if (!env[name]) ctx.addIssue({ code: 'custom', path: [name], message: `${name} is required when STORAGE_PROVIDER=supabase` });
      }
    }
    if (provider === 'local' && env.NODE_ENV === 'production') {
      ctx.addIssue({ code: 'custom', path: ['STORAGE_PROVIDER'], message: 'STORAGE_PROVIDER=local is for development only: use supabase in production' });
    }
  })
  .refine((env) => Boolean(env.EVOLUTION_API_URL) === Boolean(env.EVOLUTION_API_KEY), {
    message: 'EVOLUTION_API_URL and EVOLUTION_API_KEY must be set together',
    path: ['EVOLUTION_API_URL'],
  })
  .refine((env) => !env.EVOLUTION_INSTANCE_PREFIX || Boolean(env.EVOLUTION_API_URL), {
    message: 'EVOLUTION_INSTANCE_PREFIX needs EVOLUTION_API_URL and EVOLUTION_API_KEY',
    path: ['EVOLUTION_INSTANCE_PREFIX'],
  })
  .superRefine((env, ctx) => {
    if (Boolean(env.VERCEL_API_TOKEN) !== Boolean(env.VERCEL_PROJECT_ID)) {
      ctx.addIssue({ code: 'custom', path: ['VERCEL_API_TOKEN'], message: 'VERCEL_API_TOKEN and VERCEL_PROJECT_ID must be set together' });
    } else if (!env.VERCEL_API_TOKEN && env.VERCEL_TEAM_ID) {
      ctx.addIssue({ code: 'custom', path: ['VERCEL_TEAM_ID'], message: 'VERCEL_TEAM_ID needs VERCEL_API_TOKEN and VERCEL_PROJECT_ID' });
    }
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.CLERK_AUTHORIZED_PARTIES.length === 0), {
    message: 'CLERK_AUTHORIZED_PARTIES is required in production',
    path: ['CLERK_AUTHORIZED_PARTIES'],
  });

export type Env = z.infer<typeof schema>;

export type StorageProviderName = 'none' | 'local' | 'supabase';

/** Explicit STORAGE_PROVIDER, else `supabase` when it is fully configured, else `none`. */
export function resolveStorageProvider(env: Pick<Env, 'STORAGE_PROVIDER' | 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>): StorageProviderName {
  if (env.STORAGE_PROVIDER) return env.STORAGE_PROVIDER;
  return env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? 'supabase' : 'none';
}

export function adminOpenApiEnabled(env: Pick<Env, 'ENABLE_ADMIN_OPENAPI' | 'NODE_ENV'>): boolean {
  return env.ENABLE_ADMIN_OPENAPI ? env.ENABLE_ADMIN_OPENAPI === 'true' : env.NODE_ENV !== 'production';
}

export const ENV = Symbol('ENV');

/** Variables that no longer do anything: still accepted (never fail a boot because of them) but reported once each. */
export function deprecatedEnvWarnings(source: NodeJS.ProcessEnv = process.env): string[] {
  const isSet = (name: string) => (source[name] ?? '') !== '';
  const warnings: string[] = [];
  const plans = ['BILLING_PLANS', 'BILLING_TRIAL_DAYS'].filter(isSet);
  if (plans.length > 0) {
    warnings.push(
      `${plans.join(' and ')} ignored: plans now live in the database and are managed through /v1/admin/billing/plans (platform admin); run "pnpm run billing:import-plans -- --file plans.json" once to load an old BILLING_PLANS value`,
    );
  }
  if (isSet('PLATFORM_ADMIN_USER_IDS')) {
    warnings.push('PLATFORM_ADMIN_USER_IDS ignored: set publicMetadata.role = admin on the Clerk user (Clerk Dashboard > Users > Public metadata)');
  }
  const design = ['DESIGN_LLM_MODEL', 'DESIGN_AI_PER_HOUR'].filter(isSet);
  if (design.length > 0) {
    warnings.push(`${design.join(' and ')} ignored: the AI design generation was removed (owners build a custom frontend with their own AI tool through the public MCP server)`);
  }
  const release = ['APP_VERSION', 'GIT_SHA'].filter(isSet);
  if (release.length > 0) {
    warnings.push(`${release.join(' and ')} ignored: the release shown in logs, Sentry and the MCP server info is the version of package.json`);
  }
  const kms = ['KEK_PROVIDER', 'AWS_KMS_KEY_ID', 'AWS_KMS_PREVIOUS_KEY_IDS', 'AWS_REGION', 'ALLOW_LOCAL_KEK'].filter(isSet);
  if (kms.length > 0) {
    warnings.push(`${kms.join(', ')} ignored: AWS KMS is not supported; secrets are wrapped with MASTER_KEY (keep it backed up and unchanged)`);
  }
  const overrides = ['VERCEL_API_URL', 'CLERK_API_URL', 'STRIPE_API_BASE_URL'].filter(isSet);
  if (overrides.length > 0) {
    warnings.push(`${overrides.join(', ')} ignored: Vercel, Clerk and Stripe are always called at their own API addresses`);
  }
  if (isSet('STORAGE_PUBLIC_BASE_URL')) {
    warnings.push('STORAGE_PUBLIC_BASE_URL ignored: public image URLs are always the Supabase bucket URL');
  }
  if (isSet('METRICS_TOKEN')) {
    warnings.push('METRICS_TOKEN ignored: GET /metrics no longer exists');
  }
  return warnings;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // `NAME=` in a .env file means "not set"
  const present = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    const details = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment: ${details}`);
  }
  return result.data;
}
