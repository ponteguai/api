import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { NotFoundError, UnauthenticatedError, ValidationError } from '../../../shared/domain/errors';
import type { StorefrontDirectory } from '../../domains/application/ports';
import { signPreviewToken } from '../domain/preview-token';
import { parseStoreTheme } from '../domain/theme';
import type { StoreForDesign, ThemeRepository } from './ports';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme } from './use-cases';

const TENANT = '11111111-1111-4111-8111-111111111111';
const STORE_ID = '22222222-2222-4222-8222-222222222222';
const secret = Buffer.alloc(32, 9);
const clock = { now: () => new Date('2026-12-05T12:00:00Z') };
const runner = {
  run: <T>(_t: string, work: () => Promise<T>) => work(),
  runAsUser: <T>(_u: string, work: () => Promise<T>) => work(),
  runAsSystem: <T>(work: () => Promise<T>) => work(),
};

const themeInput = (headline = 'Loja Foz') => ({
  version: 1,
  palette: { primary: '#0a7d3b', accent: null, background: '#ffffff', surface: '#f8fafc', text: '#111827', muted: null },
  fontPair: 'modern-sans',
  radius: 'md',
  density: 'comfortable',
  layout: { header: 'left', hero: 'banner', grid: 'grid-3', card: 'bordered', footer: 'simple' },
  hero: { headline, subheadline: null, ctaLabel: 'Ver produtos' },
  sections: ['featured'],
  about: null,
  benefits: [],
});

class Fakes {
  store: StoreForDesign | null = { id: STORE_ID, slug: 'loja-foz', name: 'Loja Foz', description: 'Importados', primaryColor: '#0a7d3b', theme: null };
  saved: unknown[] = [];

  themes: ThemeRepository = {
    find: async () => this.store,
    save: async (_id, theme) => {
      this.saved.push(theme);
    },
  };
}

describe('theme use cases', () => {
  let f: Fakes;
  beforeEach(() => {
    f = new Fakes();
  });

  it('reads the saved theme, ignoring a stored value that is no longer valid', async () => {
    const get = new GetStoreTheme(runner, f.themes);
    assert.deepEqual(await get.execute(TENANT, STORE_ID), { theme: null });
    f.store!.theme = { version: 99 };
    assert.deepEqual(await get.execute(TENANT, STORE_ID), { theme: null });
    f.store!.theme = themeInput();
    assert.equal((await get.execute(TENANT, STORE_ID)).theme?.hero.headline, 'Loja Foz');
    f.store = null;
    await assert.rejects(get.execute(TENANT, STORE_ID), NotFoundError);
  });

  it('saves a validated theme, clears with null, and rejects invalid ones without saving', async () => {
    const save = new SaveStoreTheme(runner, f.themes);
    const saved = await save.execute(TENANT, STORE_ID, { ...themeInput(), palette: { ...themeInput().palette, text: '#cccccc' } });
    assert.equal(saved.theme?.palette.text, '#111827', 'unreadable text is corrected');
    assert.deepEqual(await save.execute(TENANT, STORE_ID, null), { theme: null });
    assert.equal(f.saved.length, 2);
    await assert.rejects(save.execute(TENANT, STORE_ID, { ...themeInput(), fontPair: 'comic' }), ValidationError);
    await assert.rejects(save.execute(TENANT, 'nope', themeInput()), ValidationError);
    f.store = null;
    await assert.rejects(save.execute(TENANT, STORE_ID, themeInput()), NotFoundError);
    assert.equal(f.saved.length, 2);
  });

  it('issues a preview token that the public side can verify, only for that store', async () => {
    const created = await new CreateThemePreview(runner, f.themes, secret, clock).execute(TENANT, STORE_ID, themeInput('Prévia'));
    assert.equal(created.slug, 'loja-foz');
    assert.equal(created.expiresAt.toISOString(), '2026-12-05T12:30:00.000Z');

    const directory = { findBySlug: async (slug: string) => (slug === 'loja-foz' ? { storeId: STORE_ID, status: 'active' as const, slug } : null) } as unknown as StorefrontDirectory;
    const preview = new GetThemePreview(runner, directory, secret, clock);
    assert.equal((await preview.execute('loja-foz', created.token)).theme.hero.headline, 'Prévia');
    await assert.rejects(preview.execute('loja-foz', 'garbage'), UnauthenticatedError);
    await assert.rejects(preview.execute('desconhecida', created.token), NotFoundError);
    await assert.rejects(preview.execute('../x', created.token), NotFoundError);

    const otherStore = signPreviewToken(secret, { storeId: '33333333-3333-4333-8333-333333333333', theme: parseStoreTheme(themeInput()) }, clock.now());
    await assert.rejects(preview.execute('loja-foz', otherStore), UnauthenticatedError, 'a token for another store is refused');
    const late = new GetThemePreview(runner, directory, secret, { now: () => new Date('2026-12-05T13:00:00Z') });
    await assert.rejects(late.execute('loja-foz', created.token), UnauthenticatedError, 'expired');
  });
});
