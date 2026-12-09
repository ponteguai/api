import { BusinessRuleError } from '../../../shared/domain/errors';
import type { DomainProvisioner, ProvisionResult } from '../application/ports';

/**
 * Development and tests without a Vercel project: nothing is registered anywhere. Adding a domain leaves it `pending`
 * and the next verification marks it `active`, standing in for "the tenant set their DNS and the certificate is live".
 * Never used in production (see the domains module): there, without Vercel the feature is off.
 */
export class DevelopmentDomainProvisioner implements DomainProvisioner {
  readonly provider = 'development' as const;

  register(hostname: string): Promise<ProvisionResult> {
    return Promise.resolve({
      providerId: hostname,
      status: 'pending',
      dnsInstructions: [{ type: 'CNAME', host: hostname, value: 'development.invalid', purpose: 'Development adapter: no DNS change is needed, verifying marks the domain active' }],
      statusReason: 'Development adapter: verify to mark this domain active',
    });
  }

  check(domain: { hostname: string }): Promise<ProvisionResult> {
    return Promise.resolve({
      providerId: domain.hostname,
      status: 'active',
      dnsInstructions: [{ type: 'CNAME', host: domain.hostname, value: 'development.invalid', purpose: 'Development adapter: no DNS change is needed' }],
      statusReason: null,
    });
  }

  remove(): Promise<'removed'> {
    return Promise.resolve('removed');
  }
}

/** Production without a Vercel project: custom domains are off. */
export class UnavailableDomainProvisioner implements DomainProvisioner {
  readonly provider = 'vercel' as const;

  register(): Promise<ProvisionResult> {
    return Promise.reject(new BusinessRuleError('custom domains are not enabled on this deployment'));
  }

  check(): Promise<ProvisionResult> {
    return Promise.reject(new BusinessRuleError('custom domains are not enabled on this deployment'));
  }

  // Rows that exist without a configured provider can still be deleted
  remove(): Promise<'removed'> {
    return Promise.resolve('removed');
  }
}
