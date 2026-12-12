import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { BusinessRuleError, NotFoundError } from '../../../shared/domain/errors';
import { externalFrontendUrl } from '../../../shared/domain/external-frontend';
import { assertUuid } from '../../../shared/domain/validation';
import { classifyHost } from '../domain/host-resolution';
import { MAX_DOMAINS_PER_STORE, parseCustomHostname, type StoreDomain } from '../domain/store-domain';
import type { DomainProvisioner, ProvisionResult, StoreDomainRepository, StorefrontDirectory } from './ports';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS, deletedFields, fieldChanges } from '../../audit/domain/audit';

interface Clock {
  newId: () => string;
  now: () => Date;
}

const defaultClock: Clock = { newId: randomUUID, now: () => new Date() };

function applyResult(domain: StoreDomain, result: ProvisionResult, provider: DomainProvisioner['provider'], now: Date): StoreDomain {
  return {
    ...domain,
    provider,
    providerId: result.providerId ?? domain.providerId,
    status: result.status,
    dnsInstructions: result.dnsInstructions,
    statusReason: result.statusReason,
    verifiedAt: result.status === 'active' ? (domain.verifiedAt ?? now) : null,
    updatedAt: now,
  };
}

export class AddStoreDomain {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly domains: StoreDomainRepository,
    private readonly provisioner: DomainProvisioner,
    private readonly platformDomain: string | null,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, hostnameInput: unknown): Promise<StoreDomain> {
    assertUuid(storeId, 'storeId');
    const hostname = parseCustomHostname(hostnameInput, this.platformDomain);

    return this.runner.run(tenantId, async () => {
      if (externalFrontendUrl(await this.domains.allowedOrigins(storeId))) {
        throw new BusinessRuleError('a store with an external frontend cannot have a custom domain: remove its allowed origins first');
      }
      if ((await this.domains.listForStore(storeId)).length >= MAX_DOMAINS_PER_STORE) {
        throw new BusinessRuleError(`a store can have at most ${MAX_DOMAINS_PER_STORE} domains`);
      }

      const now = this.clock.now();
      const pending: StoreDomain = {
        id: this.clock.newId(),
        tenantId,
        storeId,
        hostname,
        status: 'pending',
        statusReason: null,
        provider: this.provisioner.provider,
        providerId: null,
        dnsInstructions: [],
        verifiedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      // Inserting first surfaces "hostname already in use" before anything is registered with the provider
      await this.domains.insert(pending);

      const result = await this.provisioner.register(hostname);
      const registered = applyResult(pending, result, this.provisioner.provider, now);
      try {
        await this.domains.update(registered);
      } catch (error) {
        await this.provisioner.remove({ hostname, providerId: result.providerId }).catch(() => undefined);
        throw error;
      }
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.domainAdded,
        entityType: 'domain',
        entityId: registered.id,
        summary: `Domain ${hostname} added`,
        changes: { hostname, status: registered.status, provider: registered.provider },
      });
      return registered;
    });
  }
}

export class ListStoreDomains {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly domains: StoreDomainRepository,
  ) {}

  async execute(tenantId: string, storeId: string): Promise<StoreDomain[]> {
    assertUuid(storeId, 'storeId');
    return this.runner.run(tenantId, () => this.domains.listForStore(storeId));
  }
}

export class VerifyStoreDomain {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly domains: StoreDomainRepository,
    private readonly provisioner: DomainProvisioner,
    private readonly clock: Clock = defaultClock,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, domainId: string): Promise<StoreDomain> {
    assertUuid(storeId, 'storeId');
    assertUuid(domainId, 'domainId');

    return this.runner.run(tenantId, async () => {
      const domain = await this.domains.findById(storeId, domainId);
      if (!domain) throw new NotFoundError('Domain', domainId);

      const result = await this.provisioner.check({ hostname: domain.hostname, providerId: domain.providerId });
      const updated = applyResult(domain, result, this.provisioner.provider, this.clock.now());
      await this.domains.update(updated);
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.domainVerified,
        entityType: 'domain',
        entityId: domain.id,
        summary: `Domain ${domain.hostname} checked: ${updated.status}`,
        changes: fieldChanges(domain, updated, ['hostname', 'status', 'provider']),
      });
      return updated;
    });
  }
}

export class RemoveStoreDomain {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly domains: StoreDomainRepository,
    private readonly provisioner: DomainProvisioner,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, domainId: string): Promise<void> {
    assertUuid(storeId, 'storeId');
    assertUuid(domainId, 'domainId');

    await this.runner.run(tenantId, async () => {
      const domain = await this.domains.findById(storeId, domainId);
      if (!domain) throw new NotFoundError('Domain', domainId);
      // The provider goes first: if it cannot release the hostname the domain stays listed (and the call can be repeated),
      // so a hostname never lingers on the provider side where another tenant could later "add" it and inherit its routing.
      await this.provisioner.remove({ hostname: domain.hostname, providerId: domain.providerId });
      await this.domains.delete(domain.id);
      await this.audit.record({
        tenantId,
        storeId,
        action: AUDIT_ACTIONS.domainRemoved,
        entityType: 'domain',
        entityId: domain.id,
        summary: `Domain ${domain.hostname} removed`,
        changes: deletedFields(domain, ['hostname', 'status', 'provider']),
      });
    });
  }
}

export interface PublicStorefront {
  slug: string;
  name: string;
  mode: 'custom_domain' | 'path';
  /** Active custom hostname: the canonical address when it exists. */
  customDomain: string | null;
  /** Set when the requested slug is a former one; callers should redirect to this slug. */
  redirectToSlug: string | null;
  /** The store has its own frontend (its first allowed origin): the storefront shows a notice pointing there instead of the store. */
  externalFrontendUrl: string | null;
}

/** Resolves a storefront request (host and/or slug) to a store. Public: returns only public attributes. */
export class ResolveStorefront {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly directory: StorefrontDirectory,
    private readonly platformDomain: string | null,
  ) {}

  async execute(input: { host?: string; slug?: string }): Promise<PublicStorefront | null> {
    const target = classifyHost(input.host, input.slug, this.platformDomain);
    if (!target) return null;

    return this.runner.runAsSystem(async () => {
      if (target.mode === 'custom_domain') {
        const store = await this.directory.findByHostname(target.hostname);
        // A store with an external frontend is not served on a custom domain, even one registered before it was set
        if (!store || store.status !== 'active' || externalFrontendUrl(store.settings.allowedOrigins)) return null;
        return { slug: store.slug, name: store.name, mode: target.mode, customDomain: target.hostname, redirectToSlug: null, externalFrontendUrl: null };
      }

      const store = await this.directory.findBySlug(target.slug);
      if (!store || store.status !== 'active') return null;
      const external = externalFrontendUrl(store.settings.allowedOrigins);
      return {
        slug: store.slug,
        name: store.name,
        mode: target.mode,
        customDomain: external ? null : store.customHostname,
        redirectToSlug: store.matchedSlug === store.slug ? null : store.slug,
        externalFrontendUrl: external,
      };
    });
  }
}
