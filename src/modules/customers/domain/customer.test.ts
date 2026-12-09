import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { newCustomer } from './customer';

describe('newCustomer', () => {
  it('defaults to retail and normalizes the email', () => {
    const customer = newCustomer({ id: 'c', tenantId: 't', name: 'Maria', email: 'MARIA@Example.com' }, new Date(0));
    assert.equal(customer.kind, 'retail');
    assert.equal(customer.email, 'maria@example.com');
    assert.equal(customer.phone, null);
  });

  it('validates phone, email and kind', () => {
    const base = { id: 'c', tenantId: 't', name: 'Maria' };
    assert.throws(() => newCustomer({ ...base, phone: 'abc' }, new Date()), ValidationError);
    assert.throws(() => newCustomer({ ...base, email: 'nope' }, new Date()), ValidationError);
    assert.throws(() => newCustomer({ ...base, kind: 'vip' }, new Date()), ValidationError);
    assert.equal(newCustomer({ ...base, phone: '+55 (45) 99999-0000', kind: 'wholesale' }, new Date()).kind, 'wholesale');
  });
});
