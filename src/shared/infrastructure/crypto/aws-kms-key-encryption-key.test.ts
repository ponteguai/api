import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { AwsKmsKeyEncryptionKey, createAwsKmsApi, kmsKekId, type KmsApi } from './aws-kms-key-encryption-key';
import { DecryptionError, EnvelopeSecretVault } from './envelope-secret-vault';
import { createSecretVault, type KekEnv } from './kek-factory';
import { KeyManagementError } from './key-encryption-key';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ctx = { tenantId: TENANT_A, purpose: 'gateway-secret:pagarme:store-1' };

const KEY_A = 'arn:aws:kms:us-east-1:123456789012:key/aaaaaaaa-0000-4000-8000-000000000001';
const KEY_B = 'alias/ponteguai-secrets';

class AwsError extends Error {
  constructor(name: string, message = name) {
    super(message);
    this.name = name;
  }
}

interface Call {
  op: 'encrypt' | 'decrypt';
  keyId: string;
  encryptionContext: Record<string, string>;
}

/** Behaves like KMS for symmetric keys: the context is authenticated, and a blob only opens under its own key. */
class FakeKms implements KmsApi {
  readonly calls: Call[] = [];
  failWith: Error | null = null;
  private readonly keys = new Map<string, Buffer>();

  private material(keyId: string): Buffer {
    let key = this.keys.get(keyId);
    if (!key) {
      key = randomBytes(32);
      this.keys.set(keyId, key);
    }
    return key;
  }

  private static aad(context: Record<string, string>): Buffer {
    return Buffer.from(JSON.stringify(Object.entries(context).sort()));
  }

  encrypt({ keyId, plaintext, encryptionContext }: Parameters<KmsApi['encrypt']>[0]): ReturnType<KmsApi['encrypt']> {
    this.calls.push({ op: 'encrypt', keyId, encryptionContext });
    if (this.failWith) return Promise.reject(this.failWith);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.material(keyId), iv);
    cipher.setAAD(FakeKms.aad(encryptionContext));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Promise.resolve({ ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]) });
  }

  decrypt({ keyId, ciphertext, encryptionContext }: Parameters<KmsApi['decrypt']>[0]): ReturnType<KmsApi['decrypt']> {
    this.calls.push({ op: 'decrypt', keyId, encryptionContext });
    if (this.failWith) return Promise.reject(this.failWith);
    try {
      const blob = Buffer.from(ciphertext);
      const decipher = createDecipheriv('aes-256-gcm', this.material(keyId), blob.subarray(0, 12));
      decipher.setAAD(FakeKms.aad(encryptionContext));
      decipher.setAuthTag(blob.subarray(12, 28));
      return Promise.resolve({ plaintext: Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]) });
    } catch {
      return Promise.reject(new AwsError('InvalidCiphertextException'));
    }
  }
}

const vaultFor = (kms: FakeKms, awsKeyId = KEY_A) => {
  const kek = new AwsKmsKeyEncryptionKey(awsKeyId, kms);
  return { kek, vault: new EnvelopeSecretVault([kek], kek.keyId) };
};

