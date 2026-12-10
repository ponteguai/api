/**
 * Loads the plans of the old BILLING_PLANS variable into the database.
 *   pnpm run billing:import-plans -- --file plans.json [--dry-run] [--trial-days=14]
 *
 * `plans.json` holds the old value: [{ key, name, monthlyPriceCents, stripePriceId|null, feeBps, limits: { stores, members } }].
 * Nothing is created in Stripe: the given price ids are adopted (and checked against Stripe when STRIPE_SECRET_KEY is set).
 * The plan with `stripePriceId: null` fills the seeded default plan, but only while that one is still as the migration created it
 * (so running the import again never undoes an admin's edits). Plans that already exist (by key) are left alone, so it is safe
 * to run again. `--trial-days` replaces BILLING_TRIAL_DAYS (applied to the imported paid plans). Runs as the application's
 * runtime role (DATABASE_URL); running API instances pick the plans up within the catalog cache (30 s).
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { TenantTransactionRunner } from '../shared/application/tenant-transaction-runner.port';
import type { AuditLogger } from '../modules/audit/application/audit';
import { AUDIT_ACTIONS, createdFields, fieldChanges } from '../modules/audit/domain/audit';
import { DrizzleAuditLogger } from '../modules/audit/infrastructure/drizzle-audit';
import { assertSellablePrice, auditShape, AUDIT_FIELDS, EDITABLE_FIELDS } from '../modules/billing/application/plan-admin-use-cases';
import type { BillingGateway, PlanRepository } from '../modules/billing/application/ports';
import { LIMIT_KEYS, legacyPlansSchema, type LegacyPlan, type Plan } from '../modules/billing/domain/plans';
import { DrizzlePlanRepository } from '../modules/billing/infrastructure/drizzle-plan-repository';
import { StripeBillingGateway, stripeOptionsFromEnv } from '../modules/billing/infrastructure/stripe-gateway';
import { loadEnv } from '../shared/infrastructure/config/env';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';

export interface ImportOptions {
  /** Reads and validates everything, writes nothing. */
  dryRun: boolean;
  /** Replaces the retired BILLING_TRIAL_DAYS: the trial of the imported paid plans (0-90). */
  trialDays: number;
}

export interface ImportReport {
  dryRun: boolean;
  /** Prices were checked against Stripe (needs STRIPE_SECRET_KEY); otherwise the amounts in the file are trusted. */
  stripeValidated: boolean;
  created: string[];
  /** The legacy default plan has no key of its own: it becomes the seeded `default` plan (name, fee and limits are copied). */
  updated: string[];
  unchanged: string[];
}

/** The file is not a usable BILLING_PLANS value; the message says why. */
export class ImportPlansError extends Error {}

