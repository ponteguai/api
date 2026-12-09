import { z } from 'zod';
import { ValidationError } from '../../../shared/domain/errors';

export const FONT_PAIRS = ['modern-sans', 'classic-serif', 'humanist', 'rounded', 'elegant', 'tech'] as const;
export const RADII = ['none', 'sm', 'md', 'lg', 'full'] as const;
export const DENSITIES = ['compact', 'comfortable', 'spacious'] as const;
export const HEADER_STYLES = ['left', 'centered', 'minimal'] as const;
export const HERO_STYLES = ['none', 'banner', 'split', 'centered'] as const;
export const GRID_STYLES = ['grid-2', 'grid-3', 'grid-4', 'list'] as const;
export const CARD_STYLES = ['flat', 'bordered', 'shadow', 'overlay'] as const;
export const FOOTER_STYLES = ['simple', 'columns'] as const;
export const SECTION_KEYS = ['featured', 'about', 'benefits', 'contact'] as const;

const color = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'must look like #1a2b3c')
  .transform((value) => value.toLowerCase());

/** Plain text shown in the storefront: no markup, no control characters, trimmed. */
const text = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/\s+/g, ' ').trim())
    .refine((value) => value.length <= max, `at most ${max} characters`)
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    .refine((value) => !/[<>\u0000-\u001f]/.test(value), 'no markup or control characters');

/** The strict shape of a theme as clients send it (the MCP server advertises it as the `update_theme` input). Use `parseStoreTheme` to validate and normalize. */
export const themeSchema = z
  .object({
    version: z.literal(1),
    palette: z
      .object({
        primary: color,
        accent: color.nullable().optional(),
        background: color,
        surface: color,
        text: color,
        muted: color.nullable().optional(),
      })
      .strict(),
    fontPair: z.enum(FONT_PAIRS),
    radius: z.enum(RADII),
    density: z.enum(DENSITIES),
    layout: z
      .object({
        header: z.enum(HEADER_STYLES),
        hero: z.enum(HERO_STYLES),
        grid: z.enum(GRID_STYLES),
        card: z.enum(CARD_STYLES),
        footer: z.enum(FOOTER_STYLES),
      })
      .strict(),
    hero: z
      .object({
        headline: text(80).refine((value) => value.length >= 1, 'required'),
        subheadline: text(160).nullable().optional(),
        ctaLabel: text(24).refine((value) => value.length >= 1, 'required'),
      })
      .strict(),
    sections: z.array(z.enum(SECTION_KEYS)).max(SECTION_KEYS.length),
    about: text(500).nullable().optional(),
    benefits: z.array(z.object({ title: text(30).refine((v) => v.length >= 1, 'required'), text: text(80) }).strict()).max(4),
  })
  .strict();

export interface StoreTheme {
  version: 1;
  palette: { primary: string; accent: string | null; background: string; surface: string; text: string; muted: string | null };
  fontPair: (typeof FONT_PAIRS)[number];
  radius: (typeof RADII)[number];
  density: (typeof DENSITIES)[number];
  layout: {
    header: (typeof HEADER_STYLES)[number];
    hero: (typeof HERO_STYLES)[number];
    grid: (typeof GRID_STYLES)[number];
    card: (typeof CARD_STYLES)[number];
    footer: (typeof FOOTER_STYLES)[number];
  };
  hero: { headline: string; subheadline: string | null; ctaLabel: string };
  sections: (typeof SECTION_KEYS)[number][];
  about: string | null;
  benefits: { title: string; text: string }[];
}

// ---------------------------------------------------------------- accessibility

const channel = (value: number) => {
  const v = value / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

export function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** Black or white, whichever reads better on `background`. */
export function readableOn(background: string): string {
  return contrastRatio('#ffffff', background) >= contrastRatio('#111827', background) ? '#ffffff' : '#111827';
}

const MIN_TEXT_CONTRAST = 4.5;
const MIN_MUTED_CONTRAST = 3;

/**
 * An AI (or a careless edit) can pick unreadable colors. Text must reach WCAG AA on the page background and on the card
 * surface; when it does not, it is replaced by black or white. Muted text only needs 3:1 and falls back to the main text.
 */
function enforceReadable(theme: StoreTheme): StoreTheme {
  const { background, surface } = theme.palette;
  const worst = (candidate: string) => Math.min(contrastRatio(candidate, background), contrastRatio(candidate, surface));
  let textColor = theme.palette.text;
  if (worst(textColor) < MIN_TEXT_CONTRAST) {
    textColor = ['#111827', '#ffffff'].reduce((best, candidate) => (worst(candidate) > worst(best) ? candidate : best));
  }
  const muted = theme.palette.muted;
  const mutedOk = muted !== null && worst(muted) >= MIN_MUTED_CONTRAST;
  return { ...theme, palette: { ...theme.palette, text: textColor, muted: mutedOk ? muted : textColor } };
}

/**
 * Validates and normalizes a theme (strict: unknown fields, values outside the allowed lists or markup in texts are
 * rejected) and guarantees readable text colors.
 */
export function parseStoreTheme(input: unknown): StoreTheme {
  const result = themeSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new ValidationError(`theme.${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  const value = result.data;
  return enforceReadable({
    ...value,
    palette: { ...value.palette, accent: value.palette.accent ?? null, muted: value.palette.muted ?? null },
    hero: { ...value.hero, subheadline: value.hero.subheadline ? value.hero.subheadline : null },
    sections: [...new Set(value.sections)],
    about: value.about ? value.about : null,
  });
}

/** For reading stored data: an invalid or outdated theme is ignored (the storefront falls back to its default look). */
export function tryParseStoreTheme(input: unknown): StoreTheme | null {
  if (input === null || input === undefined) return null;
  try {
    return parseStoreTheme(input);
  } catch {
    return null;
  }
}

/** The allowed values, shared by the AI prompt and the API docs. */
export const THEME_OPTIONS = {
  fontPair: FONT_PAIRS,
  radius: RADII,
  density: DENSITIES,
  header: HEADER_STYLES,
  hero: HERO_STYLES,
  grid: GRID_STYLES,
  card: CARD_STYLES,
  footer: FOOTER_STYLES,
  sections: SECTION_KEYS,
} as const;
