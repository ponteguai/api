import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import type { AuditEntry } from '../../audit/domain/audit';
import { sanitizeChanges } from '../../audit/domain/audit';
import { InMemoryCredentials, plainVault } from './testing/in-memory';
import { GetGatewayCredentialStatus, SaveGatewayCredentials, secretPurpose } from './use-cases';

const runner: TenantTransactionRunner = { run: (_tenant, work) => work(), runAsUser: (_user, work) => work(), runAsSystem: (work) => work() };
const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '5a6b7c8d-1e2f-4a3b-8c4d-9e0f1a2b3c4d';

function setup() {
  const credentials = new InMemoryCredentials();
  const audited: AuditEntry[] = [];
  const audit: AuditLogger = { ...NO_AUDIT, record: (entry) => (audited.push(entry), Promise.resolve()) };
  return {
    credentials,
    audited,
    save: new SaveGatewayCredentials(runner, credentials, plainVault, 'https://api.example.com', undefined, undefined, audit),
    status: new GetGatewayCredentialStatus(runner, credentials),
  };
}

describe('gateway credentials mode', () => {
  it('derives test for a sandbox key, stores it next to the ciphertext and reports it without ever returning the key', async () => {
    const { save, status, credentials } = setup();
    const saved = await save.execute(TENANT, STORE, 'pagarme', { secretKey: '  sk_test_0123456789abcdef ' });
    assert.equal(saved.mode, 'test');
    assert.equal(credentials.rows[0]!.mode, 'test');
    assert.equal(credentials.rows[0]!.secretCiphertext, `enc:sk_test_0123456789abcdef`);

    const reported = await status.execute(TENANT, STORE, 'pagarme');
    assert.equal(reported.mode, 'test');
    assert.ok(!JSON.stringify(reported).includes('sk_test_') && !JSON.stringify(saved).includes('sk_test_'));
  });

  it('is live for anything else, null while not configured, and recomputed when the keys are saved again', async () => {
    const { save, status, credentials } = setup();
    assert.deepEqual([(await status.execute(TENANT, STORE, 'pagarme')).configured, (await status.execute(TENANT, STORE, 'pagarme')).mode], [false, null]);

    assert.equal((await save.execute(TENANT, STORE, 'pagarme', { secretKey: 'sk_live_0123456789abcdef' })).mode, 'live');
    assert.equal((await status.execute(TENANT, STORE, 'pagarme')).mode, 'live');
    assert.equal((await save.execute(TENANT, STORE, 'pagarme', { secretKey: 'SK_TEST_0123456789abcdef' })).mode, 'live', 'unknown shapes are live');

    await save.execute(TENANT, STORE, 'pagarme', { secretKey: 'sk_test_0123456789abcdef' });
    assert.equal((await status.execute(TENANT, STORE, 'pagarme')).mode, 'test');
    assert.equal(credentials.rows.length, 1, 'one row per store and provider');
  });

  it('audits the mode change (before/after) and nothing secret, through the allowlist', async () => {
    const { save, audited } = setup();
    await save.execute(TENANT, STORE, 'pagarme', { secretKey: 'sk_live_0123456789abcdef' });
    await save.execute(TENANT, STORE, 'pagarme', { secretKey: 'sk_test_0123456789abcdef' });

    const [first, second] = audited;
    assert.equal(first!.changes!.mode && JSON.stringify(first!.changes!.mode), JSON.stringify({ before: null, after: 'live' }));
    assert.deepEqual(second!.changes!.mode, { before: 'live', after: 'test' });
    assert.match(second!.summary, /test mode/);
    const stored = sanitizeChanges('gateway_credentials', second!.changes);
    assert.deepEqual(stored, { provider: { after: 'pagarme' }, storeId: { after: STORE }, mode: { before: 'live', after: 'test' } });
    assert.ok(!JSON.stringify(audited).includes('0123456789abcdef'));
    assert.equal(secretPurpose('pagarme', STORE), `gateway-secret:pagarme:${STORE}`);
  });
});
