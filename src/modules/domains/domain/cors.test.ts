import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isStoreHost, parseOrigin } from './cors';

describe('parseOrigin', () => {
  it('accepts plain http(s) origins and normalizes them', () => {
    assert.deepEqual(parseOrigin('https://Loja.Example.com'), { host: 'loja.example.com', loopback: false, origin: 'https://loja.example.com' });
    assert.equal(parseOrigin('http://localhost:5173')?.loopback, true);
    assert.equal(parseOrigin('http://127.0.0.1:3000')?.loopback, true);
    assert.equal(parseOrigin('http://[::1]:3000')?.loopback, true);
    assert.equal(parseOrigin('http://app.localhost:3000')?.loopback, false);
  });

  it('rejects everything that is not a bare origin', () => {
    for (const value of [undefined, '', 'null', 'file:///x', 'ftp://x.com', 'https://a.com/path', 'https://a.com?x=1', 'https://u:p@a.com', 'not a url', `https://${'a'.repeat(400)}.com`]) {
      assert.equal(parseOrigin(value), null, String(value));
    }
  });

  it('does not treat look-alike hosts as loopback', () => {
    assert.equal(parseOrigin('https://localhost.evil.com')?.loopback, false);
    assert.equal(parseOrigin('https://127.0.0.1.evil.com')?.loopback, false);
  });
});

describe('isStoreHost', () => {
  const store = { storeId: 's1', slug: 'loja-x', customHostname: 'loja.cliente.com.br', allowedOrigins: [] };

  it('allows the store custom domain and the platform domain', () => {
    assert.equal(isStoreHost('loja.cliente.com.br', store, 'plat.com'), true);
    assert.equal(isStoreHost('plat.com', store, 'plat.com'), true);
    assert.equal(isStoreHost('www.plat.com', store, 'plat.com'), true);
  });

  it('rejects platform subdomains (even the store own slug), other domains and look-alikes', () => {
    assert.equal(isStoreHost('loja-x.plat.com', store, 'plat.com'), false);
    assert.equal(isStoreHost('outra.plat.com', store, 'plat.com'), false);
    assert.equal(isStoreHost('evil.com', store, 'plat.com'), false);
    assert.equal(isStoreHost('loja-x.plat.com.evil.com', store, 'plat.com'), false);
    assert.equal(isStoreHost('evilloja.cliente.com.br', store, 'plat.com'), false);
  });

  it('without a platform domain only the custom domain counts', () => {
    assert.equal(isStoreHost('loja.cliente.com.br', store, null), true);
    assert.equal(isStoreHost('loja-x.plat.com', store, null), false);
    assert.equal(isStoreHost('loja.cliente.com.br', { storeId: 's2', slug: 'a', customHostname: null, allowedOrigins: [] }, null), false);
  });
});
