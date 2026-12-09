import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import { signPreviewToken, verifyPreviewToken } from './preview-token';
import { contrastRatio, parseStoreTheme, readableOn, tryParseStoreTheme } from './theme';

const valid = (): Record<string, unknown> => ({
  version: 1,
  palette: { primary: '#0A7D3B', accent: '#f59e0b', background: '#FFFFFF', surface: '#f8fafc', text: '#111827', muted: '#4b5563' },
  fontPair: 'modern-sans',
  radius: 'md',
  density: 'comfortable',
  layout: { header: 'left', hero: 'banner', grid: 'grid-3', card: 'bordered', footer: 'simple' },
  hero: { headline: '  Eletrônicos   direto do Paraguai ', subheadline: 'Frete para todo o Brasil', ctaLabel: 'Ver produtos' },
  sections: ['featured', 'about', 'featured', 'contact'],
  about: 'Importamos com segurança.',
  benefits: [{ title: 'Envio rápido', text: 'Postamos em até 2 dias.' }],
});

describe('parseStoreTheme', () => {
  it('normalizes colors, whitespace and duplicate sections', () => {
    const theme = parseStoreTheme(valid());
    assert.equal(theme.palette.primary, '#0a7d3b');
    assert.equal(theme.palette.background, '#ffffff');
    assert.equal(theme.hero.headline, 'Eletrônicos direto do Paraguai');
    assert.deepEqual(theme.sections, ['featured', 'about', 'contact']);
  });

  it('fills optional parts with null', () => {
    const input = valid();
    (input.palette as Record<string, unknown>).accent = undefined;
    (input.palette as Record<string, unknown>).muted = undefined;
    input.about = '';
    (input.hero as Record<string, unknown>).subheadline = '';
    const theme = parseStoreTheme(input);
    assert.equal(theme.palette.accent, null);
    assert.equal(theme.about, null);
    assert.equal(theme.hero.subheadline, null);
    assert.equal(theme.palette.muted, theme.palette.text, 'muted falls back to the text color');
  });

  it('rejects values outside the allowed lists, unknown fields, markup and bad colors', () => {
    const cases: [(t: Record<string, any>) => void, RegExp][] = [
      [(t) => (t.fontPair = 'comic-sans'), /fontPair/],
      [(t) => (t.layout.hero = 'video'), /layout\.hero/],
      [(t) => (t.palette.primary = 'red'), /palette\.primary/],
      [(t) => (t.palette.primary = '#12345'), /palette\.primary/],
      [(t) => (t.hero.headline = '<script>alert(1)</script>'), /hero\.headline/],
      [(t) => (t.hero.headline = 'x'.repeat(81)), /hero\.headline/],
      [(t) => (t.hero.ctaLabel = ''), /ctaLabel/],
      [(t) => (t.extra = true), /root|extra/],
      [(t) => (t.benefits = Array.from({ length: 5 }, () => ({ title: 'a', text: 'b' }))), /benefits/],
      [(t) => (t.version = 2), /version/],
      [(t) => (t.about = 'a\u0000b'), /about/],
      [(t) => (t.sections = ['hero']), /sections/],
    ];
    for (const [mutate, pattern] of cases) {
      const input = valid();
      mutate(input);
      assert.throws(() => parseStoreTheme(input), (error: unknown) => error instanceof ValidationError && pattern.test(error.message), pattern.source);
    }
    assert.throws(() => parseStoreTheme(null), ValidationError);
    assert.throws(() => parseStoreTheme('theme'), ValidationError);
  });

  it('replaces unreadable text colors so the page always has AA contrast', () => {
    const input = valid();
    Object.assign(input.palette as object, { background: '#ffffff', surface: '#fafafa', text: '#cccccc', muted: '#dddddd' });
    const theme = parseStoreTheme(input);
    assert.ok(contrastRatio(theme.palette.text, theme.palette.background) >= 4.5);
    assert.ok(contrastRatio(theme.palette.text, theme.palette.surface) >= 4.5);
    assert.ok(contrastRatio(theme.palette.muted!, theme.palette.background) >= 3);

    Object.assign(input.palette as object, { background: '#0b1020', surface: '#151b30', text: '#222222' });
    const dark = parseStoreTheme(input);
    assert.equal(dark.palette.text, '#ffffff', 'dark pages get white text');
    assert.equal(parseStoreTheme(valid()).palette.text, '#111827', 'readable colors are kept');
  });

  it('picks black or white for text on a color', () => {
    assert.equal(readableOn('#ffffff'), '#111827');
    assert.equal(readableOn('#000000'), '#ffffff');
    assert.equal(readableOn('#0a7d3b'), '#ffffff');
    assert.equal(readableOn('#fde047'), '#111827');
  });

  it('ignores stored garbage when reading', () => {
    assert.equal(tryParseStoreTheme(null), null);
    assert.equal(tryParseStoreTheme({ version: 9 }), null);
    assert.ok(tryParseStoreTheme(valid()));
  });
});

describe('preview tokens', () => {
  const secret = Buffer.alloc(32, 7);
  const now = new Date('2026-12-05T12:00:00Z');
  const theme = parseStoreTheme(valid());

  it('round-trips a theme for the store it was issued for', () => {
    const token = signPreviewToken(secret, { storeId: 'store-1', theme }, now);
    assert.deepEqual(verifyPreviewToken(secret, token, 'store-1', now), theme);
  });

  it('rejects other stores, expired, forged and malformed tokens', () => {
    const token = signPreviewToken(secret, { storeId: 'store-1', theme }, now);
    const later = new Date(now.getTime() + 31 * 60_000);
    assert.throws(() => verifyPreviewToken(secret, token, 'store-2', now), UnauthenticatedError);
    assert.throws(() => verifyPreviewToken(secret, token, 'store-1', later), UnauthenticatedError);
    assert.throws(() => verifyPreviewToken(Buffer.alloc(32, 8), token, 'store-1', now), UnauthenticatedError);

    const [payload, signature] = token.split('.') as [string, string];
    const tampered = Buffer.from(JSON.stringify({ s: 'store-1', t: { ...theme, hero: { ...theme.hero, headline: 'Hacked' } }, e: 9_999_999_999 })).toString('base64url');
    assert.throws(() => verifyPreviewToken(secret, `${tampered}.${signature}`, 'store-1', now), UnauthenticatedError);
    for (const bad of [undefined, '', 'abc', `${payload}`, `${payload}.${signature}.x`, 'x'.repeat(13_000), 42]) {
      assert.throws(() => verifyPreviewToken(secret, bad, 'store-1', now), UnauthenticatedError, String(bad).slice(0, 20));
    }
  });
});
