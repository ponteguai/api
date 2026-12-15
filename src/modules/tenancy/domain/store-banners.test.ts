import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { MAX_BANNERS, bannerImageUrls, isBannerVisible, parseBanners, visibleBanners, type StoreBanner } from './store-banners';
import { EMPTY_STORE_SETTINGS, applyStoreSettings } from './store-settings';

const base = { imageUrl: 'https://cdn.example.com/a.jpg', alt: 'Frascos de perfume' };
let counter = 0;
const newId = () => `banner-id-${++counter}`;

describe('parseBanners', () => {
  it('fills the defaults and gives a new banner an id', () => {
    const [banner] = parseBanners([base], { newId });
    assert.deepEqual(banner, {
      id: 'banner-id-1',
      imageUrl: 'https://cdn.example.com/a.jpg',
      mobileImageUrl: null,
      alt: 'Frascos de perfume',
      title: null,
      text: null,
      ctaLabel: null,
      link: null,
      tone: 'dark',
      position: 'right',
      active: true,
      startsAt: null,
      endsAt: null,
    });
  });

  it('keeps the id and the order the owner sends, and trims texts', () => {
    const banners = parseBanners([{ ...base, id: 'keep-this-id', title: '  Oferta  ' }, { ...base, id: 'second-one' }]);
    assert.deepEqual(banners.map((banner) => banner.id), ['keep-this-id', 'second-one']);
    assert.equal(banners[0]!.title, 'Oferta');
    assert.throws(() => parseBanners([{ ...base, id: 'same-id-1' }, { ...base, id: 'same-id-1' }]), ValidationError);
  });

  it('accepts an https address or an internal page as the link, and nothing else', () => {
    assert.equal(parseBanners([{ ...base, link: '/perfumes?marca=dior#topo' }])[0]!.link, '/perfumes?marca=dior#topo');
    assert.equal(parseBanners([{ ...base, link: 'https://wa.me/5545999990000' }])[0]!.link, 'https://wa.me/5545999990000');
    assert.equal(parseBanners([{ ...base, link: '' }])[0]!.link, null);
    for (const link of ['//evil.example.com', '/\\evil', 'javascript:alert(1)', 'http://loja.example.com', 'perfumes', 'mailto:a@b.co', 'https://user:pw@x.example.com']) {
      assert.throws(() => parseBanners([{ ...base, link }]), ValidationError, link);
    }
  });

  it('needs a link for the button label, and a description for the picture', () => {
    assert.equal(parseBanners([{ ...base, ctaLabel: 'Ver', link: '/perfumes' }])[0]!.ctaLabel, 'Ver');
    assert.throws(() => parseBanners([{ ...base, ctaLabel: 'Ver' }]), ValidationError);
    assert.throws(() => parseBanners([{ imageUrl: base.imageUrl }]), ValidationError);
    assert.throws(() => parseBanners([{ ...base, alt: '   ' }]), ValidationError);
  });

  it('refuses pictures that are not https (own storage may be plain http), unknown fields and too many banners', () => {
    assert.throws(() => parseBanners([{ ...base, imageUrl: 'http://cdn.example.com/a.jpg' }]), ValidationError);
    assert.throws(() => parseBanners([{ ...base, mobileImageUrl: 'ftp://cdn.example.com/a.jpg' }]), ValidationError);
    const own = parseBanners([{ ...base, imageUrl: 'http://localhost:9000/t/s/banner/x.jpg' }], { isOwnUrl: (url) => url.startsWith('http://localhost:9000/') });
    assert.equal(own[0]!.imageUrl, 'http://localhost:9000/t/s/banner/x.jpg');
    assert.throws(() => parseBanners([{ ...base, html: '<b>x</b>' }]), ValidationError);
    assert.throws(() => parseBanners([{ ...base, tone: 'neon' }]), ValidationError);
    assert.throws(() => parseBanners(Array.from({ length: MAX_BANNERS + 1 }, () => base)), ValidationError);
    assert.throws(() => parseBanners('nope'), ValidationError);
  });

  it('keeps the schedule as ISO instants and refuses an end before the start', () => {
    const [banner] = parseBanners([{ ...base, startsAt: '2026-12-20T03:00:00-03:00', endsAt: '2026-12-26T02:59:59.000Z' }]);
    assert.equal(banner!.startsAt, '2026-12-20T06:00:00.000Z');
    assert.equal(banner!.endsAt, '2026-12-26T02:59:59.000Z');
    assert.throws(() => parseBanners([{ ...base, startsAt: '2026-12-26T00:00:00Z', endsAt: '2026-12-25T00:00:00Z' }]), ValidationError);
    assert.throws(() => parseBanners([{ ...base, startsAt: 'next week' }]), ValidationError);
  });
});

describe('banner visibility', () => {
  const banner = (changes: Partial<StoreBanner>): StoreBanner => ({ ...parseBanners([base], { newId })[0]!, ...changes });
  const at = new Date('2026-12-20T12:00:00Z');

  it('shows a banner that is on and inside its schedule: start inclusive, end exclusive', () => {
    assert.equal(isBannerVisible(banner({}), at), true);
    assert.equal(isBannerVisible(banner({ active: false }), at), false);
    assert.equal(isBannerVisible(banner({ startsAt: '2026-12-20T12:00:00.000Z' }), at), true);
    assert.equal(isBannerVisible(banner({ startsAt: '2026-12-20T12:00:00.001Z' }), at), false);
    assert.equal(isBannerVisible(banner({ endsAt: '2026-12-20T12:00:00.000Z' }), at), false);
    assert.equal(isBannerVisible(banner({ endsAt: '2026-12-20T12:00:00.001Z' }), at), true);
  });

  it('publishes only the visible banners in order, without the switch and the schedule', () => {
    const list = [banner({ id: 'one-one-one' }), banner({ id: 'two-two-two', active: false }), banner({ id: 'three-three', endsAt: '2026-12-01T00:00:00.000Z' }), banner({ id: 'four-four-4' })];
    const visible = visibleBanners(list, at);
    assert.deepEqual(visible.map((item) => item.id), ['one-one-one', 'four-four-4']);
    assert.equal('active' in visible[0]!, false);
    assert.equal('startsAt' in visible[0]!, false);
  });

  it('lists every picture, wide and phone, once per use', () => {
    const list = parseBanners([{ ...base, mobileImageUrl: 'https://cdn.example.com/m.jpg' }, { ...base, imageUrl: 'https://cdn.example.com/b.jpg' }]);
    assert.deepEqual(bannerImageUrls(list), ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/m.jpg', 'https://cdn.example.com/b.jpg']);
  });
});

describe('store settings and banners', () => {
  it('replaces the whole list when sent, keeps it when not, and clears it with an empty list', () => {
    const withBanners = applyStoreSettings(EMPTY_STORE_SETTINGS, { banners: [base] }, { newId });
    assert.equal(withBanners.banners.length, 1);
    assert.equal(applyStoreSettings(withBanners, { description: 'x' }).banners.length, 1);
    assert.deepEqual(applyStoreSettings(withBanners, { banners: [] }).banners, []);
    assert.throws(() => applyStoreSettings(withBanners, { banners: null }), ValidationError);
  });
});
