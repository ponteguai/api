import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { NotFoundError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import type { StorefrontDirectory } from '../../domains/application/ports';
import { normalizeSlug } from '../../tenancy/domain/slug';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import { PREVIEW_TTL_SECONDS, signPreviewToken, verifyPreviewToken } from '../domain/preview-token';
import { parseStoreTheme, tryParseStoreTheme, type StoreTheme } from '../domain/theme';
import type { ThemeRepository } from './ports';

interface Clock {
  now: () => Date;
}

const defaultClock: Clock = { now: () => new Date() };

export class GetStoreTheme {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly themes: ThemeRepository,
  ) {}

  async execute(tenantId: string, storeId: string): Promise<{ theme: StoreTheme | null }> {
    assertUuid(storeId, 'storeId');
    const store = await this.runner.run(tenantId, () => this.themes.find(storeId));
    if (!store) throw new NotFoundError('Store', storeId);
    return { theme: tryParseStoreTheme(store.theme) };
  }
}

export class SaveStoreTheme {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly themes: ThemeRepository,
    private readonly audit: AuditLogger = NO_AUDIT,
  ) {}

  /** `null` removes the custom design: the storefront goes back to its default look. */
  async execute(tenantId: string, storeId: string, input: unknown): Promise<{ theme: StoreTheme | null }> {
    assertUuid(storeId, 'storeId');
    const theme = input === null ? null : parseStoreTheme(input);
    await this.runner.run(tenantId, async () => {
      const before = await this.themes.find(storeId);
      if (!before) throw new NotFoundError('Store', storeId);
      await this.themes.save(storeId, theme);
      await this.audit.record({
        tenantId,
        storeId,
        action: theme ? AUDIT_ACTIONS.storeThemePublished : AUDIT_ACTIONS.storeThemeRemoved,
        entityType: 'store_theme',
        entityId: storeId,
        summary: theme ? 'Store design published' : 'Store design removed (back to the default look)',
        changes: { published: { before: before.theme !== null && before.theme !== undefined, after: theme !== null } },
      });
    });
    return { theme };
  }
}

export interface PreviewToken {
  token: string;
  expiresAt: Date;
}

/** A signed link to see an unsaved theme on the real storefront. */
export class CreateThemePreview {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly themes: ThemeRepository,
    private readonly secret: Buffer,
    private readonly clock: Clock = defaultClock,
  ) {}

  async execute(tenantId: string, storeId: string, input: unknown): Promise<PreviewToken & { theme: StoreTheme; slug: string }> {
    assertUuid(storeId, 'storeId');
    const theme = parseStoreTheme(input);
    const store = await this.runner.run(tenantId, () => this.themes.find(storeId));
    if (!store) throw new NotFoundError('Store', storeId);
    const now = this.clock.now();
    return { token: signPreviewToken(this.secret, { storeId, theme }, now), expiresAt: new Date(now.getTime() + PREVIEW_TTL_SECONDS * 1000), theme, slug: store.slug };
  }
}

/** Public: the storefront asks for the theme behind a preview token (it cannot verify the signature itself). */
export class GetThemePreview {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly directory: StorefrontDirectory,
    private readonly secret: Buffer,
    private readonly clock: Clock = defaultClock,
  ) {}

  async execute(slugInput: unknown, token: unknown): Promise<{ theme: StoreTheme }> {
    let slug: string;
    try {
      slug = normalizeSlug(slugInput);
    } catch {
      throw new NotFoundError('Store');
    }
    const store = await this.runner.runAsSystem(() => this.directory.findBySlug(slug));
    if (!store || store.status !== 'active') throw new NotFoundError('Store');
    return { theme: verifyPreviewToken(this.secret, token, store.storeId, this.clock.now()) };
  }
}
