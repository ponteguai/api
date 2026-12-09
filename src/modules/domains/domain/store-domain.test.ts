import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { normalizeHost, parseCustomHostname } from './store-domain';

describe('parseCustomHostname', () => {
  it('accepts and normalizes public hostnames', () => {
    assert.equal(parseCustomHostname('Loja.Cliente.com.br'), 'loja.cliente.com.br');
    assert.equal(parseCustomHostname(' www.example.com. '), 'www.example.com');
    assert.equal(parseCustomHostname('xn--lj-pla.example.com'), 'xn--lj-pla.example.com');
  });

  it('rejects URLs, paths, ports, wildcards, IPs and single labels', () => {
    for (const bad of [
      'https://loja.example.com', 'loja.example.com/path', 'loja.example.com:8080', '*.example.com', 'user@example.com',
      '192.168.0.1', '10.0.0.1', 'localhost', 'example', '', ' ', '-bad.example.com', 'bad-.example.com',
      'a..example.com', `${'a'.repeat(64)}.example.com`, `${'a.'.repeat(130)}com`, 42, null,
    ]) {
      assert.throws(() => parseCustomHostname(bad), ValidationError, `expected ${String(bad)} to be rejected`);
    }
  });

  it('rejects non-public suffixes', () => {
    for (const bad of ['shop.local', 'shop.internal', 'shop.test', 'shop.example', 'shop.invalid']) {
      assert.throws(() => parseCustomHostname(bad), ValidationError);
    }
  });

  it('rejects the platform domain and anything under it, with a clear message', () => {
    assert.throws(() => parseCustomHostname('plataforma.com', 'plataforma.com'), ValidationError);
    assert.throws(() => parseCustomHostname('loja.plataforma.com', 'plataforma.com'), ValidationError);
    for (const bad of ['www.plataforma.com', 'LOJA-X.Plataforma.com.', 'a.b.plataforma.com', 'loja-x.plataforma.com']) {
      assert.throws(() => parseCustomHostname(bad, 'plataforma.com'), /plataforma\.com and its subdomains cannot be used as a custom domain/, bad);
    }
    assert.equal(parseCustomHostname('minhaplataforma.com', 'plataforma.com'), 'minhaplataforma.com');
    assert.equal(parseCustomHostname('plataforma.com.evil.com', 'plataforma.com'), 'plataforma.com.evil.com');
  });
});

describe('normalizeHost', () => {
  it('drops port, case and trailing dot', () => {
    assert.equal(normalizeHost('Loja.Example.com:3000'), 'loja.example.com');
    assert.equal(normalizeHost('loja.example.com.'), 'loja.example.com');
  });
});
