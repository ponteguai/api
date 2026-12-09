import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import {
  deriveCredentialMode,
  generateWebhookCredentials,
  hashWebhookPassword,
  parseApiKey,
  parseProvider,
  verifyWebhookPassword,
} from './gateway-credentials';

describe('deriveCredentialMode', () => {
  it('is test only for keys starting with the lowercase sk_test_ prefix (what the Pagar.me adapter sends to the sandbox)', () => {
    assert.equal(deriveCredentialMode('sk_test_0123456789abcdef'), 'test');
    assert.equal(deriveCredentialMode('sk_live_0123456789abcdef'), 'live');
    assert.equal(deriveCredentialMode('sk_0123456789abcdefghij'), 'live');
  });

  it('ignores surrounding whitespace, and treats other letter cases, odd prefixes and unknown shapes as live', () => {
    assert.equal(deriveCredentialMode('  sk_test_0123456789abcdef \n'), 'test');
    for (const live of ['SK_TEST_0123456789abcdef', 'Sk_Test_0123456789abcdef', 'sk_test0123456789abcdef', 'sk-test-0123456789abcdef', 'xsk_test_0123456789abcdef', ' pk_test_0123456789abcdef', 'ak_test_0123456789abcdef', 'test_sk_test_0123456789', '', 'sk_tes']) {
      assert.equal(deriveCredentialMode(live), 'live', live);
    }
  });

  it('only looks at the shape: the key never appears in the result', () => {
    assert.ok(['test', 'live'].includes(deriveCredentialMode('sk_test_SECRET_0123456789')));
  });
});

describe('webhook credentials', () => {
  it('generates unique credentials whose password verifies against the stored hash', () => {
    const a = generateWebhookCredentials();
    const b = generateWebhookCredentials();
    assert.notEqual(a.password, b.password);
    assert.notEqual(a.username, b.username);
    assert.equal(a.passwordHash, hashWebhookPassword(a.password));
    assert.ok(!a.passwordHash.includes(a.password));
    assert.equal(verifyWebhookPassword(a.passwordHash, a.password), true);
    assert.equal(verifyWebhookPassword(a.passwordHash, b.password), false);
    assert.equal(verifyWebhookPassword(a.passwordHash, ''), false);
  });
});

describe('input parsing', () => {
  it('accepts only supported providers', () => {
    assert.equal(parseProvider('pagarme'), 'pagarme');
    assert.throws(() => parseProvider('stripe'), ValidationError);
    assert.throws(() => parseProvider(undefined), ValidationError);
  });

  it('trims keys and rejects short or spaced ones', () => {
    assert.equal(parseApiKey('  sk_test_0123456789abcdef  ', 'secretKey'), 'sk_test_0123456789abcdef');
    assert.throws(() => parseApiKey('short', 'secretKey'), ValidationError);
    assert.throws(() => parseApiKey('sk test 0123456789abcdef', 'secretKey'), ValidationError);
    assert.throws(() => parseApiKey(123, 'secretKey'), ValidationError);
  });
});
