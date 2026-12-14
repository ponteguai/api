import type { StoreTheme } from '../domain/theme';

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

export const THEME_REPOSITORY = Symbol('ThemeRepository');
export const PREVIEW_SECRET = Symbol('PreviewSecret');
