import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, ConflictError, DomainError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import type { TenantStorageEraser } from '../../storage/application/ports';
import type { TenantStatus } from './admin';

/**
 * Order of a tenant deletion. External side effects first (money, then secrets, then what the tenant had at providers), the
 * database last and in one transaction: until `data` commits the tenant still exists (suspended) and the deletion can be resumed.
 */
export const DELETION_STEPS = ['billing', 'secrets', 'whatsapp', 'domains', 'storage', 'data'] as const;
export type DeletionStep = (typeof DELETION_STEPS)[number];
export type DeletionStatus = 'running' | 'failed' | 'completed';

/** A `running` deletion whose progress has not moved for this long is considered interrupted (process restart) and may be resumed. */
export const STALE_DELETION_MS = 15 * 60 * 1000;

export type DeletionReport = Record<string, number | string>;

export interface TenantDeletion {
  tenantId: string;
  tenantName: string;
  /** Clerk user id of the platform admin who asked. */
  requestedBy: string;
  status: DeletionStatus;
  completedSteps: DeletionStep[];
  /** Counts per step (rows, objects, instances...) and the subscription outcome; never personal data. */
  report: DeletionReport;
  lastError: string | null;
  attempts: number;
  requestedAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

export interface TenantDeletionView extends TenantDeletion {
  steps: { key: DeletionStep; done: boolean }[];
  /** `failed`, or `running` without progress for 15 minutes: `POST .../delete` again resumes it. */
  resumable: boolean;
}

/** Progress (system scope) and the tenant's own rows (tenant scope: each method says which). */
export interface TenantDeletionRepository {
  /** System scope. */
  find(tenantId: string): Promise<TenantDeletion | null>;
  /** System scope; locks the row until the transaction ends. */
  findForUpdate(tenantId: string): Promise<TenantDeletion | null>;
  /** System scope. */
  tenant(tenantId: string): Promise<{ name: string; status: TenantStatus } | null>;
  /** System scope. */
  insert(deletion: TenantDeletion): Promise<void>;
  /** System scope: back to `running`, one more attempt, error cleared. */
  resume(tenantId: string, now: Date): Promise<TenantDeletion>;
  /** System scope: the step is done and its counts are merged into the report. */
  stepDone(tenantId: string, step: DeletionStep, report: DeletionReport, now: Date): Promise<void>;
  /** System scope. */
  failed(tenantId: string, error: string, now: Date): Promise<void>;
  /** System scope. */
  completed(tenantId: string, now: Date): Promise<void>;
  /** Tenant scope: Evolution instance names of every channel. */
  channelInstances(): Promise<string[]>;
  /** Tenant scope: custom domains of every store. */
  customDomains(): Promise<{ hostname: string; providerId: string | null }[]>;
  /** Tenant scope: deletes payment gateway / carrier credentials and the sealed WhatsApp instance tokens; returns how many secrets went. */
  eraseSecrets(): Promise<number>;
  /** Tenant scope: every row of the tenant, its audit entries and finally the tenant itself, in the caller's transaction. */
  eraseData(tenantId: string): Promise<{ rows: number; auditEntries: number }>;
}

/** Cancels the Stripe subscription now (no proration) and settles the last revenue fee through the final-settlement path. */
export interface SubscriptionCloser {
  closeForDeletion(tenantId: string): Promise<'none' | 'canceled'>;
}

export interface WhatsAppInstanceRemover {
  /** Idempotent: an instance that no longer exists is already deleted. */
  deleteInstance(instanceName: string): Promise<void>;
}

export interface CustomDomainRemover {
  /** Idempotent: a hostname the provider does not have is already removed. */
  remove(domain: { hostname: string; providerId: string | null }): Promise<'removed'>;
}

export interface TenantDeletionDependencies {
  runner: TenantTransactionRunner;
  deletions: TenantDeletionRepository;
  /** null when Stripe is not configured. */
  billing: SubscriptionCloser | null;
  whatsapp: WhatsAppInstanceRemover;
  domains: CustomDomainRemover;
  /** null when no storage is configured. */
  storage: TenantStorageEraser | null;
  audit?: AuditLogger;
  log?: (message: string) => void;
  now?: () => Date;
}

const isStale = (deletion: TenantDeletion, now: Date) => deletion.status === 'running' && now.getTime() - deletion.updatedAt.getTime() >= STALE_DELETION_MS;

export function toDeletionView(deletion: TenantDeletion, now: Date): TenantDeletionView {
  return {
    ...deletion,
    steps: DELETION_STEPS.map((key) => ({ key, done: deletion.completedSteps.includes(key) })),
    resumable: deletion.status === 'failed' || isStale(deletion, now),
  };
}

/** What may be stored and shown about a failure: our own domain errors carry safe messages, anything else is summarized. */
function failureMessage(step: DeletionStep, error: unknown): string {
  const detail = error instanceof DomainError ? error.message : 'unexpected error (see the API logs)';
  return `${step}: ${detail}`.slice(0, 500);
}

/** Runs (or resumes) the steps of a deletion that is `running`. One run per tenant per process at a time. */
export class RunTenantDeletion {
  private readonly inFlight = new Set<string>();
  private readonly audit: AuditLogger;
  private readonly log: (message: string) => void;
  private readonly now: () => Date;

