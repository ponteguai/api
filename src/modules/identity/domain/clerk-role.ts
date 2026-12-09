/** The Clerk `publicMetadata.role` value that makes a user a platform admin. */
export const PLATFORM_ADMIN_ROLE = 'admin';

/**
 * A user is a platform admin if and only if `publicMetadata.role` is exactly the string "admin" (same rule as the
 * Cosmopolita PMS). `publicMetadata` is writable only with the Backend API or the Clerk Dashboard; `unsafeMetadata` can be
 * edited by the user from the browser and is deliberately not even a parameter here. Anything else (a missing user, other
 * role, "Admin", a number, an array, an object) is not an admin.
 */
export function isClerkAdmin(user: { publicMetadata?: unknown } | null | undefined): boolean {
  const metadata = user?.publicMetadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return false;
  return (metadata as { role?: unknown }).role === PLATFORM_ADMIN_ROLE;
}
