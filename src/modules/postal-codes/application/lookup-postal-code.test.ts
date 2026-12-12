import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayError, NotFoundError, UnavailableError, ValidationError } from '../../../shared/domain/errors';
import { normalizePostalCode, toPostalCodeAddress, type PostalCodeAddress } from '../domain/postal-code';
import { BrasilApiPostalCodes, ViaCepPostalCodes } from '../infrastructure/postal-code-providers';
import type { PostalCodeProvider } from './ports';
import { LookupPostalCode } from './use-cases';

const FOZ: PostalCodeAddress = { postalCode: '85851-000', street: null, neighborhood: null, city: 'Foz do Iguaçu', state: 'PR' };

function provider(name: string, answers: (PostalCodeAddress | null | Error)[]): PostalCodeProvider & { calls: number } {
  return {
    name,
    calls: 0,
    lookup() {
      this.calls += 1;
      const next = answers.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? null);
    },
  };
}

describe('postal code domain', () => {
  it('accepts 8 digits with or without hyphen, dots or spaces', () => {
    assert.equal(normalizePostalCode('85851-000'), '85851000');
    assert.equal(normalizePostalCode(' 85.851-000 '), '85851000');
    for (const bad of ['8585100', '858510000', 'abcde-fgh', '', undefined, 85851000]) {
      assert.throws(() => normalizePostalCode(bad), ValidationError);
    }
  });

  it('cleans provider text and rejects answers without a city or a valid UF', () => {
    assert.deepEqual(toPostalCodeAddress('01310100', { street: ' Avenida  Paulista\n', neighborhood: '', city: 'São Paulo', state: 'sp' }), {
      postalCode: '01310-100', street: 'Avenida Paulista', neighborhood: null, city: 'São Paulo', state: 'SP',
    });
    assert.equal(toPostalCodeAddress('01310100', { street: 'x', neighborhood: 'y', city: '', state: 'SP' }), null);
    assert.equal(toPostalCodeAddress('01310100', { street: 'x', neighborhood: 'y', city: 'Z', state: 'XX' }), null);
  });
});

describe('LookupPostalCode', () => {
  it('returns the first address found and asks the next provider only when needed', async () => {
    const first = provider('a', [null]);
    const second = provider('b', [FOZ]);
    assert.deepEqual(await new LookupPostalCode([first, second]).execute('85851-000'), FOZ);
    assert.equal(first.calls + second.calls, 2);
  });

  it('is a 404 when a provider says the CEP does not exist, a 503 when every provider failed', async () => {
    await assert.rejects(new LookupPostalCode([provider('a', [new GatewayError('down')]), provider('b', [null])]).execute('99999999'), NotFoundError);
    await assert.rejects(new LookupPostalCode([provider('a', [new GatewayError('down')]), provider('b', [new GatewayError('down')])]).execute('99999999'), UnavailableError);
    await assert.rejects(new LookupPostalCode([provider('a', [FOZ])]).execute('123'), ValidationError);
  });

  it('caches answers (found for a day, not found for an hour) and does not cache failures', async () => {
    let now = 0;
    const source = provider('a', [FOZ, null, new GatewayError('down'), FOZ]);
    const lookup = new LookupPostalCode([source], () => now);
    await lookup.execute('85851000');
    await lookup.execute('85851-000');
    assert.equal(source.calls, 1);
    await assert.rejects(lookup.execute('11111111'), NotFoundError);
    await assert.rejects(lookup.execute('11111111'), NotFoundError);
    assert.equal(source.calls, 2);
    await assert.rejects(lookup.execute('22222222'), UnavailableError);
    now = 25 * 60 * 60 * 1000;
    await lookup.execute('22222222');
    assert.equal(source.calls, 4);
  });
});

describe('postal code providers', () => {
  const reply = (status: number, body: unknown) =>
    (async (url: string | URL | Request) => {
      calls.push(url instanceof Request ? url.url : url.toString());
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  const calls: string[] = [];

  it('reads BrasilAPI: 200 is the address, 404 means unknown, other answers are failures', async () => {
    const ok = new BrasilApiPostalCodes({ fetch: reply(200, { cep: '85851000', state: 'PR', city: 'Foz do Iguaçu', neighborhood: null, street: null }) });
    assert.deepEqual(await ok.lookup('85851000'), FOZ);
    assert.equal(calls.at(-1), 'https://brasilapi.com.br/api/cep/v1/85851000');
    assert.equal(await new BrasilApiPostalCodes({ fetch: reply(404, { name: 'CepPromiseError' }) }).lookup('99999999'), null);
    await assert.rejects(new BrasilApiPostalCodes({ fetch: reply(500, {}) }).lookup('85851000'), GatewayError);
    await assert.rejects(new BrasilApiPostalCodes({ fetch: reply(200, { city: '<script>' }) }).lookup('85851000'), GatewayError);
  });

  it('reads ViaCEP: `erro: true` means unknown', async () => {
    const ok = new ViaCepPostalCodes({ fetch: reply(200, { cep: '01310-100', logradouro: 'Avenida Paulista', bairro: 'Bela Vista', localidade: 'São Paulo', uf: 'SP' }) });
    assert.deepEqual(await ok.lookup('01310100'), { postalCode: '01310-100', street: 'Avenida Paulista', neighborhood: 'Bela Vista', city: 'São Paulo', state: 'SP' });
    assert.equal(calls.at(-1), 'https://viacep.com.br/ws/01310100/json/');
    assert.equal(await new ViaCepPostalCodes({ fetch: reply(200, { erro: 'true' }) }).lookup('99999999'), null);
  });

  it('turns network errors and timeouts into gateway errors without leaking details', async () => {
    const failing = (async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:443');
    }) as typeof fetch;
    await assert.rejects(new ViaCepPostalCodes({ fetch: failing }).lookup('01310100'), (error: unknown) => error instanceof GatewayError && error.message === 'viacep unreachable');
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError'))))) as unknown as typeof fetch;
    // AbortSignal.timeout does not keep the event loop alive: hold it until the timeout fired
    const keepAlive = setTimeout(() => undefined, 5_000);
    try {
      await assert.rejects(new BrasilApiPostalCodes({ fetch: hanging, timeoutMs: 10 }).lookup('01310100'), (error: unknown) => error instanceof GatewayError && error.message === 'brasilapi timed out');
    } finally {
      clearTimeout(keepAlive);
    }
  });
});
