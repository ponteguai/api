import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { buildObjectKey, keyUnderBase, matchesImageSignature, parseObjectKey, parseUploadRequest } from './upload-policy';

const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';
const STORE = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const ID = '11111111-2222-4333-8444-555555555555';

describe('parseUploadRequest', () => {
  const max = 5 * 1024 * 1024;

  it('accepts the raster allowlist, case-insensitively', () => {
    for (const contentType of ['image/jpeg', 'image/png', 'image/webp', 'IMAGE/AVIF']) {
      assert.equal(parseUploadRequest({ contentType, sizeBytes: 1000, purpose: 'product' }, max).sizeBytes, 1000);
    }
  });

  it('refuses SVG, GIF, scripts and anything unknown', () => {
    for (const contentType of ['image/svg+xml', 'image/gif', 'text/html', 'application/octet-stream', 'image/jpeg; charset=x', '', undefined, 5, '__proto__', 'constructor']) {
      assert.throws(() => parseUploadRequest({ contentType, sizeBytes: 1000, purpose: 'product' }, max), ValidationError, String(contentType));
    }
  });

  it('enforces the size cap and sane sizes', () => {
    assert.equal(parseUploadRequest({ contentType: 'image/png', sizeBytes: max, purpose: 'logo' }, max).sizeBytes, max);
    for (const sizeBytes of [max + 1, 0, -1, 1.5, '100', null, Number.NaN, Infinity]) {
      assert.throws(() => parseUploadRequest({ contentType: 'image/png', sizeBytes, purpose: 'logo' }, max), ValidationError, String(sizeBytes));
    }
  });

  it('only knows the three purposes', () => {
    for (const purpose of ['product', 'logo', 'banner']) assert.equal(parseUploadRequest({ contentType: 'image/png', sizeBytes: 10, purpose }, max).purpose, purpose);
    for (const purpose of ['avatar', '', undefined, '../x']) {
      assert.throws(() => parseUploadRequest({ contentType: 'image/png', sizeBytes: 10, purpose }, max), ValidationError);
    }
  });
});

describe('object keys', () => {
  it('are <tenant>/<store>/<purpose>/<uuid>.<ext> and round-trip', () => {
    const key = buildObjectKey({ tenantId: TENANT, storeId: STORE, purpose: 'banner', id: ID, contentType: 'image/webp' });
    assert.equal(key, `${TENANT}/${STORE}/banner/${ID}.webp`);
    assert.deepEqual(parseObjectKey(key), { tenantId: TENANT, storeId: STORE, purpose: 'banner', id: ID, contentType: 'image/webp' });
  });

  it('reject anything that is not exactly that shape', () => {
    for (const key of [
      `${TENANT}/${STORE}/banner/${ID}.svg`,
      `${TENANT}/${STORE}/other/${ID}.png`,
      `${TENANT}/${STORE}/product/${ID}.png/extra`,
      `${TENANT}/${STORE}/product/../${ID}.png`,
      `${TENANT}/not-a-uuid/product/${ID}.png`,
      `${TENANT}/${STORE}/product/${ID}.PNG`,
      `${TENANT}/${STORE}/product/${ID}.png.exe`,
      '',
      '../../etc/passwd',
    ]) {
      assert.equal(parseObjectKey(key), null, key);
    }
  });
});

describe('matchesImageSignature', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP')]);
  const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif')]);

  it('accepts each format only under its own declared type', () => {
    assert.ok(matchesImageSignature('image/png', png));
    assert.ok(matchesImageSignature('image/jpeg', jpeg));
    assert.ok(matchesImageSignature('image/webp', webp));
    assert.ok(matchesImageSignature('image/avif', avif));
    assert.ok(!matchesImageSignature('image/jpeg', png));
    assert.ok(!matchesImageSignature('image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')));
    assert.ok(!matchesImageSignature('image/webp', Buffer.from('RIFF....WAVE')));
  });
});

describe('keyUnderBase', () => {
  const base = 'https://cdn.example.com/media';

  it('returns what follows the base', () => {
    assert.equal(keyUnderBase(`${base}/a/b.png`, base), 'a/b.png');
    assert.equal(keyUnderBase(`${base}/a/b.png`, `${base}/`), 'a/b.png');
  });

  it('is null for other hosts, schemes, prefixes and traversal', () => {
    assert.equal(keyUnderBase('https://evil.example.com/media/a.png', base), null);
    assert.equal(keyUnderBase('http://cdn.example.com/media/a.png', base), null);
    assert.equal(keyUnderBase('https://cdn.example.com/mediaX/a.png', base), null);
    assert.equal(keyUnderBase('https://cdn.example.com/other/a.png', base), null);
    assert.equal(keyUnderBase(`${base}/../secret/a.png`, base), null, 'dot segments are resolved before matching');
    assert.equal(keyUnderBase(`${base}/%2e%2e/secret/a.png`, base), null);
    assert.equal(keyUnderBase('not a url', base), null);
  });
});
