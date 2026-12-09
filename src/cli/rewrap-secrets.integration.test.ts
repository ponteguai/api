import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { CreateTenantForUser, UpsertClerkUser } from '../modules/identity/application/account-use-cases';
import { DrizzleMembershipRepository, DrizzleUserRepository } from '../modules/identity/infrastructure/drizzle-identity.repositories';
import { CreateCustomer } from '../modules/customers/application/use-cases';
import { DrizzleCustomerRepository } from '../modules/customers/infrastructure/drizzle-customer.repository';
import { CreateOrder } from '../modules/orders/application/use-cases';
import { DrizzleOrderRepository, DrizzleOrderingCatalog } from '../modules/orders/infrastructure/drizzle-order.repository';
import { SaveGatewayCredentials, secretPurpose } from '../modules/payments/application/use-cases';
import { DrizzleGatewayCredentialRepository } from '../modules/payments/infrastructure/drizzle-gateway-credential.repository';
import { checkoutTokenPurpose } from '../modules/storefront/application/use-cases';
import { CreateStore } from '../modules/tenancy/application/use-cases';
import { DrizzleStoreRepository, DrizzleTenantRepository } from '../modules/tenancy/infrastructure/drizzle-repositories';
import { EnvelopeSecretVault } from '../shared/infrastructure/crypto/envelope-secret-vault';
import { LocalKeyEncryptionKey } from '../shared/infrastructure/crypto/local-key-encryption-key';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { parseArguments } from './kek-rewrap';
import { rewrapSecrets } from './rewrap-secrets';

const url = process.env.TEST_DATABASE_URL;

