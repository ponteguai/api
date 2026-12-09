import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PLATFORM_ADMIN_ROLE, isClerkAdmin } from './clerk-role';

describe('isClerkAdmin', () => {
  it('accepts exactly publicMetadata.role = "admin"', () => {
    assert.equal(PLATFORM_ADMIN_ROLE, 'admin');
    assert.equal(isClerkAdmin({ publicMetadata: { role: 'admin' } }), true);
    assert.equal(isClerkAdmin({ publicMetadata: { role: 'admin', plan: 'x' } }), true);
  });

  it('ignores the role in unsafeMetadata, which the user can edit from the browser', () => {
    assert.equal(isClerkAdmin({ publicMetadata: {}, unsafeMetadata: { role: 'admin' } } as never), false);
    assert.equal(isClerkAdmin({ publicMetadata: { role: 'owner' }, unsafeMetadata: { role: 'admin' } } as never), false);
    assert.equal(isClerkAdmin({ unsafeMetadata: { role: 'admin' } } as never), false);
  });

  it('rejects other roles, case variants, non-strings and anything that is not an object', () => {
    for (const role of ['owner', 'Admin', 'ADMIN', ' admin', 'admin ', 'administrator', '', ['admin'], { name: 'admin' }, 1, true, null, undefined]) {
      assert.equal(isClerkAdmin({ publicMetadata: { role } }), false, JSON.stringify(role));
    }
    for (const publicMetadata of [null, undefined, 'admin', 1, ['admin'], [{ role: 'admin' }], true]) {
      assert.equal(isClerkAdmin({ publicMetadata }), false, JSON.stringify(publicMetadata));
    }
    assert.equal(isClerkAdmin(null), false);
    assert.equal(isClerkAdmin(undefined), false);
    assert.equal(isClerkAdmin({}), false);
  });
});