  constructor(private readonly deps: TenantDeletionDependencies) {
    this.audit = deps.audit ?? NO_AUDIT;
    this.log = deps.log ?? (() => undefined);
    this.now = deps.now ?? (() => new Date());
  }

  isRunning(tenantId: string): boolean {
    return this.inFlight.has(tenantId);
  }

  /** Never throws: a failed step is recorded (`failed`, with the step and a safe message) and the run stops there. */
  async execute(tenantId: string): Promise<TenantDeletion | null> {
    if (this.inFlight.has(tenantId)) return null;
    this.inFlight.add(tenantId);
    const { runner, deletions } = this.deps;
    try {
      const deletion = await runner.runAsSystem(() => deletions.find(tenantId));
      if (!deletion || deletion.status !== 'running') return deletion;
      for (const step of DELETION_STEPS) {
        if (deletion.completedSteps.includes(step)) continue;
        let report: DeletionReport;
        try {
          report = await this.perform(step, tenantId);
        } catch (error) {
          const message = failureMessage(step, error);
          this.log(`Tenant deletion ${tenantId} stopped at step ${step}: ${error instanceof Error ? error.message : 'unknown error'}`);
          await runner.runAsSystem(() => deletions.failed(tenantId, message, this.now()));
          return runner.runAsSystem(() => deletions.find(tenantId));
        }
        await runner.runAsSystem(() => deletions.stepDone(tenantId, step, report, this.now()));
      }
      await runner.runAsSystem(async () => {
        await deletions.completed(tenantId, this.now());
        // Platform-level (no tenant): the one entry about this tenant that outlives it. Name and id only.
        await this.audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminTenantDeleted,
          entityType: 'tenant',
          entityId: tenantId,
          summary: `Tenant "${deletion.tenantName}" deleted: data, files, custom domains, WhatsApp instances and subscription`,
          changes: { name: { before: deletion.tenantName } },
          actor: { type: 'platform_admin', id: deletion.requestedBy, label: null },
        });
      });
      return runner.runAsSystem(() => deletions.find(tenantId));
    } catch (error) {
      // The progress itself could not be written (database down): it stays `running` and becomes resumable once stale
      this.log(`Tenant deletion ${tenantId} could not record its progress: ${error instanceof Error ? error.message : 'unknown error'}`);
      return null;
    } finally {
      this.inFlight.delete(tenantId);
    }
  }

  private async perform(step: DeletionStep, tenantId: string): Promise<DeletionReport> {
    const { runner, deletions } = this.deps;
    switch (step) {
      case 'billing':
        return { subscription: this.deps.billing ? await this.deps.billing.closeForDeletion(tenantId) : 'billing_not_configured' };
      case 'secrets':
        return { secrets: await runner.run(tenantId, () => deletions.eraseSecrets()) };
      case 'whatsapp': {
        const instances = await runner.run(tenantId, () => deletions.channelInstances());
        for (const instance of instances) await this.deps.whatsapp.deleteInstance(instance);
        return { whatsappInstances: instances.length };
      }
      case 'domains': {
        const domains = await runner.run(tenantId, () => deletions.customDomains());
        for (const domain of domains) await this.deps.domains.remove(domain);
        return { customDomains: domains.length };
      }
      case 'storage':
        return { storageObjects: this.deps.storage ? await this.deps.storage.deleteTenantObjects(tenantId) : 'storage_not_configured' };
      case 'data': {
        const erased = await runner.run(tenantId, () => deletions.eraseData(tenantId));
        return { rows: erased.rows, auditEntries: erased.auditEntries };
      }
    }
  }
}

