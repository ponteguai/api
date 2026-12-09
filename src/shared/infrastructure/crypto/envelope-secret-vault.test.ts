import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { DecryptionError, EnvelopeSecretVault } from './envelope-secret-vault';
import { LocalKeyEncryptionKey } from './local-key-encryption-key';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT_A, purpose: 'gateway-secret:pagarme:store-1' };

function vault(keyId = 'k1', key = randomBytes(32)) {
  const kek = new LocalKeyEncryptionKey(keyId, key);
  return { vault: new EnvelopeSecretVault([kek], keyId), kek };
}

describe('EnvelopeSecretVault', () => {
  it('round-trips a secret', async () => {
    const { vault: v } = vault();
    const encrypted = await v.encrypt('sk_live_abc123', ctx);
    assert.ok(encrypted.startsWith('v1.k1.'));
    assert.ok(!encrypted.includes('sk_live_abc123'));
    assert.equal(await v.decrypt(encrypted, ctx), 'sk_live_abc123');
  });

  it('produces different ciphertexts for the same plaintext', async () => {
    const { vault: v } = vault();
    assert.notEqual(await v.encrypt('same', ctx), await v.encrypt('same', ctx));
  });

  it('rejects decryption under another tenant', async () => {
    const { vault: v } = vault();
    const encrypted = await v.encrypt('secret', ctx);
    await assert.rejects(v.decrypt(encrypted, { ...ctx, tenantId: TENANT_B }), DecryptionError);
  });

  it('rejects decryption under another purpose', async () => {
    const { vault: v } = vault();
    const encrypted = await v.encrypt('secret', ctx);
    await assert.rejects(v.decrypt(encrypted, { ...ctx, purpose: 'other' }), DecryptionError);
  });

  it('rejects tampered payloads and malformed input', async () => {
    const { vault: v } = vault();
    const [version, kid, wrapped, payload] = (await v.encrypt('secret', ctx)).split('.');
    const bytes = Buffer.from(payload!, 'base64url');
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    const tampered = [version, kid, wrapped, bytes.toString('base64url')].join('.');
    await assert.rejects(v.decrypt(tampered, ctx), DecryptionError);
    await assert.rejects(v.decrypt('garbage', ctx), DecryptionError);
    await assert.rejects(v.decrypt('v2.k1.a.b', ctx), DecryptionError);
    await assert.rejects(v.decrypt('v1.unknown.a.b', ctx), DecryptionError);
  });

  it('decrypts old secrets after key rotation', async () => {
    const oldKek = new LocalKeyEncryptionKey('k1', randomBytes(32));
    const newKek = new LocalKeyEncryptionKey('k2', randomBytes(32));
    const before = new EnvelopeSecretVault([oldKek], 'k1');
    const legacy = await before.encrypt('secret', ctx);

    const after = new EnvelopeSecretVault([oldKek, newKek], 'k2');
    assert.equal(await after.decrypt(legacy, ctx), 'secret');
    assert.ok((await after.encrypt('secret', ctx)).startsWith('v1.k2.'));
  });

  it('fails to decrypt when the KEK material differs', async () => {
    const a = vault('k1').vault;
    const b = vault('k1').vault;
    await assert.rejects(b.decrypt(await a.encrypt('secret', ctx), ctx), DecryptionError);
  });

  it('validates configuration', () => {
    assert.throws(() => new LocalKeyEncryptionKey('k1', randomBytes(16)));
    const kek = new LocalKeyEncryptionKey('k1', randomBytes(32));
    assert.throws(() => new EnvelopeSecretVault([kek], 'missing'));
    assert.throws(() => new EnvelopeSecretVault([new LocalKeyEncryptionKey('bad.id', randomBytes(32))], 'bad.id'));
  });
});
