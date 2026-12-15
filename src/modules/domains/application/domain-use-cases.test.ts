import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusinessRuleError, ConflictError, GatewayError, NotFoundError } from '../../../shared/domain/errors';
import type { DomainProvisioner, ProvisionResult, StoreDomainRepository, StorefrontDirectory } from './ports';
import type { StoreDomain } from '../domain/store-domain';
import { AddStoreDomain, ListStoreDomains, RemoveStoreDomain, ResolveStorefront, VerifyStoreDomain } from './use-cases';

const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const TENANT = '00000000-0000-4000-8000-000000000001';
const STORE = '00000000-0000-4000-8000-000000000002';

class MemoryDomains implements StoreDomainRepository {
  readonly rows = new Map<string, StoreDomain>();
  failNextUpdate = false;
  mainAddress: string | null = null;
  externalFrontendUrl(): Promise<string | null> {
    return Promise.resolve(this.mainAddress);
  }
  insert(domain: StoreDomain): Promise<void> {
    if ([...this.rows.values()].some((row) => row.hostname === domain.hostname)) return Promise.reject(new ConflictError('in use'));
    this.rows.set(domain.id, domain);
    return Promise.resolve();
  }
  update(domain: StoreDomain): Promise<void> {
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      return Promise.reject(new Error('db down'));
    }
    this.rows.set(domain.id, domain);
    return Promise.resolve();
  }
  findById(_storeId: string, id: string): Promise<StoreDomain | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
  listForStore(): Promise<StoreDomain[]> {
    return Promise.resolve([...this.rows.values()]);
  }
  delete(id: string): Promise<void> {
    this.rows.delete(id);
    return Promise.resolve();
  }
}

class ScriptedProvisioner implements DomainProvisioner {
  readonly provider = 'vercel' as const;
  readonly removed: string[] = [];
  next: ProvisionResult = { providerId: 'x', status: 'pending', dnsInstructions: [{ type: 'CNAME', host: 'loja.cliente.com.br', value: 'cname.vercel-dns.com', purpose: 'p' }], statusReason: 'waiting for DNS' };
  failRemove = false;
  register = () => Promise.resolve(this.next);
  check = () => Promise.resolve(this.next);
  remove(domain: { hostname: string }): Promise<'removed'> {
    if (this.failRemove) return Promise.reject(new GatewayError('provider down'));
    this.removed.push(domain.hostname);
    return Promise.resolve('removed');
  }
}

describe('ResolveStorefront with an external frontend', () => {
  const settings = (externalFrontendUrl: string | null) => ({ description: null, logoUrl: null, primaryColor: null, contactEmail: null, contactPhone: null, externalFrontendUrl, allowedOrigins: [] as string[], notifyBuyersOnShipment: true, notifyBuyersOnRefund: true, notifyBuyersWhatsappOnOrder: false, notifyBuyersWhatsappOnShipment: false, notifyBuyersWhatsappOnRefund: false, notifyBuyersWhatsappOnUnpaid: false, handoffAlertPhone: null, notifyBuyersReviewEmail: true, notifyBuyersReviewWhatsapp: false, banners: [] });
  const resolverFor = (externalFrontendUrl: string | null, customHostname: string | null) => {
    const store = { tenantId: 't', storeId: 's', slug: 'loja-x', name: 'Loja X', status: 'active' as const, customHostname, settings: settings(externalFrontendUrl) };
    const directory: StorefrontDirectory = {
      findByHostname: () => Promise.resolve(store),
      findBySlug: () => Promise.resolve({ ...store, matchedSlug: 'loja-x' }),
      findByAllowedOrigin: () => Promise.resolve(null),
    };
    return new ResolveStorefront(runner, directory, 'plat.com');
  };

  it('points the platform address to the external frontend and drops the custom domain', async () => {
    const found = await resolverFor('https://loja.exemplo.com.br', 'loja.cliente.com.br').execute({ host: 'plat.com', slug: 'loja-x' });
    assert.deepEqual([found?.externalFrontendUrl, found?.customDomain], ['https://loja.exemplo.com.br', null]);
  });

  it('does not serve the store on a custom domain', async () => {
    assert.equal(await resolverFor('https://loja.exemplo.com.br', 'loja.cliente.com.br').execute({ host: 'loja.cliente.com.br' }), null);
  });

  it('serves a store without an external frontend as before, with or without a custom domain', async () => {
    const byHost = await resolverFor(null, 'loja.cliente.com.br').execute({ host: 'loja.cliente.com.br' });
    assert.deepEqual([byHost?.slug, byHost?.externalFrontendUrl], ['loja-x', null]);
    const bySlug = await resolverFor(null, 'loja.cliente.com.br').execute({ host: 'plat.com', slug: 'loja-x' });
    assert.deepEqual([bySlug?.customDomain, bySlug?.externalFrontendUrl], ['loja.cliente.com.br', null]);
  });
});

