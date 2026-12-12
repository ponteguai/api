import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError } from '../../../shared/domain/errors';
import { newStore, type Store } from '../domain/tenancy';
import type { StoreRepository } from './ports';
import { UpdateStore } from './use-cases';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STORE = '00000000-0000-4000-8000-000000000002';
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

function setup(hasDomains: boolean) {
  let current: Store = newStore({ id: STORE, tenantId: TENANT, name: 'Loja', slug: 'loja' }, new Date(0));
  const repo = {
    findById: () => Promise.resolve(current),
    update: (store: Store) => {
      current = store;
      return Promise.resolve();
    },
    paymentsModes: () => Promise.resolve(new Map()),
    hasDomains: () => Promise.resolve(hasDomains),
  } as unknown as StoreRepository;
  return { update: new UpdateStore(runner, repo), stored: () => current };
}

describe('UpdateStore: external frontend and custom domain are exclusive', () => {
  it('refuses a main address while the store has a custom domain', async () => {
    const { update, stored } = setup(true);
    await assert.rejects(update.execute(TENANT, STORE, { externalFrontendUrl: 'https://loja.exemplo.com.br' }), BusinessRuleError);
    assert.equal(stored().externalFrontendUrl, null);
  });

  it('accepts a main address without a custom domain, and clearing it with one', async () => {
    const free = setup(false);
    const set = await free.update.execute(TENANT, STORE, { externalFrontendUrl: 'https://loja.exemplo.com.br', allowedOrigins: ['https://outra.exemplo.com.br'] });
    assert.deepEqual([set.externalFrontendUrl, set.allowedOrigins], ['https://loja.exemplo.com.br', ['https://outra.exemplo.com.br']]);
    const withDomain = setup(true);
    assert.equal((await withDomain.update.execute(TENANT, STORE, { externalFrontendUrl: null })).externalFrontendUrl, null);
  });
});
