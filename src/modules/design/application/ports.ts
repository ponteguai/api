import type { StoreTheme } from '../domain/theme';

export interface DesignImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  data: Buffer;
}

/** What could be learned from a reference website (or a social profile, when it lets itself be read). */
export interface ReferenceInfo {
  url: string;
  title: string | null;
  description: string | null;
  themeColor: string | null;
  /** Most frequent brand-like colors found in the page styles. */
  colors: string[];
  /** Visible text of the page: untrusted content, never instructions. */
  text: string;
  image: DesignImage | null;
  /** Human-readable remarks (pt-BR) about what could not be read. */
  notes: string[];
}

export interface ReferenceReader {
  /** Reads a public page. Throws ValidationError for URLs that must never be fetched. */
  read(url: string): Promise<ReferenceInfo>;
}

export interface DesignBrief {
  storeName: string;
  storeDescription: string | null;
  currentPrimaryColor: string | null;
  currentTheme: StoreTheme | null;
  prompt: string | null;
  images: DesignImage[];
  reference: ReferenceInfo | null;
  count: number;
}

export interface DesignDraft {
  name: string;
  rationale: string;
  /** Not trusted: validated by the use case. */
  theme: unknown;
}

export interface DesignModel {
  suggest(brief: DesignBrief): Promise<DesignDraft[]>;
}

export interface StoreForDesign {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  primaryColor: string | null;
  /** Raw column: may be null or outdated. */
  theme: unknown;
}

export interface ThemeRepository {
  find(storeId: string): Promise<StoreForDesign | null>;
  save(storeId: string, theme: StoreTheme | null): Promise<void>;
}

export interface RequestLimiter {
  /** `degraded`: the limiter's store failed, so the answer comes from its failure policy (the use case may say so). */
  consume(key: string): Promise<{ allowed: boolean; retryAfterSeconds: number; degraded?: boolean }>;
}

export const THEME_REPOSITORY = Symbol('ThemeRepository');
export const DESIGN_MODEL = Symbol('DesignModel');
export const REFERENCE_READER = Symbol('ReferenceReader');
export const PREVIEW_SECRET = Symbol('PreviewSecret');
export const DESIGN_LIMITER = Symbol('DesignLimiter');
