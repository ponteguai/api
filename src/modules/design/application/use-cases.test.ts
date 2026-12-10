import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { BusinessRuleError, GatewayError, NotFoundError, PlanLimitError, UnauthenticatedError, UnavailableError, ValidationError } from '../../../shared/domain/errors';
import type { StorefrontDirectory } from '../../domains/application/ports';
import { signPreviewToken } from '../domain/preview-token';
import { parseStoreTheme } from '../domain/theme';
import type { DesignBrief, DesignDraft, DesignModel, ReferenceInfo, ReferenceReader, RequestLimiter, StoreForDesign, ThemeRepository } from './ports';
import { CreateThemePreview, GetStoreTheme, GetThemePreview, SaveStoreTheme, SuggestStoreDesign } from './use-cases';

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

// A tiny valid PNG: signature plus padding
const png = (extra = 40) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(extra, 2)]);
const dataUrl = (buffer: Buffer, mime = 'image/png') => `data:${mime};base64,${buffer.toString('base64')}`;

class Fakes {
  store: StoreForDesign | null = { id: STORE_ID, slug: 'loja-foz', name: 'Loja Foz', description: 'Importados', primaryColor: '#0a7d3b', theme: null };
  saved: unknown[] = [];
  briefs: DesignBrief[] = [];
  drafts: DesignDraft[] = [{ name: 'Verde', rationale: 'Combina', theme: themeInput('Verde') }, { name: 'Escuro', rationale: 'Premium', theme: themeInput('Escuro') }, { name: 'Claro', rationale: 'Limpo', theme: themeInput('Claro') }];
  readerCalls: string[] = [];
  allowed = true;

  themes: ThemeRepository = {
    find: async () => this.store,
    save: async (_id, theme) => {
      this.saved.push(theme);
    },
  };
  model: DesignModel = {
    suggest: async (brief) => {
      this.briefs.push(brief);
      return this.drafts;
    },
  };
  reader: ReferenceReader = {
    read: async (url): Promise<ReferenceInfo> => {
      this.readerCalls.push(url);
      return { url, title: 'Ref', description: null, themeColor: null, colors: [], text: 'texto', image: { mimeType: 'image/png', data: png() }, notes: ['aviso da referência'] };
    },
  };
  limiter: RequestLimiter = { consume: () => Promise.resolve({ allowed: this.allowed, retryAfterSeconds: 600 }) };

  suggest(model: DesignModel | null = this.model) {
    return new SuggestStoreDesign(runner, this.themes, model, this.reader, secret, this.limiter, clock);
  }
}

