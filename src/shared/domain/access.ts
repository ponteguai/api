export const ROLES = ['owner', 'admin', 'operator', 'support'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'read',
  'catalog:write',
  'customers:write',
  'orders:write',
  'shipments:write',
  'conversations:write',
  'stores:manage',
  'payments:manage',
  'orders:refund',
  'billing:manage',
  'team:manage',
  'channels:manage',
  'audit:read',
  // Export and erasure of a customer's personal data (LGPD): management only
  'privacy:manage',
  // Lets AI clients (the authenticated MCP server) act for the company: a decision of the owner alone
  'ai_access:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const OWNER_ONLY: readonly Permission[] = ['ai_access:manage'];
const MANAGEMENT: readonly Permission[] = PERMISSIONS.filter((permission) => !OWNER_ONLY.includes(permission));

const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(PERMISSIONS),
  admin: new Set(MANAGEMENT),
  operator: new Set<Permission>(['read', 'catalog:write', 'customers:write', 'orders:write', 'shipments:write', 'conversations:write']),
  support: new Set<Permission>(['read', 'shipments:write', 'conversations:write']),
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** The authenticated user acting inside one tenant, with the role verified against the database. */
export interface Actor {
  userId: string;
  tenantId: string;
  role: Role;
}