describe('store domain use cases', () => {
  const setup = () => {
    const domains = new MemoryDomains();
    const provisioner = new ScriptedProvisioner();
    return { domains, provisioner, add: new AddStoreDomain(runner, domains, provisioner, 'plat.com'), verify: new VerifyStoreDomain(runner, domains, provisioner), remove: new RemoveStoreDomain(runner, domains, provisioner) };
  };

  it('add stores and returns the provider\'s DNS instructions, status and reason', async () => {
    const { add, domains } = setup();
    const added = await add.execute(TENANT, STORE, 'Loja.Cliente.com.br');
    assert.equal(added.status, 'pending');
    assert.equal(added.statusReason, 'waiting for DNS');
    assert.deepEqual(added.dnsInstructions.map((record) => [record.type, record.host, record.value]), [['CNAME', 'loja.cliente.com.br', 'cname.vercel-dns.com']]);
    assert.equal(added.provider, 'vercel');
    assert.equal(added.verifiedAt, null);
    assert.deepEqual(await new ListStoreDomains(runner, domains).execute(TENANT, STORE), [added]);
  });

  it('verify refreshes the instructions and reason, activates, and clears the reason', async () => {
    const { add, verify, provisioner } = setup();
    const added = await add.execute(TENANT, STORE, 'loja.cliente.com.br');
    provisioner.next = { providerId: 'x', status: 'pending', dnsInstructions: [{ type: 'TXT', host: '_vercel.cliente.com.br', value: 'vc-domain-verify=x', purpose: 'p' }], statusReason: 'TXT not found yet' };
    const pending = await verify.execute(TENANT, STORE, added.id);
    assert.deepEqual([pending.status, pending.statusReason, pending.dnsInstructions[0]!.type], ['pending', 'TXT not found yet', 'TXT']);

    provisioner.next = { providerId: 'x', status: 'active', dnsInstructions: [], statusReason: null };
    const active = await verify.execute(TENANT, STORE, added.id);
    assert.deepEqual([active.status, active.statusReason], ['active', null]);
    assert.ok(active.verifiedAt);
    await assert.rejects(verify.execute(TENANT, STORE, '00000000-0000-4000-8000-0000000000ff'), NotFoundError);
  });

  it('add detaches the hostname from the provider when it cannot be stored, and records a refused domain as failed', async () => {
    const { add, domains, provisioner } = setup();
    domains.failNextUpdate = true;
    await assert.rejects(add.execute(TENANT, STORE, 'loja.cliente.com.br'), /db down/);
    assert.deepEqual(provisioner.removed, ['loja.cliente.com.br']);

    provisioner.next = { providerId: null, status: 'failed', dnsInstructions: [], statusReason: 'This is not a valid domain name for a store' };
    const failed = await add.execute(TENANT, STORE, 'outra.cliente.com.br');
    assert.deepEqual([failed.status, failed.dnsInstructions], ['failed', []]);
  });

  it('add refuses a custom domain while the store has an external frontend', async () => {
    const { add, domains, provisioner } = setup();
    domains.mainAddress = 'https://loja.exemplo.com.br';
    await assert.rejects(add.execute(TENANT, STORE, 'loja.cliente.com.br'), BusinessRuleError);
    assert.equal(domains.rows.size, 0);
    assert.deepEqual(provisioner.removed, []);
  });

  it('remove releases the hostname at the provider first and keeps the domain when that fails', async () => {
    const { add, remove, domains, provisioner } = setup();
    const added = await add.execute(TENANT, STORE, 'loja.cliente.com.br');

    provisioner.failRemove = true;
    await assert.rejects(remove.execute(TENANT, STORE, added.id), GatewayError);
    assert.equal(domains.rows.size, 1, 'nothing was deleted');

    provisioner.failRemove = false;
    await remove.execute(TENANT, STORE, added.id);
    assert.equal(domains.rows.size, 0);
    assert.deepEqual(provisioner.removed, ['loja.cliente.com.br']);
  });
});