/**
 * Starts (or resumes) the irreversible deletion of a tenant. Preconditions: the tenant is suspended and `confirmName` is its exact
 * name. Answers at once with the progress; the steps run in the background (`GET .../deletion` follows them).
 */
export class RequestTenantDeletion {
  private readonly audit: AuditLogger;
  private readonly now: () => Date;
  private readonly schedule: (work: () => Promise<unknown>) => void;

  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly deletions: TenantDeletionRepository,
    private readonly run: RunTenantDeletion,
    options: { audit?: AuditLogger; now?: () => Date; schedule?: (work: () => Promise<unknown>) => void } = {},
  ) {
    this.audit = options.audit ?? NO_AUDIT;
    this.now = options.now ?? (() => new Date());
    this.schedule = options.schedule ?? ((work) => void setImmediate(() => void work()));
  }

  /** `by` is the admin's Clerk user id. */
  async execute(tenantId: string, by: string, input: { confirmName?: unknown }): Promise<TenantDeletionView> {
    assertUuid(tenantId, 'tenantId');
    if (typeof input.confirmName !== 'string' || !input.confirmName.trim()) throw new ValidationError('confirmName must be the exact name of the tenant');
    const confirmName = input.confirmName.trim();
    const confirm = (name: string) => {
      if (confirmName !== name.trim()) throw new ValidationError('confirmName does not match the tenant name');
    };

    const { deletion, start } = await this.runner.runAsSystem(async () => {
      const now = this.now();
      const existing = await this.deletions.findForUpdate(tenantId);
      if (existing) {
        if (existing.status === 'completed') throw new ConflictError('the tenant was already deleted');
        confirm(existing.tenantName);
        if (existing.status === 'running' && (!isStale(existing, now) || this.run.isRunning(tenantId))) return { deletion: existing, start: false };
        const resumed = await this.deletions.resume(tenantId, now);
        await this.audit.record({
          tenantId: null,
          action: AUDIT_ACTIONS.adminTenantDeletionRequested,
          entityType: 'tenant',
          entityId: tenantId,
          summary: `Deletion of tenant "${existing.tenantName}" resumed by a platform admin (attempt ${resumed.attempts})`,
          changes: { name: { before: existing.tenantName } },
        });
        return { deletion: resumed, start: true };
      }

      const tenant = await this.deletions.tenant(tenantId);
      if (!tenant) throw new NotFoundError('Tenant', tenantId);
      if (tenant.status !== 'suspended') throw new BusinessRuleError('suspend the tenant before deleting it');
      confirm(tenant.name);
      const created: TenantDeletion = {
        tenantId,
        tenantName: tenant.name,
        requestedBy: by,
        status: 'running',
        completedSteps: [],
        report: {},
        lastError: null,
        attempts: 1,
        requestedAt: now,
        updatedAt: now,
        completedAt: null,
      };
      await this.deletions.insert(created);
      // Platform-level, so it survives the purge of the tenant's own trail
      await this.audit.record({
        tenantId: null,
        action: AUDIT_ACTIONS.adminTenantDeletionRequested,
        entityType: 'tenant',
        entityId: tenantId,
        summary: `Deletion of tenant "${tenant.name}" requested by a platform admin`,
        changes: { name: { before: tenant.name } },
      });
      return { deletion: created, start: true };
    });

    if (start) this.schedule(() => this.run.execute(tenantId));
    return toDeletionView(deletion, this.now());
  }
}

export class GetTenantDeletion {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly deletions: Pick<TenantDeletionRepository, 'find'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string): Promise<TenantDeletionView> {
    assertUuid(tenantId, 'tenantId');
    const deletion = await this.runner.runAsSystem(() => this.deletions.find(tenantId));
    if (!deletion) throw new NotFoundError('Tenant deletion', tenantId);
    return toDeletionView(deletion, this.now());
  }
}