describe('kek:rewrap against a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, () => {
  let pool: Pool;
  let db: TenantDatabase;
  const oldKek = new LocalKeyEncryptionKey('old-1', randomBytes(32));
  const newKek = new LocalKeyEncryptionKey('new-1', randomBytes(32));
  const oldVault = new EnvelopeSecretVault([oldKek], 'old-1');
  const newVault = new EnvelopeSecretVault([newKek, oldKek], 'new-1');

  before(() => {
    pool = new Pool({ connectionString: url, max: 5 });
    db = new TenantDatabase(drizzle({ client: pool, schema }));
  });

  after(async () => {
    await pool.end();
  });

  interface Seeded {
    tenantId: string;
    storeId: string;
    secret: string;
    credentialId: string;
    purpose: string;
  }

  /** A tenant with one store, a gateway credential and (optionally) an idempotent-checkout token, all under the OLD KEK. */
  async function seed(withCheckoutToken = false): Promise<Seeded & { checkoutToken?: string }> {
    const user = await new UpsertClerkUser(db, new DrizzleUserRepository(db)).execute({
      clerkUserId: `user_${randomUUID()}`,
      email: `rewrap-${randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'Rewrap Test',
    });
    const tenant = await new CreateTenantForUser(db, new DrizzleTenantRepository(db), new DrizzleMembershipRepository(db)).execute(user.id, { name: 'Rewrap' });
    const store = await new CreateStore(db, new DrizzleStoreRepository(db)).execute(tenant.id, { name: 'Loja', slug: `rw-${randomUUID().slice(0, 8)}` });
    const secret = `sk_test_${randomUUID().replace(/-/g, '')}`;
    await new SaveGatewayCredentials(db, new DrizzleGatewayCredentialRepository(db), oldVault).execute(tenant.id, store.id, 'pagarme', { secretKey: secret });
    const credentialId = await db.run(tenant.id, async () => (await db.tx.select({ id: schema.paymentCredentials.id }).from(schema.paymentCredentials))[0]!.id);

    let checkoutToken: string | undefined;
    if (withCheckoutToken) {
      const customer = await new CreateCustomer(db, new DrizzleCustomerRepository(db)).execute(tenant.id, { name: 'Cliente', kind: 'retail' });
      const order = await new CreateOrder(db, new DrizzleOrderRepository(db), new DrizzleOrderingCatalog(db)).execute(tenant.id, {
        storeId: store.id,
        customerId: customer.id,
        items: [{ description: 'Item', quantity: 1, unitPriceCents: 100 }],
      });
      checkoutToken = `tok_${randomUUID()}`;
      const tokenCiphertext = await oldVault.encrypt(checkoutToken, { tenantId: tenant.id, purpose: checkoutTokenPurpose(store.id) });
      await db.run(tenant.id, () =>
        db.tx.insert(schema.checkoutRequests).values({
          tenantId: tenant.id,
          storeId: store.id,
          idempotencyKey: `key-${randomUUID()}`,
          orderId: order.id,
          tokenCiphertext,
        }),
      );
    }
    return { tenantId: tenant.id, storeId: store.id, secret, credentialId, purpose: secretPurpose('pagarme', store.id), checkoutToken };
  }

  const storedSecret = (tenantId: string) =>
    db.run(tenantId, async () => (await db.tx.select({ value: schema.paymentCredentials.secretCiphertext }).from(schema.paymentCredentials))[0]!.value);
  const storedToken = (tenantId: string) =>
    db.run(tenantId, async () => (await db.tx.select({ value: schema.checkoutRequests.tokenCiphertext }).from(schema.checkoutRequests))[0]!.value);

  it('moves gateway secrets and checkout tokens to the active KEK, keeping them decryptable under the right context', async () => {
    const a = await seed(true);
    const b = await seed();
    const before = await storedSecret(a.tenantId);
    assert.equal(EnvelopeSecretVault.keyIdOf(before), 'old-1');

    const report = await rewrapSecrets(db, newVault, { batchSize: 100, dryRun: false, tenantIds: [a.tenantId, b.tenantId] });
    assert.deepEqual({ tenants: report.tenants, rewrapped: report.rewrapped, failed: report.failed.length, conflicts: report.conflicts }, { tenants: 2, rewrapped: 3, failed: 0, conflicts: 0 });
    assert.equal(report.activeKeyId, 'new-1');

    for (const seeded of [a, b]) {
      const current = await storedSecret(seeded.tenantId);
      assert.equal(EnvelopeSecretVault.keyIdOf(current), 'new-1');
      assert.equal(await newVault.decrypt(current, { tenantId: seeded.tenantId, purpose: seeded.purpose }), seeded.secret);
      // still bound to its tenant: another tenant cannot read it
      await assert.rejects(newVault.decrypt(current, { tenantId: a.tenantId === seeded.tenantId ? b.tenantId : a.tenantId, purpose: seeded.purpose }));
    }
    const token = await storedToken(a.tenantId);
    assert.equal(EnvelopeSecretVault.keyIdOf(token), 'new-1');
    assert.equal(await newVault.decrypt(token, { tenantId: a.tenantId, purpose: checkoutTokenPurpose(a.storeId) }), a.checkoutToken);
    assert.ok(!JSON.stringify(report).includes(a.secret), 'the report never contains secrets');
  });

  it('is idempotent: a second run finds nothing left to move', async () => {
    const a = await seed();
    const options = { batchSize: 100, dryRun: false, tenantIds: [a.tenantId] };
    assert.equal((await rewrapSecrets(db, newVault, options)).rewrapped, 1);
    const afterFirst = await storedSecret(a.tenantId);
    const second = await rewrapSecrets(db, newVault, options);
    assert.equal(second.rewrapped, 0);
    assert.equal(await storedSecret(a.tenantId), afterFirst, 'rows already on the active KEK are not rewritten');
  });

  it('dry run proves the secrets can be read but writes nothing', async () => {
    const a = await seed();
    const before = await storedSecret(a.tenantId);
    const report = await rewrapSecrets(db, newVault, { batchSize: 100, dryRun: true, tenantIds: [a.tenantId] });
    assert.equal(report.dryRun, true);
    assert.equal(report.rewrapped, 1);
    assert.equal(await storedSecret(a.tenantId), before);

    // and it reveals a secret that could not be moved, without touching anything
    const onlyNew = new EnvelopeSecretVault([newKek], 'new-1');
    const blind = await rewrapSecrets(db, onlyNew, { batchSize: 100, dryRun: true, tenantIds: [a.tenantId] });
    assert.deepEqual(blind.failed, [{ table: 'payment_credentials', id: a.credentialId, reason: 'undecryptable' }]);
  });

  it('works through several batches per tenant and resumes after an interrupted run', async () => {
    const a = await seed();
    // two more credentials for the same tenant (other stores) so batch size 1 needs three rounds
    for (let i = 0; i < 2; i += 1) {
      const store = await new CreateStore(db, new DrizzleStoreRepository(db)).execute(a.tenantId, { name: `Extra ${i}`, slug: `rw-x${i}-${randomUUID().slice(0, 6)}` });
      await new SaveGatewayCredentials(db, new DrizzleGatewayCredentialRepository(db), oldVault).execute(a.tenantId, store.id, 'pagarme', { secretKey: `sk_test_${randomUUID().replace(/-/g, '')}` });
    }
    const b = await seed();
    const ordered = [a.tenantId, b.tenantId].sort();

    // "interrupted" run: only covers the first tenant
    const first = await rewrapSecrets(db, newVault, { batchSize: 1, dryRun: false, tenantIds: [ordered[0]!] });
    assert.equal(first.lastTenantId, ordered[0]);
    const untouched = ordered[1] === a.tenantId ? a : b;
    assert.equal(EnvelopeSecretVault.keyIdOf(await storedSecretOf(untouched.tenantId)), 'old-1');

    const resumed = await rewrapSecrets(db, newVault, { batchSize: 1, dryRun: false, tenantIds: ordered, afterTenantId: first.lastTenantId });
    assert.equal(resumed.tenants, 1);
    assert.equal(resumed.lastTenantId, ordered[1]);

    const everything = await db.run(a.tenantId, () => db.tx.select({ value: schema.paymentCredentials.secretCiphertext }).from(schema.paymentCredentials));
    assert.equal(everything.length, 3);
    assert.ok(everything.every((row) => EnvelopeSecretVault.keyIdOf(row.value) === 'new-1'));
  });

  async function storedSecretOf(tenantId: string) {
    return db.run(tenantId, async () => (await db.tx.select({ value: schema.paymentCredentials.secretCiphertext }).from(schema.paymentCredentials).limit(1))[0]!.value);
  }

  it('reports secrets it cannot read and keeps going with the rest', async () => {
    const good = await seed();
    const bad = await seed();
    // the bad tenant's secret was written by a KEK that is no longer configured
    const lost = await new EnvelopeSecretVault([new LocalKeyEncryptionKey('gone-1', randomBytes(32))], 'gone-1').encrypt('x'.repeat(20), { tenantId: bad.tenantId, purpose: bad.purpose });
    await db.run(bad.tenantId, () => db.tx.update(schema.paymentCredentials).set({ secretCiphertext: lost }).where(eq(schema.paymentCredentials.id, bad.credentialId)));

    const report = await rewrapSecrets(db, newVault, { batchSize: 100, dryRun: false, tenantIds: [good.tenantId, bad.tenantId] });
    assert.equal(report.rewrapped, 1);
    assert.deepEqual(report.failed, [{ table: 'payment_credentials', id: bad.credentialId, reason: 'undecryptable' }]);
    assert.equal(await storedSecret(bad.tenantId), lost, 'an unreadable secret is left exactly as it was');
    assert.equal(EnvelopeSecretVault.keyIdOf(await storedSecret(good.tenantId)), 'new-1');
  });

  it('never overwrites a secret that changed while it was being re-encrypted', async () => {
    const a = await seed();
    const replacement = await oldVault.encrypt('sk_test_rotated_by_the_tenant', { tenantId: a.tenantId, purpose: a.purpose });

    class RacingVault extends EnvelopeSecretVault {
      override async encrypt(...args: Parameters<EnvelopeSecretVault['encrypt']>) {
        // the tenant saves new credentials after the rewrap read the old ones
        await db.run(a.tenantId, () => db.tx.update(schema.paymentCredentials).set({ secretCiphertext: replacement }).where(eq(schema.paymentCredentials.id, a.credentialId)));
        return super.encrypt(...args);
      }
    }
    const report = await rewrapSecrets(db, new RacingVault([newKek, oldKek], 'new-1'), { batchSize: 100, dryRun: false, tenantIds: [a.tenantId] });
    assert.equal(report.conflicts, 1);
    assert.equal(report.rewrapped, 0);
    assert.equal(await storedSecret(a.tenantId), replacement);

    // the next run simply picks it up
    assert.equal((await rewrapSecrets(db, newVault, { batchSize: 100, dryRun: false, tenantIds: [a.tenantId] })).rewrapped, 1);
  });

  it('leaves the secrets of tenants outside the requested set alone (tenant-scoped transactions)', async () => {
    const [a, b] = [await seed(), await seed()];
    await rewrapSecrets(db, newVault, { batchSize: 100, dryRun: false, tenantIds: [a.tenantId] });
    assert.equal(EnvelopeSecretVault.keyIdOf(await storedSecret(a.tenantId)), 'new-1');
    assert.equal(EnvelopeSecretVault.keyIdOf(await storedSecret(b.tenantId)), 'old-1');
  });
});

describe('kek:rewrap arguments', () => {
  it('parses and validates the flags', () => {
    const tenant = randomUUID();
    assert.deepEqual(parseArguments([]), { dryRun: false, batchSize: 100 });
    assert.deepEqual(parseArguments(['--dry-run', '--batch-size=25', `--after=${tenant}`, `--tenant=${tenant}`]), { dryRun: true, batchSize: 25, afterTenantId: tenant, tenantIds: [tenant] });
    assert.throws(() => parseArguments(['--batch-size=0']), /batch-size/);
    assert.throws(() => parseArguments(['--batch-size=abc']), /batch-size/);
    assert.throws(() => parseArguments(['--after=nope']), /UUID/);
    assert.throws(() => parseArguments(['--tenant=nope']), /UUID/);
    assert.throws(() => parseArguments(['--wipe']), /Unknown argument/);
  });
});
