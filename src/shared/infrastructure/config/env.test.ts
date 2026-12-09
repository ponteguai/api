import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { adminOpenApiEnabled, deprecatedEnvWarnings, loadEnv, resolveStorageProvider } from './env';
import { productionWarnings } from './startup-checks';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  MASTER_KEY: randomBytes(32).toString('base64'),
  CLERK_SECRET_KEY: 'sk_test_x',
};

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv({ ...base });
    assert.equal(env.PORT, 3001);
    assert.equal(env.NODE_ENV, 'development');
    assert.deepEqual(env.CLERK_AUTHORIZED_PARTIES, []);
    assert.equal(env.CLERK_JWT_KEY, undefined);
  });

  it('rejects a master key that is not 32 bytes', () => {
    assert.throws(() => loadEnv({ ...base, MASTER_KEY: randomBytes(16).toString('base64') }), /MASTER_KEY/);
    assert.throws(() => loadEnv({ ...base, MASTER_KEY: '' }), /MASTER_KEY/);
  });

  it('requires the Clerk secret key', () => {
    assert.throws(() => loadEnv({ ...base, CLERK_SECRET_KEY: undefined }), /CLERK_SECRET_KEY/);
  });

  it('parses Clerk options', () => {
    const env = loadEnv({
      ...base,
      CLERK_AUTHORIZED_PARTIES: 'https://app.example.com, https://admin.example.com ,',
      CLERK_JWT_KEY: '-----BEGIN PUBLIC KEY-----\\nabc\\n-----END PUBLIC KEY-----',
    });
    assert.deepEqual(env.CLERK_AUTHORIZED_PARTIES, ['https://app.example.com', 'https://admin.example.com']);
    assert.ok(env.CLERK_JWT_KEY?.includes('\nabc\n'));
  });

  it('requires authorized parties in production', () => {
    const production = { ...base, NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true' };
    assert.throws(() => loadEnv(production), /CLERK_AUTHORIZED_PARTIES/);
    loadEnv({ ...production, CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' });
  });

  it('refuses to boot in production with the local KEK unless it is explicitly allowed', () => {
    const production = { ...base, NODE_ENV: 'production', CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' };
    assert.throws(() => loadEnv(production), /KEK_PROVIDER.*aws-kms/);
    assert.throws(() => loadEnv({ ...production, ALLOW_LOCAL_KEK: 'false' }), /KEK_PROVIDER/);
    assert.equal(loadEnv({ ...production, ALLOW_LOCAL_KEK: 'true' }).KEK_PROVIDER, 'local');
    assert.equal(loadEnv({ ...production, KEK_PROVIDER: 'aws-kms', AWS_KMS_KEY_ID: 'alias/ponteguai', AWS_REGION: 'sa-east-1' }).KEK_PROVIDER, 'aws-kms');
    assert.equal(loadEnv({ ...base }).KEK_PROVIDER, 'local');
  });

  it('validates the KMS settings', () => {
    const kms = { ...base, KEK_PROVIDER: 'aws-kms' };
    assert.throws(() => loadEnv(kms), /AWS_KMS_KEY_ID is required.*AWS_REGION is required/);
    assert.throws(() => loadEnv({ ...kms, AWS_KMS_KEY_ID: 'alias/x', AWS_REGION: 'moon' }), /AWS_REGION/);
    assert.throws(() => loadEnv({ ...kms, AWS_KMS_KEY_ID: 'bad key id', AWS_REGION: 'us-east-1' }), /AWS_KMS_KEY_ID/);
    const env = loadEnv({ ...kms, AWS_KMS_KEY_ID: 'alias/x', AWS_REGION: 'us-east-1', AWS_KMS_PREVIOUS_KEY_IDS: 'alias/old, arn:aws:kms:us-east-1:1:key/2 ,' });
    assert.deepEqual(env.AWS_KMS_PREVIOUS_KEY_IDS, ['alias/old', 'arn:aws:kms:us-east-1:1:key/2']);
    assert.deepEqual(loadEnv({ ...base }).AWS_KMS_PREVIOUS_KEY_IDS, []);
  });

  it('keeps e-mail optional, but a configured provider needs a sender address', () => {
    const env = loadEnv({ ...base });
    assert.equal(env.EMAIL_FROM_NAME, 'Ponteguai');
    assert.equal(env.EMAIL_FROM, undefined);
    assert.throws(() => loadEnv({ ...base, RESEND_API_KEY: 're_123' }), /EMAIL_FROM/);
    assert.equal(loadEnv({ ...base, RESEND_API_KEY: 're_123', EMAIL_FROM: 'loja@example.com' }).RESEND_API_KEY, 're_123');
  });

  it('validates e-mail provider names, ports and the app URL', () => {
    const withProvider = { ...base, EMAIL_FROM: 'a@example.com', BREVO_SMTP_USER: 'u', BREVO_SMTP_PASS: 'p' };
    assert.throws(() => loadEnv({ ...withProvider, EMAIL_PROVIDERS: 'brevo,sendgrid' }), /sendgrid/);
    assert.throws(() => loadEnv({ ...withProvider, BREVO_SMTP_PORT: 'abc' }), /BREVO_SMTP_PORT/);
    assert.throws(() => loadEnv({ ...base, EMAIL_FROM: 'not-an-email' }), /EMAIL_FROM/);
    assert.equal(loadEnv({ ...base, APP_URL: 'https://app.example.com/' }).APP_URL, 'https://app.example.com');
  });

  it('runs without billing by default and ignores the retired plan variables without failing', () => {
    const env = loadEnv({ ...base });
    assert.equal(env.STRIPE_SECRET_KEY, undefined);
    assert.doesNotThrow(() => loadEnv({ ...base, BILLING_PLANS: 'not json', BILLING_TRIAL_DAYS: '365' }));
    assert.equal('BILLING_PLANS' in loadEnv({ ...base, BILLING_PLANS: '[]' }), false);
  });

  it('warns once about the retired plan variables, naming only those that are set', () => {
    assert.deepEqual(deprecatedEnvWarnings({ ...base }), []);
    assert.deepEqual(deprecatedEnvWarnings({ ...base, BILLING_PLANS: '', BILLING_TRIAL_DAYS: '' }), [], 'empty means not set');
    const [warning, ...rest] = deprecatedEnvWarnings({ ...base, BILLING_PLANS: '[]', BILLING_TRIAL_DAYS: '7' });
    assert.equal(rest.length, 0);
    assert.match(warning!, /BILLING_PLANS and BILLING_TRIAL_DAYS ignored: .*billing:import-plans/);
    assert.match(deprecatedEnvWarnings({ ...base, BILLING_TRIAL_DAYS: '7' })[0]!, /^BILLING_TRIAL_DAYS ignored/);
  });

  it('warns once that PLATFORM_ADMIN_USER_IDS is ignored (the role is Clerk publicMetadata.role), and never fails because of it', () => {
    assert.deepEqual(deprecatedEnvWarnings({ ...base, PLATFORM_ADMIN_USER_IDS: '' }), []);
    const warnings = deprecatedEnvWarnings({ ...base, PLATFORM_ADMIN_USER_IDS: 'user_abc12345,not a valid id!' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^PLATFORM_ADMIN_USER_IDS ignored: set publicMetadata\.role = admin on the Clerk user/);
    assert.doesNotThrow(() => loadEnv({ ...base, PLATFORM_ADMIN_USER_IDS: 'not a valid id!' }));
    assert.equal('PLATFORM_ADMIN_USER_IDS' in loadEnv({ ...base, PLATFORM_ADMIN_USER_IDS: 'user_abc12345' }), false);
  });

  it('takes an optional CLERK_API_URL for the Backend API (a fake in tests), without a trailing slash and over https in production', () => {
    assert.equal(loadEnv({ ...base }).CLERK_API_URL, undefined);
    assert.equal(loadEnv({ ...base, CLERK_API_URL: 'http://127.0.0.1:4010/' }).CLERK_API_URL, 'http://127.0.0.1:4010');
    assert.throws(() => loadEnv({ ...base, CLERK_API_URL: 'not a url' }), /CLERK_API_URL/);
    const production = { ...base, NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true', CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' };
    assert.throws(() => loadEnv({ ...production, CLERK_API_URL: 'http://clerk.internal' }), /CLERK_API_URL must use https/);
    assert.equal(loadEnv({ ...production, CLERK_API_URL: 'https://clerk-proxy.example.com' }).CLERK_API_URL, 'https://clerk-proxy.example.com');
  });

  it('warns that APP_VERSION and GIT_SHA no longer set the release (it is the version of package.json)', () => {
    assert.match(deprecatedEnvWarnings({ ...base, APP_VERSION: '1.4.0', GIT_SHA: 'abc123' })[0]!, /^APP_VERSION and GIT_SHA ignored: .*package\.json/);
    assert.match(deprecatedEnvWarnings({ ...base, GIT_SHA: 'abc123' })[0]!, /^GIT_SHA ignored/);
    assert.equal('APP_VERSION' in loadEnv({ ...base, APP_VERSION: '1.4.0' }), false);
  });

  it('talks to the Vercel AI Gateway by default and wants provider/model ids there', () => {
    const defaults = loadEnv({ ...base });
    assert.equal(defaults.LLM_API_URL, 'https://ai-gateway.vercel.sh/v1');
    assert.equal(defaults.LLM_MODEL, 'openai/gpt-4o-mini');
    assert.equal(defaults.LLM_API_KEY, undefined);
    assert.equal(loadEnv({ ...base, LLM_API_KEY: 'llm' }).LLM_API_KEY, 'llm');

    assert.throws(() => loadEnv({ ...base, LLM_MODEL: 'gpt-4o-mini' }), /LLM_MODEL must be a Vercel AI Gateway model id/);
    assert.throws(() => loadEnv({ ...base, DESIGN_LLM_MODEL: 'gemini-2.5-flash' }), /DESIGN_LLM_MODEL must be a Vercel AI Gateway model id/);
    assert.equal(loadEnv({ ...base, DESIGN_LLM_MODEL: 'google/gemini-2.5-flash' }).DESIGN_LLM_MODEL, 'google/gemini-2.5-flash');
    // Any other OpenAI-compatible endpoint keeps its own model names
    const direct = loadEnv({ ...base, LLM_API_URL: 'https://generativelanguage.googleapis.com/v1beta/openai', LLM_MODEL: 'gemini-2.5-flash' });
    assert.equal(direct.LLM_MODEL, 'gemini-2.5-flash');
  });

  it('treats empty values as unset, so a copied .env.example works', () => {
    const env = loadEnv({ ...base, STRIPE_SECRET_KEY: '', EVOLUTION_API_URL: '', EVOLUTION_API_KEY: '', APP_URL: '' });
    assert.equal(env.STRIPE_SECRET_KEY, undefined);
  });

  it('requires the webhook secret and the app URL once Stripe is enabled (plans live in the database)', () => {
    const stripe = { ...base, STRIPE_SECRET_KEY: 'sk_test_123' };
    assert.throws(() => loadEnv(stripe), /STRIPE_WEBHOOK_SECRET.*APP_URL/);
    assert.throws(() => loadEnv({ ...stripe, STRIPE_WEBHOOK_SECRET: 'whsec_1' }), /APP_URL/);
    assert.doesNotThrow(() => loadEnv({ ...stripe, STRIPE_WEBHOOK_SECRET: 'whsec_1', APP_URL: 'https://app.example.com' }));
  });

  it('validates the Redis settings', () => {
    const env = loadEnv({ ...base });
    assert.equal(env.REDIS_URL, undefined);
    assert.deepEqual([env.REDIS_KEY_PREFIX, env.REDIS_CONNECT_TIMEOUT_MS, env.REDIS_COMMAND_TIMEOUT_MS], ['ponteguai:', 2000, 500]);
    assert.equal(loadEnv({ ...base, REDIS_URL: 'rediss://:pw@cache.example.com:6380/1' }).REDIS_URL, 'rediss://:pw@cache.example.com:6380/1');
    assert.throws(() => loadEnv({ ...base, REDIS_URL: 'http://cache.example.com' }), /REDIS_URL/);
    assert.throws(() => loadEnv({ ...base, REDIS_KEY_PREFIX: 'bad prefix!' }), /REDIS_KEY_PREFIX/);
    assert.throws(() => loadEnv({ ...base, REDIS_COMMAND_TIMEOUT_MS: '0' }), /REDIS_COMMAND_TIMEOUT_MS/);
  });

  it('configures image storage: none by default, supabase when fully configured, local only outside production', () => {
    const defaults = loadEnv({ ...base });
    assert.equal(resolveStorageProvider(defaults), 'none');
    assert.deepEqual([defaults.STORAGE_BUCKET, defaults.UPLOAD_MAX_BYTES, defaults.UPLOADS_PER_STORE_PER_MINUTE, defaults.STORAGE_LOCAL_DIR], ['ponteguai-public', 5 * 1024 * 1024, 30, '.uploads']);

    const supabase = { SUPABASE_URL: 'https://abc.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_0123456789abcdef' };
    const configured = loadEnv({ ...base, ...supabase, STORAGE_PUBLIC_BASE_URL: 'https://img.loja.com/' });
    assert.equal(resolveStorageProvider(configured), 'supabase');
    assert.equal(configured.SUPABASE_URL, 'https://abc.supabase.co', 'trailing slash removed');
    assert.equal(configured.STORAGE_PUBLIC_BASE_URL, 'https://img.loja.com');

    assert.throws(() => loadEnv({ ...base, STORAGE_PROVIDER: 'supabase' }), /SUPABASE_URL is required.*SUPABASE_SERVICE_ROLE_KEY is required|SUPABASE_URL/);
    assert.equal(resolveStorageProvider(loadEnv({ ...base, ...supabase, STORAGE_PROVIDER: 'none' })), 'none', 'explicit wins');
    assert.equal(resolveStorageProvider(loadEnv({ ...base, STORAGE_PROVIDER: 'local' })), 'local');
    assert.throws(() => loadEnv({ ...base, STORAGE_PROVIDER: 'local', NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true', CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' }), /STORAGE_PROVIDER=local is for development only/);
    assert.throws(() => loadEnv({ ...base, STORAGE_PROVIDER: 'ftp' }), /STORAGE_PROVIDER/);
    assert.throws(() => loadEnv({ ...base, SUPABASE_URL: 'not a url' }), /SUPABASE_URL/);
    assert.throws(() => loadEnv({ ...base, STORAGE_BUCKET: 'Bad Bucket!' }), /STORAGE_BUCKET/);
  });

  it('bounds the upload size and the per-store ticket rate', () => {
    assert.equal(loadEnv({ ...base, UPLOAD_MAX_BYTES: '1048576' }).UPLOAD_MAX_BYTES, 1_048_576);
    for (const bad of ['0', '5', String(26 * 1024 * 1024), 'lots']) assert.throws(() => loadEnv({ ...base, UPLOAD_MAX_BYTES: bad }), /UPLOAD_MAX_BYTES/, bad);
    assert.throws(() => loadEnv({ ...base, UPLOADS_PER_STORE_PER_MINUTE: '0' }), /UPLOADS_PER_STORE_PER_MINUTE/);
  });

  it('serves the dashboard OpenAPI by default outside production only, unless told otherwise', () => {
    assert.equal(adminOpenApiEnabled(loadEnv({ ...base })), true);
    const production = { ...base, NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true', CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' };
    assert.equal(adminOpenApiEnabled(loadEnv(production)), false);
    assert.equal(adminOpenApiEnabled(loadEnv({ ...production, ENABLE_ADMIN_OPENAPI: 'true' })), true);
    assert.equal(adminOpenApiEnabled(loadEnv({ ...base, ENABLE_ADMIN_OPENAPI: 'false' })), false);
    assert.throws(() => loadEnv({ ...base, ENABLE_ADMIN_OPENAPI: 'maybe' }), /ENABLE_ADMIN_OPENAPI/);
  });

  it('configures Vercel custom domains all-or-nothing, and the trusted frontend token needs 32 characters', () => {
    const vercel = { VERCEL_API_TOKEN: 'tok_123', VERCEL_PROJECT_ID: 'prj_store' };
    const env = loadEnv({ ...base, ...vercel, VERCEL_TEAM_ID: 'team_1', VERCEL_API_URL: 'http://127.0.0.1:4010/' });
    assert.deepEqual([env.VERCEL_API_TOKEN, env.VERCEL_PROJECT_ID, env.VERCEL_TEAM_ID, env.VERCEL_API_URL], ['tok_123', 'prj_store', 'team_1', 'http://127.0.0.1:4010']);
    assert.equal(loadEnv({ ...base }).VERCEL_API_TOKEN, undefined);
    assert.throws(() => loadEnv({ ...base, VERCEL_API_TOKEN: 'tok_123' }), /VERCEL_API_TOKEN and VERCEL_PROJECT_ID must be set together/);
    assert.throws(() => loadEnv({ ...base, VERCEL_PROJECT_ID: 'prj_store' }), /must be set together/);
    assert.throws(() => loadEnv({ ...base, VERCEL_TEAM_ID: 'team_1' }), /VERCEL_TEAM_ID needs VERCEL_API_TOKEN/);
    assert.throws(() => loadEnv({ ...base, ...vercel, VERCEL_API_URL: 'not a url' }), /VERCEL_API_URL/);

    assert.equal(loadEnv({ ...base }).FRONTEND_TRUST_TOKEN, undefined);
    assert.equal(loadEnv({ ...base }).FRONTEND_RATE_LIMIT_PER_MINUTE, 6000);
    assert.equal(loadEnv({ ...base, FRONTEND_RATE_LIMIT_PER_MINUTE: '12000' }).FRONTEND_RATE_LIMIT_PER_MINUTE, 12000);
    for (const bad of ['99', '0', '-5', 'lots', '1.5', '1000001']) assert.throws(() => loadEnv({ ...base, FRONTEND_RATE_LIMIT_PER_MINUTE: bad }), /FRONTEND_RATE_LIMIT_PER_MINUTE/, bad);
    assert.equal(loadEnv({ ...base, FRONTEND_TRUST_TOKEN: 'f'.repeat(32) }).FRONTEND_TRUST_TOKEN, 'f'.repeat(32));
    assert.throws(() => loadEnv({ ...base, FRONTEND_TRUST_TOKEN: 'short' }), /FRONTEND_TRUST_TOKEN/);
  });

  describe('authenticated MCP server', () => {
    const publishableKey = `pk_test_${Buffer.from('lucky-owl-12.clerk.accounts.dev$').toString('base64')}`;
    const enabled = { ...base, MCP_ENABLED: 'true', MCP_RESOURCE_URL: 'https://api.example.com/mcp', CLERK_PUBLISHABLE_KEY: publishableKey };
    const production = { ...enabled, NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true', CLERK_AUTHORIZED_PARTIES: 'https://app.example.com' };

    it('is off by default and needs no MCP settings while off (the kill switch)', () => {
      const env = loadEnv({ ...base });
      assert.equal(env.MCP_ENABLED, 'false');
      assert.equal(env.MCP_RESOURCE_URL, undefined);
      assert.equal(env.MCP_REQUEST_TIMEOUT_MS, 30_000);
      assert.equal(loadEnv({ ...base, MCP_ENABLED: 'false', MCP_RESOURCE_URL: 'garbage' }).MCP_ENABLED, 'false');
      assert.throws(() => loadEnv({ ...base, MCP_ENABLED: 'yes' }), /MCP_ENABLED/);
    });

    it('requires the resource URL and the Clerk publishable key once enabled', () => {
      assert.throws(() => loadEnv({ ...base, MCP_ENABLED: 'true' }), /MCP_RESOURCE_URL is required/);
      assert.throws(() => loadEnv({ ...base, MCP_ENABLED: 'true', MCP_RESOURCE_URL: enabled.MCP_RESOURCE_URL }), /CLERK_PUBLISHABLE_KEY is required/);
      assert.equal(loadEnv(enabled).MCP_ENABLED, 'true');
    });

    it('validates the URL: it ends in /mcp, has no query, and is https in production', () => {
      for (const bad of ['https://api.example.com', 'https://api.example.com/v1/mcp', 'https://api.example.com/mcp?x=1', 'nonsense']) {
        assert.throws(() => loadEnv({ ...enabled, MCP_RESOURCE_URL: bad }), /MCP_RESOURCE_URL/, bad);
      }
      assert.throws(() => loadEnv({ ...production, MCP_RESOURCE_URL: 'http://localhost:3001/mcp' }), /MCP_RESOURCE_URL.*https/);
      assert.equal(loadEnv({ ...enabled, MCP_RESOURCE_URL: 'http://localhost:3001/mcp' }).MCP_ENABLED, 'true');
      assert.equal(loadEnv(production).NODE_ENV, 'production');
    });

    it('validates the publishable key and the request timeout', () => {
      assert.throws(() => loadEnv({ ...enabled, CLERK_PUBLISHABLE_KEY: 'pk_test_abc' }), /CLERK_PUBLISHABLE_KEY/);
      assert.throws(() => loadEnv({ ...enabled, CLERK_PUBLISHABLE_KEY: 'sk_test_x' }), /CLERK_PUBLISHABLE_KEY/);
      for (const bad of ['0', '999', '999999', 'slow']) assert.throws(() => loadEnv({ ...base, MCP_REQUEST_TIMEOUT_MS: bad }), /MCP_REQUEST_TIMEOUT_MS/, bad);
    });
  });
});

describe('productionWarnings', () => {
  it('stays quiet outside production', () => {
    assert.deepEqual(productionWarnings({ NODE_ENV: 'development', REDIS_URL: undefined, TRUST_PROXY_HOPS: 0 }), []);
  });

  it('warns about per-process rate limits and a proxy-blind client IP in production', () => {
    const warnings = productionWarnings({ NODE_ENV: 'production', REDIS_URL: undefined, TRUST_PROXY_HOPS: 0 });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /REDIS_URL/);
    assert.match(warnings[1]!, /TRUST_PROXY_HOPS/);
    assert.deepEqual(productionWarnings({ NODE_ENV: 'production', REDIS_URL: 'redis://cache:6379', TRUST_PROXY_HOPS: 1 }), []);
  });
});
