import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyHost } from './host-resolution';

const platform = 'plataforma.com';

describe('classifyHost', () => {
  it('maps <platform>/<slug> to a path store', () => {
    assert.deepEqual(classifyHost('plataforma.com', 'Loja-X', platform), { mode: 'path', slug: 'loja-x' });
    assert.deepEqual(classifyHost('www.plataforma.com:443', 'loja-x', platform), { mode: 'path', slug: 'loja-x' });
    assert.equal(classifyHost('plataforma.com', undefined, platform), null, 'no storefront at the bare platform domain');
    assert.equal(classifyHost('plataforma.com', 'api', platform), null, 'reserved slugs are never stores');
  });

  it('never treats a host under the platform domain as a store (no platform subdomains)', () => {
    for (const host of ['loja-x.plataforma.com', 'LOJA-X.plataforma.com:443', 'app.plataforma.com', 'api.plataforma.com', 'a.b.plataforma.com', '-x-.plataforma.com', 'edge.plataforma.com', 'foo.www.plataforma.com']) {
      assert.equal(classifyHost(host, undefined, platform), null, host);
      assert.equal(classifyHost(host, 'loja-x', platform), null, `${host} with a slug`);
    }
  });

  it('treats any other host as a custom domain', () => {
    assert.deepEqual(classifyHost('Loja.Cliente.com.br', undefined, platform), { mode: 'custom_domain', hostname: 'loja.cliente.com.br' });
    assert.deepEqual(classifyHost('minhaplataforma.com', 'loja-x', platform), { mode: 'custom_domain', hostname: 'minhaplataforma.com' });
    assert.equal(classifyHost(undefined, undefined, platform), null);
    assert.equal(classifyHost('', undefined, platform), null);
  });

  it('without a platform domain (development) a slug is enough', () => {
    assert.deepEqual(classifyHost('localhost:3000', 'loja-x', null), { mode: 'path', slug: 'loja-x' });
    assert.deepEqual(classifyHost('loja.cliente.com', undefined, null), { mode: 'custom_domain', hostname: 'loja.cliente.com' });
  });
});
