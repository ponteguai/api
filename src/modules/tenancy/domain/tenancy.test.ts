import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { normalizeSlug } from './slug';
import { newStore } from './tenancy';

describe('normalizeSlug', () => {
  it('normalizes case and whitespace', () => {
    assert.equal(normalizeSlug('  Loja-Do-Joao '), 'loja-do-joao');
  });

  it('rejects invalid shapes', () => {
    for (const bad of ['ab', 'a'.repeat(41), '-loja', 'loja-', 'lo--ja', 'lo ja', 'loja_x', 'lója', '', 5]) {
      assert.throws(() => normalizeSlug(bad), ValidationError, `expected ${String(bad)} to be rejected`);
    }
  });

  it('rejects reserved slugs', () => {
    for (const reserved of ['api', 'app', 'admin', 'WEBHOOKS', '_next', 'mcp', 'metrics', 'internal', 'privacidade', 'Termos']) {
      assert.throws(() => normalizeSlug(reserved), ValidationError);
    }
  });
});

describe('newStore', () => {
  it('builds an active store with a normalized slug', () => {
    const store = newStore({ id: 'id', tenantId: 't', name: ' Minha Loja ', slug: 'Minha-Loja' }, new Date(0));
    assert.equal(store.slug, 'minha-loja');
    assert.equal(store.name, 'Minha Loja');
    assert.equal(store.status, 'active');
  });
});