describe('AwsKmsKeyEncryptionKey', () => {
  it('wraps the data key under KMS with tenant and purpose as the EncryptionContext', async () => {
    const kms = new FakeKms();
    const { vault } = vaultFor(kms);
    const encrypted = await vault.encrypt('sk_live_abc123', ctx);
    assert.ok(encrypted.startsWith(`v1.${kmsKekId(KEY_A)}.`));
    assert.ok(!encrypted.includes('sk_live_abc123'));
    assert.equal(await vault.decrypt(encrypted, ctx), 'sk_live_abc123');

    assert.deepEqual(
      kms.calls.map((call) => [call.op, call.keyId]),
      [
        ['encrypt', KEY_A],
        ['decrypt', KEY_A],
      ],
    );
    for (const call of kms.calls) {
      assert.deepEqual(call.encryptionContext, { tenant: TENANT_A, purpose: ctx.purpose, aad: `${TENANT_A}:${ctx.purpose}` });
    }
  });

  it('refuses to unwrap for another tenant or purpose (KMS rejects the context)', async () => {
    const kms = new FakeKms();
    const { vault } = vaultFor(kms);
    const encrypted = await vault.encrypt('secret', ctx);
    await assert.rejects(vault.decrypt(encrypted, { ...ctx, tenantId: TENANT_B }), DecryptionError);
    await assert.rejects(vault.decrypt(encrypted, { ...ctx, purpose: 'checkout-token:store-1' }), DecryptionError);
  });

  it('routes each ciphertext to the key that wrapped it and keeps old keys readable after rotation', async () => {
    const kms = new FakeKms();
    const oldKek = new AwsKmsKeyEncryptionKey(KEY_A, kms);
    const newKek = new AwsKmsKeyEncryptionKey(KEY_B, kms);
    const legacy = await new EnvelopeSecretVault([oldKek], oldKek.keyId).encrypt('secret', ctx);

    const rotated = new EnvelopeSecretVault([newKek, oldKek], newKek.keyId);
    kms.calls.length = 0;
    assert.equal(await rotated.decrypt(legacy, ctx), 'secret');
    assert.equal(kms.calls[0]?.keyId, KEY_A);

    const fresh = await rotated.encrypt('secret', ctx);
    assert.ok(fresh.startsWith(`v1.${newKek.keyId}.`));
    assert.equal(kms.calls.at(-1)?.keyId, KEY_B);
    assert.equal(EnvelopeSecretVault.keyIdOf(legacy), oldKek.keyId);
    assert.equal(EnvelopeSecretVault.keyIdOf(fresh), newKek.keyId);

    // once the old key is no longer configured its ciphertexts cannot be read
    await assert.rejects(new EnvelopeSecretVault([newKek], newKek.keyId).decrypt(legacy, ctx), DecryptionError);
  });

  it('does not let a ciphertext wrapped under one key be opened by another configured key', async () => {
    const kms = new FakeKms();
    const a = new AwsKmsKeyEncryptionKey(KEY_A, kms);
    const b = new AwsKmsKeyEncryptionKey(KEY_B, kms);
    const [version, , wrapped, payload] = (await new EnvelopeSecretVault([a], a.keyId).encrypt('secret', ctx)).split('.');
    const relabelled = [version, b.keyId, wrapped, payload].join('.');
    await assert.rejects(new EnvelopeSecretVault([a, b], a.keyId).decrypt(relabelled, ctx), DecryptionError);
  });

  it('reports outages as retryable key-service errors without leaking provider details', async () => {
    const kms = new FakeKms();
    const { vault } = vaultFor(kms);
    const encrypted = await vault.encrypt('secret', ctx);

    kms.failWith = new AwsError('ThrottlingException', `Rate exceeded for ${KEY_A} in account 123456789012`);
    const failure = await vault.decrypt(encrypted, ctx).then(
      () => assert.fail('should have failed'),
      (error: unknown) => error,
    );
    assert.ok(failure instanceof KeyManagementError);
    assert.equal(failure.kind, 'unavailable');
    assert.ok(!failure.message.includes('123456789012'));
    assert.ok(!failure.message.includes('aaaaaaaa'));
    assert.match(failure.message, /ThrottlingException/);

    kms.failWith = new AwsError('AccessDeniedException', `User arn:aws:iam::123456789012:role/x is not authorized on ${KEY_A}`);
    await assert.rejects(vault.encrypt('secret', ctx), (error: unknown) => error instanceof KeyManagementError && error.kind === 'unavailable' && !error.message.includes('arn:'));
  });

  it('treats a malformed KMS answer as unusable rather than trusting it', async () => {
    const kms = new FakeKms();
    const { vault, kek } = vaultFor(kms);
    const encrypted = await vault.encrypt('secret', ctx);
    kms.decrypt = () => Promise.resolve({ plaintext: Buffer.alloc(5) });
    await assert.rejects(vault.decrypt(encrypted, ctx), DecryptionError);
    kms.encrypt = () => Promise.resolve({});
    await assert.rejects(kek.wrap(Buffer.alloc(32), ctx), (error: unknown) => error instanceof KeyManagementError && error.kind === 'unavailable');
  });
});

