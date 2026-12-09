import { requireText } from '../../../shared/domain/validation';
import { normalizeSlug } from './slug';
import { EMPTY_STORE_SETTINGS, type StoreSettings } from './store-settings';

export interface Tenant {
  id: string;
  name: string;
  createdAt: Date;
}

export type StoreStatus = 'active' | 'suspended';

export interface Store extends StoreSettings {
  id: string;
  tenantId: string;
  name: string;
  slug: string;
  status: StoreStatus;
  createdAt: Date;
}

export function newTenant(input: { id: string; name: unknown }, now: Date): Tenant {
  return { id: input.id, name: requireText(input.name, 'name', 2, 120), createdAt: now };
}

export function newStore(input: { id: string; tenantId: string; name: unknown; slug: unknown }, now: Date): Store {
  return {
    ...EMPTY_STORE_SETTINGS,
    id: input.id,
    tenantId: input.tenantId,
    name: requireText(input.name, 'name', 2, 120),
    slug: normalizeSlug(input.slug),
    status: 'active',
    createdAt: now,
  };
}
