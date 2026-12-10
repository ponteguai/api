import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import type { EntitlementChecker } from '../../../shared/application/entitlements.port';
import { BusinessRuleError, GatewayError, NotFoundError, UnavailableError, ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import type { StorefrontDirectory } from '../../domains/application/ports';
import { normalizeSlug } from '../../tenancy/domain/slug';
import { NO_AUDIT, type AuditLogger } from '../../audit/application/audit';
import { AUDIT_ACTIONS } from '../../audit/domain/audit';
import { PREVIEW_TTL_SECONDS, signPreviewToken, verifyPreviewToken } from '../domain/preview-token';
import { parseStoreTheme, tryParseStoreTheme, type StoreTheme } from '../domain/theme';
import type { DesignImage, DesignModel, ReferenceInfo, ReferenceReader, RequestLimiter, ThemeRepository } from './ports';

interface Clock {
  now: () => Date;
}

const defaultClock: Clock = { now: () => new Date() };

const MAX_PROMPT = 1_500;
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 1_500_000;
const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

export class GetStoreTheme {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly themes: ThemeRepository,
    /** Whether the platform has an AI model configured (the studio hides its AI part otherwise). */
    private readonly aiEnabled = false,
  ) {}

  async execute(tenantId: string, storeId: string): Promise<{ theme: StoreTheme | null; aiEnabled: boolean }> {
    assertUuid(storeId, 'storeId');
    const store = await this.runner.run(tenantId, () => this.themes.find(storeId));
    if (!store) throw new NotFoundError('Store', storeId);
    return { theme: tryParseStoreTheme(store.theme), aiEnabled: this.aiEnabled };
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

export interface SuggestInput {
  prompt?: unknown;
  /** `data:image/(png|jpeg|webp);base64,...` URLs, at most 3. */
  images?: unknown;
  referenceUrl?: unknown;
  count?: unknown;
}

export interface DesignSuggestion {
  name: string;
  rationale: string;
  theme: StoreTheme;
  previewToken: string;
}

export interface SuggestResult {
  suggestions: DesignSuggestion[];
  expiresAt: Date;
  /** What could not be read from the reference, etc. */
  notes: string[];
}

function parseImages(value: unknown): DesignImage[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw new ValidationError(`images must be a list of at most ${MAX_IMAGES} images`);
  return value.map((entry, index) => {
    const match = typeof entry === 'string' ? DATA_URL.exec(entry) : null;
    if (!match) throw new ValidationError(`images[${index}] must be a base64 data URL (png, jpeg or webp)`);
    const data = Buffer.from(match[2]!, 'base64');
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw new ValidationError(`images[${index}] must be at most ${MAX_IMAGE_BYTES / 1_000_000} MB`);
    const mimeType = match[1] as DesignImage['mimeType'];
    // The declared type must match the bytes: the model provider will decode what we send
    const sniffed = sniff(data);
    if (sniffed !== mimeType) throw new ValidationError(`images[${index}] is not a valid ${mimeType.split('/')[1]} file`);
    return { mimeType, data };
  });
}

function sniff(data: Buffer): DesignImage['mimeType'] | null {
  if (data.length > 12 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length > 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Asks the model for up to three designs from a description, images and/or a reference site. The reply is only a
 * proposal: every theme is validated (allowed values, plain text, readable colors) before the owner can preview it, and
 * nothing is saved until the owner applies one. The database is not held open while the model works.
 */
export class SuggestStoreDesign {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly themes: ThemeRepository,
    private readonly model: DesignModel | null,
    private readonly reader: ReferenceReader,
    private readonly secret: Buffer,
    private readonly limiter: RequestLimiter,
    private readonly clock: Clock = defaultClock,
    /** The plan's monthly allowance of design runs. Absent: no limit. */
    private readonly entitlements: Pick<EntitlementChecker, 'assertCanRunDesign' | 'recordDesignRun'> | null = null,
  ) {}

  async execute(tenantId: string, storeId: string, input: SuggestInput): Promise<SuggestResult> {
    assertUuid(storeId, 'storeId');
    if (!this.model) throw new BusinessRuleError('AI design is not configured on this platform');

    const prompt = this.parsePrompt(input.prompt);
    const images = parseImages(input.images);
    const referenceUrl = this.parseReference(input.referenceUrl);
    if (!prompt && images.length === 0 && !referenceUrl) throw new ValidationError('describe the store, send an image or give a reference URL');
    const count = this.parseCount(input.count);

    const store = await this.runner.run(tenantId, () => this.themes.find(storeId));
    if (!store) throw new NotFoundError('Store', storeId);

    // Before the hourly allowance, so a plan that is used up for the month does not even spend the hour's counter
    await this.entitlements?.assertCanRunDesign(tenantId);
    // Checked after the cheap validation so a malformed request does not burn the allowance
    const limit = await this.limiter.consume(tenantId);
    if (!limit.allowed) {
      // The counter is unreachable and the model costs money: refuse (fail closed) instead of spending unchecked
      if (limit.degraded) throw new UnavailableError('design suggestions are temporarily unavailable, try again in a moment');
      throw new BusinessRuleError(`design suggestions are limited per hour: try again in ${Math.ceil(limit.retryAfterSeconds / 60)} minute(s)`);
    }

    const notes: string[] = [];
    let reference: ReferenceInfo | null = null;
    if (referenceUrl) {
      reference = await this.reader.read(referenceUrl);
      notes.push(...reference.notes);
    }

    const drafts = await this.model.suggest({
      storeName: store.name,
      storeDescription: store.description,
      currentPrimaryColor: store.primaryColor,
      currentTheme: tryParseStoreTheme(store.theme),
      prompt,
      images: [...images, ...(reference?.image ? [reference.image] : [])].slice(0, MAX_IMAGES + 1),
      reference,
      count,
    });

    const now = this.clock.now();
    const suggestions: DesignSuggestion[] = [];
    for (const draft of drafts) {
      const theme = tryParseStoreTheme(draft.theme);
      if (!theme) continue;
      suggestions.push({
        name: String(draft.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || `Opção ${suggestions.length + 1}`,
        rationale: String(draft.rationale ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
        theme,
        previewToken: signPreviewToken(this.secret, { storeId, theme }, now),
      });
      if (suggestions.length === count) break;
    }
    if (suggestions.length === 0) throw new GatewayError('A IA não devolveu um design válido. Tente novamente com outra descrição.');
    // Only a run that produced something counts towards the plan
    await this.entitlements?.recordDesignRun(tenantId, storeId);
    return { suggestions, expiresAt: new Date(now.getTime() + PREVIEW_TTL_SECONDS * 1000), notes };
  }

  private parsePrompt(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new ValidationError('prompt must be a string');
    const text = value.trim();
    if (text.length > MAX_PROMPT) throw new ValidationError(`prompt must have at most ${MAX_PROMPT} characters`);
    return text || null;
  }

  private parseReference(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 500) throw new ValidationError('referenceUrl must be a URL of at most 500 characters');
    return value.trim();
  }

  private parseCount(value: unknown): number {
    if (value === undefined || value === null) return 3;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 3) throw new ValidationError('count must be an integer between 1 and 3');
    return value as number;
  }
}
