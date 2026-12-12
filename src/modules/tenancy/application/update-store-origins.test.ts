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
  it('refuses allowed origins while the store has a custom domain', async () => {
    const { update, stored } = setup(true);
    await assert.rejects(update.execute(TENANT, STORE, { allowedOrigins: ['https://loja.exemplo.com.br'] }), BusinessRuleError);
    assert.deepEqual(stored().allowedOrigins, []);
  });

  it('accepts allowed origins without a custom domain, and clearing them with one', async () => {
    const free = setup(false);
    assert.deepEqual((await free.update.execute(TENANT, STORE, { allowedOrigins: ['https://loja.exemplo.com.br'] })).allowedOrigins, ['https://loja.exemplo.com.br']);
    const withDomain = setup(true);
    assert.deepEqual((await withDomain.update.execute(TENANT, STORE, { allowedOrigins: [] })).allowedOrigins, []);
  });
});
