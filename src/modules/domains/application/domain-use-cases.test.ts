import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConflictError, GatewayError, NotFoundError } from '../../../shared/domain/errors';
import type { DomainProvisioner, ProvisionResult, StoreDomainRepository } from './ports';
import type { StoreDomain } from '../domain/store-domain';
import { AddStoreDomain, ListStoreDomains, RemoveStoreDomain, VerifyStoreDomain } from './use-cases';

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
