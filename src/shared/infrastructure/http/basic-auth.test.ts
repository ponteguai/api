import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseBasicAuth } from './basic-auth';

const header = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`;

describe('parseBasicAuth', () => {
  it('parses credentials, keeping colons that belong to the password', () => {
    assert.deepEqual(parseBasicAuth(header('wh_user:pa:ss')), { username: 'wh_user', password: 'pa:ss' });
    assert.deepEqual(parseBasicAuth(header('wh_user:')), { username: 'wh_user', password: '' });
  });

  it('rejects absent or malformed headers', () => {
    assert.equal(parseBasicAuth(undefined), null);
    assert.equal(parseBasicAuth('Bearer abc'), null);
    assert.equal(parseBasicAuth('Basic'), null);
    assert.equal(parseBasicAuth(header('no-separator')), null);
    assert.equal(parseBasicAuth(header(':only-password')), null);
  });
});