describe('theme use cases', () => {
  let f: Fakes;
  beforeEach(() => {
    f = new Fakes();
  });

  it('reads the saved theme, ignoring a stored value that is no longer valid', async () => {
    const get = new GetStoreTheme(runner, f.themes);
    assert.deepEqual(await get.execute(TENANT, STORE_ID), { theme: null, aiEnabled: false });
    assert.equal((await new GetStoreTheme(runner, f.themes, true).execute(TENANT, STORE_ID)).aiEnabled, true);
    f.store!.theme = { version: 99 };
    assert.deepEqual(await get.execute(TENANT, STORE_ID), { theme: null, aiEnabled: false });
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

describe('SuggestStoreDesign', () => {
  let f: Fakes;
  beforeEach(() => {
    f = new Fakes();
  });

  it('returns validated suggestions with a preview token each, and passes the brief to the model', async () => {
    const result = await f.suggest().execute(TENANT, STORE_ID, { prompt: '  Quero algo moderno  ', count: 2 });
    assert.deepEqual(result.suggestions.map((s) => s.name), ['Verde', 'Escuro']);
    assert.equal(result.suggestions[0]!.theme.hero.headline, 'Verde');
    assert.ok(result.suggestions.every((s) => s.previewToken.includes('.')));
    assert.equal(result.expiresAt.toISOString(), '2026-12-05T12:30:00.000Z');

    const brief = f.briefs[0]!;
    assert.deepEqual([brief.storeName, brief.prompt, brief.count, brief.currentPrimaryColor], ['Loja Foz', 'Quero algo moderno', 2, '#0a7d3b']);
    assert.equal(f.readerCalls.length, 0);
  });

  it('drops invalid drafts and fails clearly when nothing usable remains', async () => {
    f.drafts = [{ name: 'Ruim', rationale: '', theme: { version: 1 } }, { name: '<b>Bom</b>', rationale: 'x', theme: themeInput('Bom') }, { name: 'Lixo', rationale: '', theme: 'texto' }];
    const result = await f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' });
    assert.equal(result.suggestions.length, 1);
    assert.equal(result.suggestions[0]!.theme.hero.headline, 'Bom');

    f.drafts = [{ name: 'Ruim', rationale: '', theme: {} }];
    await assert.rejects(f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' }), GatewayError);
  });

  it('reads a reference site and sends its image along with the uploaded ones; notes are reported', async () => {
    const result = await f.suggest().execute(TENANT, STORE_ID, { prompt: 'x', images: [dataUrl(png())], referenceUrl: 'https://loja.example.com' });
    assert.deepEqual(f.readerCalls, ['https://loja.example.com']);
    assert.equal(f.briefs[0]!.images.length, 2);
    assert.equal(f.briefs[0]!.reference?.title, 'Ref');
    assert.deepEqual(result.notes, ['aviso da referência']);
  });

  it('validates the request before spending anything', async () => {
    const bad: Record<string, unknown>[] = [
      {},
      { prompt: '   ' },
      { prompt: 'x'.repeat(1501) },
      { prompt: 5 },
      { prompt: 'x', count: 0 },
      { prompt: 'x', count: 4 },
      { prompt: 'x', count: 1.5 },
      { images: 'abc' },
      { images: [dataUrl(png()), dataUrl(png()), dataUrl(png()), dataUrl(png())] },
      { images: ['https://example.com/a.png'] },
      { images: ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='] },
      { images: [dataUrl(Buffer.from('not an image at all, just text'))] },
      { images: [dataUrl(png(), 'image/jpeg')] }, // declared jpeg, bytes are png
      { images: [dataUrl(png(1_600_000))] },
      { referenceUrl: 'x'.repeat(501) },
      { referenceUrl: 42 },
    ];
    for (const input of bad) {
      await assert.rejects(f.suggest().execute(TENANT, STORE_ID, input), ValidationError, JSON.stringify(input).slice(0, 60));
    }
    assert.equal(f.briefs.length, 0, 'the model was never called');
    assert.equal(f.readerCalls.length, 0);
  });

  it('is unavailable without a model, rate limited per tenant, and needs the store to exist', async () => {
    await assert.rejects(f.suggest(null).execute(TENANT, STORE_ID, { prompt: 'x' }), BusinessRuleError);

    f.allowed = false;
    await assert.rejects(f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' }), (error: unknown) => error instanceof BusinessRuleError && /10 minute/.test(error.message));
    assert.equal(f.briefs.length, 0);

    f.allowed = true;
    f.store = null;
    await assert.rejects(f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' }), NotFoundError);
    await assert.rejects(f.suggest().execute(TENANT, 'nope', { prompt: 'x' }), ValidationError);
  });

  it('refuses to call the paid model when the limiter store is down (fail closed), without blaming the quota', async () => {
    f.limiter = { consume: () => Promise.resolve({ allowed: false, retryAfterSeconds: 5, degraded: true }) };
    await assert.rejects(f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' }), UnavailableError);
    assert.equal(f.briefs.length, 0, 'the model was never called');
  });

  it('does not count a malformed request against the hourly allowance', async () => {
    let consumed = 0;
    f.limiter = { consume: () => (consumed++, Promise.resolve({ allowed: true, retryAfterSeconds: 0 })) };
    await assert.rejects(f.suggest().execute(TENANT, STORE_ID, {}), ValidationError);
    await f.suggest().execute(TENANT, STORE_ID, { prompt: 'x' });
    assert.equal(consumed, 1);
  });

  describe('plan allowance of design runs per month', () => {
    const planned = (f: Fakes, state: { used: number; limit: number; recorded: string[]; hourly: { n: number } }) => {
      f.limiter = { consume: () => (state.hourly.n++, Promise.resolve({ allowed: true, retryAfterSeconds: 0 })) };
      const entitlements = {
        assertCanRunDesign: async () => {
          if (state.used >= state.limit) throw new PlanLimitError(`the Free plan allows ${state.limit} AI design runs per month`);
        },
        recordDesignRun: async (_tenantId: string, storeId: string) => {
          state.used += 1;
          state.recorded.push(storeId);
        },
      };
      return new SuggestStoreDesign(runner, f.themes, f.model, f.reader, secret, f.limiter, clock, entitlements);
    };

    it('records a run only when suggestions were produced, and stops at the limit before using the model or the hourly allowance', async () => {
      const state = { used: 1, limit: 2, recorded: [] as string[], hourly: { n: 0 } };
      const suggest = planned(f, state);

      await suggest.execute(TENANT, STORE_ID, { prompt: 'x' });
      assert.deepEqual(state.recorded, [STORE_ID]);
      assert.equal(state.hourly.n, 1);

      await assert.rejects(suggest.execute(TENANT, STORE_ID, { prompt: 'x' }), PlanLimitError);
      assert.equal(f.briefs.length, 1, 'the model was not called again');
      assert.equal(state.hourly.n, 1, 'the monthly check comes before the hourly counter');
    });

    it('does not count a run that produced nothing usable, nor a malformed request', async () => {
      const state = { used: 0, limit: 5, recorded: [] as string[], hourly: { n: 0 } };
      const suggest = planned(f, state);
      await assert.rejects(suggest.execute(TENANT, STORE_ID, {}), ValidationError);
      f.drafts = [{ name: 'Ruim', rationale: '', theme: {} }];
      await assert.rejects(suggest.execute(TENANT, STORE_ID, { prompt: 'x' }), GatewayError);
      assert.deepEqual(state.recorded, []);
    });
  });
});
