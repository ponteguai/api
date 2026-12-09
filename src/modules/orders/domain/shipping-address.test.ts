import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { parseShippingAddress } from './shipping-address';

const valid = {
  recipientName: ' Maria Silva ',
  postalCode: '01310-100',
  street: 'Av. Paulista',
  number: '1000',
  complement: 'Sala 12',
  neighborhood: 'Bela Vista',
  city: 'São Paulo',
  state: 'sp',
};

describe('parseShippingAddress', () => {
  it('normalizes a valid address', () => {
    assert.deepEqual(parseShippingAddress(valid), {
      recipientName: 'Maria Silva',
      postalCode: '01310100',
      street: 'Av. Paulista',
      number: '1000',
      complement: 'Sala 12',
      neighborhood: 'Bela Vista',
      city: 'São Paulo',
      state: 'SP',
    });
    assert.equal(parseShippingAddress({ ...valid, complement: '' })?.complement, null);
  });

  it('treats a missing address as none', () => {
    assert.equal(parseShippingAddress(undefined), null);
    assert.equal(parseShippingAddress(null), null);
  });

  it('rejects incomplete or malformed addresses, naming the field', () => {
    const bad: [Record<string, unknown> | string | unknown[], RegExp][] = [
      [{ ...valid, postalCode: '1234' }, /postalCode/],
      [{ ...valid, state: 'XX' }, /state/],
      [{ ...valid, street: '' }, /street/],
      [{ ...valid, number: undefined }, /number/],
      [{ ...valid, recipientName: 'x' }, /recipientName/],
      [{ ...valid, city: 'c'.repeat(81) }, /city/],
      ['rua x', /object/],
      [[valid], /object/],
    ];
    for (const [input, field] of bad) assert.throws(() => parseShippingAddress(input), (error: unknown) => error instanceof ValidationError && field.test(error.message));
  });
});
