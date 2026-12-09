import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fromClerkApiUser, fromClerkWebhookUser } from './clerk-user-mapper';

describe('Clerk user mapping', () => {
  it('maps the primary verified email and full name from the API user', () => {
    const user = fromClerkApiUser({
      id: 'user_1',
      emailAddresses: [
        { id: 'e1', emailAddress: 'Other@Example.com', verification: { status: 'unverified' } },
        { id: 'e2', emailAddress: 'Maria@Example.com', verification: { status: 'verified' } },
      ],
      primaryEmailAddressId: 'e2',
      firstName: 'Maria',
      lastName: 'Silva',
    });
    assert.deepEqual(user, { clerkUserId: 'user_1', email: 'maria@example.com', emailVerified: true, name: 'Maria Silva' });
  });

  it('does not treat unverified emails as verified and tolerates missing data', () => {
    const user = fromClerkApiUser({
      id: 'user_2',
      emailAddresses: [{ id: 'e1', emailAddress: 'a@b.co', verification: null }],
      primaryEmailAddressId: null,
      firstName: null,
      lastName: null,
    });
    assert.deepEqual(user, { clerkUserId: 'user_2', email: 'a@b.co', emailVerified: false, name: null });
    assert.deepEqual(fromClerkApiUser({ id: 'u', emailAddresses: [], primaryEmailAddressId: null, firstName: ' ', lastName: null }), {
      clerkUserId: 'u', email: null, emailVerified: false, name: null,
    });
  });

  it('maps webhook payloads (snake_case) and rejects malformed ones', () => {
    const user = fromClerkWebhookUser({
      id: 'user_3',
      email_addresses: [{ id: 'e1', email_address: 'JOAO@x.com', verification: { status: 'verified' } }],
      primary_email_address_id: 'e1',
      first_name: 'Joao',
      last_name: null,
    });
    assert.deepEqual(user, { clerkUserId: 'user_3', email: 'joao@x.com', emailVerified: true, name: 'Joao' });
    assert.throws(() => fromClerkWebhookUser({ nope: true }));
    assert.throws(() => fromClerkWebhookUser(null));
  });
});
