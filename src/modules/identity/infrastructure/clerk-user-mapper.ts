import { z } from 'zod';
import { ValidationError } from '../../../shared/domain/errors';
import type { ClerkUserData } from '../domain/identity';

interface EmailLike {
  id: string;
  address: string;
  verified: boolean;
}

function build(clerkUserId: string, emails: EmailLike[], primaryId: string | null | undefined, first?: string | null, last?: string | null): ClerkUserData {
  const primary = emails.find((email) => email.id === primaryId) ?? emails[0];
  const name = [first, last].filter((part): part is string => Boolean(part?.trim())).join(' ').trim();
  return {
    clerkUserId,
    email: primary ? primary.address.trim().toLowerCase() : null,
    emailVerified: primary?.verified ?? false,
    name: name || null,
  };
}

/** Shape of `users.getUser()` from @clerk/backend (only the fields we read). */
export interface ClerkApiUser {
  id: string;
  emailAddresses: { id: string; emailAddress: string; verification?: { status?: string } | null }[];
  primaryEmailAddressId: string | null;
  firstName: string | null;
  lastName: string | null;
}

export function fromClerkApiUser(user: ClerkApiUser): ClerkUserData {
  return build(
    user.id,
    user.emailAddresses.map((email) => ({
      id: email.id,
      address: email.emailAddress,
      verified: email.verification?.status === 'verified',
    })),
    user.primaryEmailAddressId,
    user.firstName,
    user.lastName,
  );
}

const webhookUserSchema = z.object({
  id: z.string().min(1),
  email_addresses: z
    .array(
      z.object({
        id: z.string(),
        email_address: z.string(),
        verification: z.object({ status: z.string().optional() }).nullable().optional(),
      }),
    )
    .default([]),
  primary_email_address_id: z.string().nullable().optional(),
  first_name: z.string().nullable().optional(),
  last_name: z.string().nullable().optional(),
});

export function fromClerkWebhookUser(data: unknown): ClerkUserData {
  const parsed = webhookUserSchema.safeParse(data);
  if (!parsed.success) throw new ValidationError('Malformed Clerk user payload');
  const user = parsed.data;
  return build(
    user.id,
    user.email_addresses.map((email) => ({
      id: email.id,
      address: email.email_address,
      verified: email.verification?.status === 'verified',
    })),
    user.primary_email_address_id,
    user.first_name,
    user.last_name,
  );
}