/** Parses the OLD `BILLING_PLANS` JSON and checks what the old env validation used to check. */
export function parseLegacyPlans(json: string): LegacyPlan[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ImportPlansError('the file is not valid JSON');
  }
  const parsed = legacyPlansSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ImportPlansError(`the plans are invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  const plans = parsed.data;
  if (new Set(plans.map((plan) => plan.key)).size !== plans.length) throw new ImportPlansError('plan keys must be unique');
  const priceIds = plans.flatMap((plan) => (plan.stripePriceId ? [plan.stripePriceId] : []));
  if (new Set(priceIds).size !== priceIds.length) throw new ImportPlansError('a Stripe price can belong to only one plan');
  if (plans.filter((plan) => plan.stripePriceId === null).length !== 1) {
    throw new ImportPlansError('exactly one plan must be the default one (stripePriceId: null)');
  }
  if (plans.some((plan) => plan.key === 'default' && plan.stripePriceId !== null)) {
    throw new ImportPlansError('the key "default" is reserved for the default plan');
  }
  return plans;
}

interface Prepared {
  plan: LegacyPlan;
  amountCents: number;
  productId: string | null;
}

/** The seeded default plan, as the baseline migration creates it: the only state in which the import may still overwrite it. */
const isPristineDefault = (plan: Plan): boolean =>
  plan.name === 'Padrão' && plan.feeBps === 0 && LIMIT_KEYS.every((key) => plan.limits[key] === null) && plan.trialDays === 0;

/**
 * Loads the plans of an existing deployment (the old `BILLING_PLANS` value) into the database without creating anything in
 * Stripe: the given price ids are adopted, and validated against Stripe when it is configured. Idempotent by plan key:
 * a plan that already exists is left alone (edit it through the admin API). The legacy default plan fills the seeded default
 * plan only while that one is still untouched, so running the import again never undoes an admin's edits.
 */
export async function importBillingPlans(
  runner: TenantTransactionRunner,
  plans: PlanRepository,
  gateway: BillingGateway | null,
  audit: AuditLogger,
  legacy: LegacyPlan[],
  options: ImportOptions,
  progress: (message: string) => void = () => undefined,
  clock: { newId: () => string; now: () => Date } = { newId: randomUUID, now: () => new Date() },
): Promise<ImportReport> {
  const report: ImportReport = { dryRun: options.dryRun, stripeValidated: gateway !== null, created: [], updated: [], unchanged: [] };

  const paid: Prepared[] = [];
  for (const plan of legacy.filter((candidate) => candidate.stripePriceId !== null)) {
    const priceId = plan.stripePriceId!;
    if (gateway) {
      const view = await gateway.getPrice(priceId);
      const amountCents = assertSellablePrice(priceId, view);
      if (amountCents !== plan.monthlyPriceCents) progress(`${plan.key}: Stripe charges ${amountCents} but the file says ${plan.monthlyPriceCents}: using Stripe's amount`);
      paid.push({ plan, amountCents, productId: view?.productId ?? null });
    } else {
      if (plan.monthlyPriceCents <= 0) throw new ImportPlansError(`${plan.key}: monthlyPriceCents must be positive`);
      paid.push({ plan, amountCents: plan.monthlyPriceCents, productId: null });
    }
  }

  await runner.runAsSystem(async () => {
    const existing = await plans.listAll();
    const seeded = existing.find((plan) => plan.isDefault);
    if (!seeded) throw new ImportPlansError('billing_plans has no default plan: run the migrations first');
    const takenPrices = existing.flatMap((plan) => plan.prices.map((price) => ({ planKey: plan.key, stripePriceId: price.stripePriceId })));

    const legacyDefault = legacy.find((plan) => plan.stripePriceId === null)!;
    const afterDefault: Plan = { ...seeded, name: legacyDefault.name, feeBps: legacyDefault.feeBps, limits: legacyDefault.limits };
    const defaultChanges = fieldChanges(auditShape(seeded), auditShape(afterDefault), EDITABLE_FIELDS);
    if (Object.keys(defaultChanges).length === 0 || !isPristineDefault(seeded)) report.unchanged.push(`${seeded.key} (from "${legacyDefault.key}")`);
    else {
      report.updated.push(`${seeded.key} (from "${legacyDefault.key}")`);
      if (!options.dryRun) {
        const now = clock.now();
        await plans.update(seeded.id, { name: afterDefault.name, feeBps: afterDefault.feeBps, limits: afterDefault.limits }, now);
        await audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminBillingPlanUpdated,
          entityType: 'billing_plan',
          entityId: seeded.id,
          summary: `Default plan updated from the imported BILLING_PLANS ("${legacyDefault.key}")`,
          changes: defaultChanges,
        });
      }
    }

    for (const { plan: item, amountCents, productId } of paid) {
      if (existing.some((plan) => plan.key === item.key)) {
        report.unchanged.push(item.key);
        continue;
      }
      const owner = takenPrices.find((price) => price.stripePriceId === item.stripePriceId);
      if (owner) throw new ImportPlansError(`${item.key}: the Stripe price ${item.stripePriceId} already belongs to the plan "${owner.planKey}"`);
      report.created.push(item.key);
      if (options.dryRun) continue;

      const now = clock.now();
      const created: Plan = {
        id: clock.newId(),
        key: item.key,
        name: item.name,
        description: null,
        feeBps: item.feeBps,
        limits: item.limits,
        trialDays: options.trialDays,
        isDefault: false,
        status: 'active',
        sortOrder: report.created.length,
        stripeProductId: productId,
        prices: [{ id: clock.newId(), stripePriceId: item.stripePriceId!, amountCents, status: 'current', createdAt: now }],
      };
      await plans.insert(created);
      await audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminBillingPlanCreated,
        entityType: 'billing_plan',
        entityId: created.id,
        summary: `Plan ${item.key} imported from the old BILLING_PLANS`,
        changes: createdFields(auditShape(created), AUDIT_FIELDS),
      });
      progress(`created ${item.key}`);
    }
  });

  return report;
}

export interface ImportArguments extends ImportOptions {
  file: string;
}

export function parseImportArguments(argv: string[]): ImportArguments {
  let file: string | undefined;
  let dryRun = false;
  let trialDays = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') continue;
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--file') file = argv[(index += 1)];
    else if (arg.startsWith('--file=')) file = arg.slice('--file='.length);
    else if (arg.startsWith('--trial-days=')) {
      trialDays = Number(arg.slice('--trial-days='.length));
      if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > 90) throw new Error('--trial-days must be an integer from 0 to 90');
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!file) throw new Error('--file <plans.json> is required');
  return { file, dryRun, trialDays };
}

async function main(): Promise<number> {
  const args = parseImportArguments(process.argv.slice(2));
  const legacy = parseLegacyPlans(await readFile(args.file, 'utf8'));
  const env = loadEnv();
  const gateway = env.STRIPE_SECRET_KEY ? new StripeBillingGateway(stripeOptionsFromEnv(env)) : null;
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    console.log(args.dryRun ? 'Dry run: nothing will be written' : 'Importing plans');
    if (!gateway) console.log('STRIPE_SECRET_KEY is not set: the prices in the file are trusted (not checked against Stripe)');
    const db = new TenantDatabase(drizzle({ client: pool, schema }));
    const report = await importBillingPlans(db, new DrizzlePlanRepository(db), gateway, new DrizzleAuditLogger(db, db), legacy, args, console.log);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof ImportPlansError || error instanceof Error ? error.message : 'import failed');
      process.exit(1);
    },
  );
}