describe('createAwsKmsApi', () => {
  it('sends Encrypt/Decrypt commands with the key, the context and a timeout, using the default credential chain', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown>; hasSignal: boolean }> = [];
    const api = createAwsKmsApi('us-east-1', {
      send: ((command: { constructor: { name: string }; input: Record<string, unknown> }, options?: { abortSignal?: AbortSignal }) => {
        sent.push({ name: command.constructor.name, input: command.input, hasSignal: Boolean(options?.abortSignal) });
        return Promise.resolve({ CiphertextBlob: Buffer.from('blob'), Plaintext: Buffer.alloc(32) });
      }) as never,
    });
    const encryptionContext = { tenant: TENANT_A, purpose: 'p', aad: `${TENANT_A}:p` };
    assert.deepEqual(Buffer.from((await api.encrypt({ keyId: KEY_A, plaintext: Buffer.alloc(32), encryptionContext })).ciphertext!), Buffer.from('blob'));
    assert.equal((await api.decrypt({ keyId: KEY_A, ciphertext: Buffer.from('blob'), encryptionContext })).plaintext?.length, 32);

    assert.deepEqual(
      sent.map((entry) => [entry.name, entry.input.KeyId, entry.input.EncryptionContext, entry.hasSignal]),
      [
        ['EncryptCommand', KEY_A, encryptionContext, true],
        ['DecryptCommand', KEY_A, encryptionContext, true],
      ],
    );
  });
});

describe('createSecretVault', () => {
  const masterKey = randomBytes(32).toString('base64');
  const env = (overrides: Partial<KekEnv> = {}): KekEnv => ({
    NODE_ENV: 'development',
    MASTER_KEY: masterKey,
    MASTER_KEY_ID: 'local-1',
    KEK_PROVIDER: 'local',
    AWS_KMS_PREVIOUS_KEY_IDS: [],
    ALLOW_LOCAL_KEK: 'false',
    ...overrides,
  });

  it('migrates from the local KEK to KMS: old secrets still decrypt, new ones are wrapped by KMS', async () => {
    const kms = new FakeKms();
    const legacy = await createSecretVault(env()).vault.encrypt('secret', ctx);
    assert.ok(legacy.startsWith('v1.local-1.'));

    const migrated = createSecretVault(env({ KEK_PROVIDER: 'aws-kms', AWS_KMS_KEY_ID: KEY_A, AWS_REGION: 'us-east-1' }), { kms });
    assert.equal(migrated.provider, 'aws-kms');
    assert.equal(await migrated.vault.decrypt(legacy, ctx), 'secret');
    assert.equal(migrated.vault.activeKeyId, kmsKekId(KEY_A));
    assert.ok((await migrated.vault.encrypt('secret', ctx)).startsWith(`v1.${kmsKekId(KEY_A)}.`));
  });

  it('keeps previous KMS keys readable when the key changes', async () => {
    const kms = new FakeKms();
    const first = createSecretVault(env({ KEK_PROVIDER: 'aws-kms', AWS_KMS_KEY_ID: KEY_A, AWS_REGION: 'us-east-1' }), { kms });
    const old = await first.vault.encrypt('secret', ctx);
    const rotated = createSecretVault(env({ KEK_PROVIDER: 'aws-kms', AWS_KMS_KEY_ID: KEY_B, AWS_KMS_PREVIOUS_KEY_IDS: [KEY_A, KEY_A], AWS_REGION: 'us-east-1' }), { kms });
    assert.equal(await rotated.vault.decrypt(old, ctx), 'secret');
    assert.equal(rotated.vault.activeKeyId, kmsKekId(KEY_B));
  });

  it('warns loudly when production runs on the local KEK, and not otherwise', () => {
    assert.equal(createSecretVault(env()).warnings.length, 0);
    const production = createSecretVault(env({ NODE_ENV: 'production', ALLOW_LOCAL_KEK: 'true' }));
    assert.equal(production.warnings.length, 1);
    assert.match(production.warnings[0]!, /MASTER_KEY/);
    assert.ok(!production.warnings[0]!.includes(masterKey));
  });

  it('refuses KMS without a key and region', () => {
    assert.throws(() => createSecretVault(env({ KEK_PROVIDER: 'aws-kms' }), { kms: new FakeKms() }), /AWS_KMS_KEY_ID/);
  });
});
