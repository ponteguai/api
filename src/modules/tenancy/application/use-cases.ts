import { randomUUID } from 'node:crypto';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import { NO_OWN_IMAGES, type ImageReferences } from '../../../shared/application/image-references.port';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid, requireText } from '../../../shared/domain/validation';
import { AUDIT_ACTIONS, changedFields, fieldChanges } from '../../audit/domain/audit';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { normalizeSlug } from '../domain/slug';
import { applyStoreSettings, type StoreSettingsInput } from '../domain/store-settings';
import { bannerImageUrls } from '../domain/store-banners';
import { newStore, type Store } from '../domain/tenancy';
import type { PaymentsMode } from '../../payments/domain/gateway-credentials';
import type { StoreRepository } from './ports';

/** A store as the dashboard sees it: its settings plus the mode of its payment gateway credentials. */
export type StoreView = Store & { paymentsMode: PaymentsMode };

const STORE_FIELDS = ['name', 'slug', 'status', 'description', 'logoUrl', 'primaryColor', 'contactEmail', 'contactPhone', 'externalFrontendUrl', 'allowedOrigins', 'notifyBuyersOnShipment', 'notifyBuyersOnRefund', 'notifyBuyersWhatsappOnOrder', 'notifyBuyersWhatsappOnShipment', 'notifyBuyersWhatsappOnRefund', 'notifyBuyersWhatsappOnUnpaid', 'notifyBuyersReviewEmail', 'notifyBuyersReviewWhatsapp', 'handoffAlertPhone', 'banners'] as const;

export class CreateStore {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: StoreRepository,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly entitlements: EntitlementChecker | null = null,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, input: { name: unknown; slug: unknown }): Promise<StoreView> {
    const store = newStore({ id: this.newId(), tenantId, name: input.name, slug: input.slug }, this.now());
    return this.runner.run(tenantId, async () => {
      await this.entitlements?.assertCanAddStore(tenantId);
      await this.stores.insert(store);
      await this.audit.record({
        tenantId,
        storeId: store.id,
        action: AUDIT_ACTIONS.storeCreated,
        entityType: 'store',
        entityId: store.id,
        summary: `Store "${store.name}" created`,
        changes: { name: { after: store.name }, slug: { after: store.slug }, status: { after: store.status } },
      });
      return { ...store, paymentsMode: 'none' };
    });
  }
}

export type UpdateStoreInput = StoreSettingsInput & { name?: unknown; slug?: unknown; status?: unknown };

export class UpdateStore {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: StoreRepository,
    private readonly images: ImageReferences = NO_OWN_IMAGES,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  async execute(tenantId: string, storeId: string, input: UpdateStoreInput): Promise<StoreView> {
    assertUuid(storeId, 'storeId');
    if (Object.values(input).every((value) => value === undefined)) throw new ValidationError('nothing to update');
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'suspended') {
      throw new ValidationError('status must be "active" or "suspended"');
    }
    const options = { isOwnUrl: (url: string) => this.images.owns(url) };

    if ((typeof input.logoUrl === 'string' && input.logoUrl.trim() !== '') || input.banners !== undefined) {
      // Pictures in our own storage must be this tenant's and really uploaded; checked before the transaction (network call)
      const current = await this.runner.run(tenantId, () => this.stores.findById(storeId));
      if (!current) throw new NotFoundError('Store', storeId);
      const candidate = applyStoreSettings(current, { logoUrl: input.logoUrl, banners: input.banners }, options);
      const known = new Set([...(current.logoUrl === null ? [] : [current.logoUrl]), ...bannerImageUrls(current.banners)]);
      const added = [...(candidate.logoUrl === null ? [] : [candidate.logoUrl]), ...bannerImageUrls(candidate.banners)].filter((url) => !known.has(url));
      if (added.length > 0) await this.images.assertUsable(tenantId, [...new Set(added)]);
    }

    return this.runner.run(tenantId, async () => {
      const store = await this.stores.findById(storeId);
      if (!store) throw new NotFoundError('Store', storeId);

      const updated: Store = {
        ...store,
        ...applyStoreSettings(store, input, options),
        name: input.name === undefined ? store.name : requireText(input.name, 'name', 2, 120),
        slug: input.slug === undefined ? store.slug : normalizeSlug(input.slug),
        status: (input.status as Store['status'] | undefined) ?? store.status,
      };
      if (input.externalFrontendUrl !== undefined && updated.externalFrontendUrl !== null && (await this.stores.hasDomains(storeId))) {
        throw new BusinessRuleError('a store with a custom domain cannot have an external frontend: remove its custom domains first');
      }
      await this.stores.update(updated);
      const fields = changedFields(store, updated, STORE_FIELDS);
      if (fields.length > 0) {
        await this.audit.record({
          tenantId,
          storeId: store.id,
          action: AUDIT_ACTIONS.storeUpdated,
          entityType: 'store',
          entityId: store.id,
          summary: `Store "${updated.name}" updated (${fields.join(', ')})`,
          changes: fieldChanges(store, updated, STORE_FIELDS),
        });
      }
      if (updated.status !== store.status) {
        await this.audit.record({
          tenantId,
          storeId: store.id,
          action: AUDIT_ACTIONS.storeStatusChanged,
          entityType: 'store',
          entityId: store.id,
          summary: `Store "${updated.name}" ${updated.status === 'active' ? 'activated' : 'suspended'}`,
          changes: fieldChanges(store, updated, ['status']),
        });
      }
      return { ...updated, paymentsMode: (await this.stores.paymentsModes([updated.id])).get(updated.id) ?? 'none' };
    });
  }
}

export class GetStore {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: StoreRepository,
  ) {}

  async execute(tenantId: string, storeId: string): Promise<StoreView> {
    assertUuid(storeId, 'storeId');
    return this.runner.run(tenantId, async () => {
      const store = await this.stores.findById(storeId);
      if (!store) throw new NotFoundError('Store', storeId);
      return { ...store, paymentsMode: (await this.stores.paymentsModes([store.id])).get(store.id) ?? 'none' };
    });
  }
}

export class ListStores {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly stores: StoreRepository,
  ) {}

  execute(tenantId: string): Promise<StoreView[]> {
    return this.runner.run(tenantId, async () => {
      const stores = await this.stores.list();
      const modes = await this.stores.paymentsModes(stores.map((store) => store.id));
      return stores.map((store) => ({ ...store, paymentsMode: modes.get(store.id) ?? 'none' }));
    });
  }
}
