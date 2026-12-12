import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import { hostOf, matchQuality, parseAdminSearchQuery, rankAdminSearch, SearchAdmin, type AdminSearchHit, type AdminSearchQuery } from './admin-search';

const tenant = { id: '11111111-1111-4111-8111-111111111111', name: 'Casa del Raro', status: 'active' as const };
const store = { id: '22222222-2222-4222-8222-222222222222', name: 'Teste', slug: 'teste' };

const hit = (overrides: Partial<AdminSearchHit>): AdminSearchHit => ({
  kind: 'store',
  key: store.id,
  label: store.name,
  detail: null,
  field: 'store_slug',
  value: store.slug,
  tenant,
  store,
  ...overrides,
});

describe('parseAdminSearchQuery', () => {
  it('trims, lower-cases and escapes LIKE wildcards', () => {
    const query = parseAdminSearchQuery('  50%_off\\X  ');
    assert.equal(query.term, '50%_off\\x');
    assert.equal(query.like, '%50\\%\\_off\\\\x%');
    assert.equal(query.id, null);
  });

  it('rejects fewer than 2 or more than 100 characters, and non-strings', () => {
    for (const q of ['a', '  b  ', '', 'x'.repeat(101), undefined, ['ab']]) assert.throws(() => parseAdminSearchQuery(q), ValidationError, String(q));
    assert.equal(parseAdminSearchQuery('ab').term, 'ab');
    assert.equal(parseAdminSearchQuery('x'.repeat(100)).term.length, 100);
  });

  it('recognises a pasted uuid', () => {
    assert.equal(parseAdminSearchQuery(` ${tenant.id.toUpperCase()} `).id, tenant.id);
  });

  it('reduces a pasted URL to its host for hostnames and origins', () => {
    const query = parseAdminSearchQuery('https://CasaDelRaro.vercel.app/produtos?x=1');
    assert.equal(query.host, 'casadelraro.vercel.app');
    assert.equal(query.hostLike, '%casadelraro.vercel.app%');
    assert.equal(hostOf('loja.com.br:8443'), 'loja.com.br');
    assert.equal(hostOf('teste'), 'teste');
  });
});

describe('matchQuality', () => {
  const query = (q: string): AdminSearchQuery => parseAdminSearchQuery(q);

  it('is case-insensitive and tells exact, prefix and partial apart', () => {
    assert.equal(matchQuality({ field: 'store_slug', value: 'Teste' }, query('teste')), 'exact');
    assert.equal(matchQuality({ field: 'store_slug', value: 'teste-2' }, query('teste')), 'prefix');
    assert.equal(matchQuality({ field: 'store_slug', value: 'meu-teste' }, query('teste')), 'partial');
  });

  it('compares origins and hostnames by host, whatever the scheme or path typed', () => {
    assert.equal(matchQuality({ field: 'allowed_origin', value: 'https://casadelraro.vercel.app' }, query('casadelraro.vercel.app')), 'exact');
    assert.equal(matchQuality({ field: 'allowed_origin', value: 'https://casadelraro.vercel.app' }, query('https://casadelraro.vercel.app/')), 'exact');
    assert.equal(matchQuality({ field: 'domain_hostname', value: 'loja.com.br' }, query('http://loja.com.br/x')), 'exact');
    assert.equal(matchQuality({ field: 'domain_hostname', value: 'loja.com.br' }, query('loja')), 'prefix');
    assert.equal(matchQuality({ field: 'store_name', value: 'https://x.com' }, query('x.com')), 'partial');
  });
});

describe('rankAdminSearch', () => {
  it('puts exact matches first across kinds, then prefix, then partial', () => {
    const query = parseAdminSearchQuery('teste');
    const results = rankAdminSearch(
      [
        hit({ kind: 'tenant', key: 't2', label: 'Meu teste', field: 'tenant_name', value: 'Meu teste', store: null }),
        hit({ kind: 'member', key: 'm1', label: 'teste@x.com', field: 'member_email', value: 'teste@x.com', store: null, detail: 'owner' }),
        hit({}),
      ],
      query,
    );
    assert.deepEqual(results.map((result) => [result.kind, result.matched.exact]), [['store', true], ['member', false], ['tenant', false]]);
    assert.deepEqual(results[0], { kind: 'store', label: 'Teste', detail: null, tenant, store, matched: { field: 'store_slug', value: 'teste', exact: true } });
  });

  it('lists an entity once, with its best match (a former slug beats a partial name)', () => {
    const query = parseAdminSearchQuery('teste');
    const results = rankAdminSearch(
      [hit({ field: 'store_name', value: 'Loja teste', label: 'Loja teste' }), hit({ field: 'store_former_slug', value: 'teste', label: 'Loja teste' })],
      query,
    );
    assert.equal(results.length, 1);
    assert.deepEqual(results[0]!.matched, { field: 'store_former_slug', value: 'teste', exact: true });
  });

  it('keeps entities of different kinds that share a key, and caps each kind', () => {
    const query = parseAdminSearchQuery('loja');
    const stores = Array.from({ length: 5 }, (_, index) => hit({ key: `s${index}`, label: `loja ${index}`, field: 'store_name', value: `loja ${index}` }));
    const results = rankAdminSearch([...stores, hit({ kind: 'tenant', key: 's0', label: 'loja', field: 'tenant_name', value: 'loja', store: null })], query, 3);
    assert.equal(results.filter((result) => result.kind === 'store').length, 3);
    assert.equal(results[0]!.kind, 'tenant');
    assert.deepEqual(results.filter((result) => result.kind === 'store').map((result) => result.label), ['loja 0', 'loja 1', 'loja 2']);
  });
});

describe('SearchAdmin', () => {
  it('validates before reading, reads in the system scope and ranks', async () => {
    const calls: string[] = [];
    const runner: TenantTransactionRunner = {
      run: () => Promise.reject(new Error('tenant scope')),
      runAsUser: () => Promise.reject(new Error('user scope')),
      runAsSystem: (work) => {
        calls.push('system');
        return work();
      },
    };
    const reader = {
      search: async (query: AdminSearchQuery, limit: number) => {
        calls.push(`search:${query.term}:${limit}`);
        return [hit({ field: 'store_name', value: 'Teste' })];
      },
    };
    const useCase = new SearchAdmin(runner, reader);
    await assert.rejects(useCase.execute({ q: ' a ' }), ValidationError);
    assert.deepEqual(calls, []);
    const response = await useCase.execute({ q: 'TESTE' });
    assert.deepEqual(calls, ['system', 'search:teste:20']);
    assert.equal(response.query, 'teste');
    assert.equal(response.results[0]!.matched.exact, true);
  });
});
