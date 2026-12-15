import { randomUUID } from 'node:crypto';
import { ValidationError } from '../../../shared/domain/errors';
import { optionalText, requireText } from '../../../shared/domain/validation';

export const MAX_BANNERS = 6;
export const BANNER_TONES = ['dark', 'light'] as const;
export const BANNER_POSITIONS = ['left', 'right'] as const;

/**
 * A banner of the store's home page (the storefront shows the visible ones, in this order, before the products).
 * It is either a picture that carries its own text (no `title`, `text` or `ctaLabel`) or a picture with text and an
 * optional button drawn over it.
 */
export interface StoreBanner {
  id: string;
  /** The picture on wide screens (about 1920 px wide). */
  imageUrl: string;
  /** A picture for phones (about 4:5); null: storefronts reuse `imageUrl`. */
  mobileImageUrl: string | null;
  /** Describes the picture (it names the link when the banner has no text). */
  alt: string;
  title: string | null;
  text: string | null;
  /** The label of the button; needs a `link`. A banner with a link and no label is a link as a whole. */
  ctaLabel: string | null;
  /** An https address, or an internal page of the store (a path starting with `/`, e.g. `/perfumes`). Null: not clickable. */
  link: string | null;
  /** `dark`: light text over a dark picture; `light`: dark text over a light one. */
  tone: (typeof BANNER_TONES)[number];
  /** The side the text sits on, on wide screens. */
  position: (typeof BANNER_POSITIONS)[number];
  /** The owner's switch: a banner that is off is kept but never shown. */
  active: boolean;
  /** ISO instants: shown from `startsAt` (inclusive) until `endsAt` (exclusive); either can be null. */
  startsAt: string | null;
  endsAt: string | null;
}

export type StoreBannerInput = { [K in keyof StoreBanner]?: unknown };

/** What storefronts receive: only the visible banners, without the owner's switch and schedule. */
export type PublicBanner = Omit<StoreBanner, 'active' | 'startsAt' | 'endsAt'>;

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// An internal page: one slash, then URL-safe characters (no scheme, no protocol-relative `//`, no backslash)
const INTERNAL_PATH_RE = /^\/(?!\/)[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#[\]]*$/;

function parseImage(value: unknown, field: string, isOwnUrl: (url: string) => boolean): string {
  const text = requireText(value, field, 1, 500);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError(`${field} must be a valid URL`);
  }
  if (url.username || url.password) throw new ValidationError(`${field} must be an https URL`);
  // Our own storage may be plain http in local development
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isOwnUrl(url.href))) throw new ValidationError(`${field} must be an https URL`);
  return url.href;
}

function parseLink(value: unknown): string | null {
  const text = optionalText(value, 'link', 500);
  if (text === null) return null;
  if (text.startsWith('/')) {
    if (!INTERNAL_PATH_RE.test(text)) throw new ValidationError('link must be an internal page such as /perfumes, or an https address');
    return text;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError('link must be an internal page such as /perfumes, or an https address');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new ValidationError('link must be an internal page such as /perfumes, or an https address');
  return url.href;
}

function parseInstant(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a date and time`);
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw new ValidationError(`${field} must be a date and time`);
  return time.toISOString();
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback: T): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new ValidationError(`${field} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

function parseBanner(raw: unknown, position: number, isOwnUrl: (url: string) => boolean, newId: () => string): StoreBanner {
  const label = `banners[${position}]`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ValidationError(`${label} must be an object`);
  const input = raw as StoreBannerInput;
  const known = new Set<string>(['id', 'imageUrl', 'mobileImageUrl', 'alt', 'title', 'text', 'ctaLabel', 'link', 'tone', 'position', 'active', 'startsAt', 'endsAt']);
  for (const key of Object.keys(input)) if (!known.has(key)) throw new ValidationError(`${label}.${key} is not a banner field`);

  const id = input.id === undefined || input.id === null || input.id === '' ? newId() : input.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new ValidationError(`${label}.id is not valid`);

  const mobile = input.mobileImageUrl === undefined || input.mobileImageUrl === null || input.mobileImageUrl === '' ? null : parseImage(input.mobileImageUrl, `${label}.mobileImageUrl`, isOwnUrl);
  const title = optionalText(input.title, `${label}.title`, 80);
  const text = optionalText(input.text, `${label}.text`, 200);
  const ctaLabel = optionalText(input.ctaLabel, `${label}.ctaLabel`, 40);
  const link = parseLink(input.link);
  if (ctaLabel !== null && link === null) throw new ValidationError(`${label}.ctaLabel needs a link`);
  if (input.active !== undefined && typeof input.active !== 'boolean') throw new ValidationError(`${label}.active must be true or false`);
  const startsAt = parseInstant(input.startsAt, `${label}.startsAt`);
  const endsAt = parseInstant(input.endsAt, `${label}.endsAt`);
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) throw new ValidationError(`${label}.endsAt must be after startsAt`);

  return {
    id,
    imageUrl: parseImage(input.imageUrl, `${label}.imageUrl`, isOwnUrl),
    mobileImageUrl: mobile,
    // A picture with no text needs a description (it names the link or the picture for screen readers)
    alt: requireText(input.alt, `${label}.alt`, 1, 200),
    title,
    text,
    ctaLabel,
    link,
    tone: oneOf(input.tone, BANNER_TONES, `${label}.tone`, 'dark'),
    position: oneOf(input.position, BANNER_POSITIONS, `${label}.position`, 'right'),
    active: input.active ?? true,
    startsAt,
    endsAt,
  };
}

/** Validates the complete list the owner sends (it replaces the old one) and gives new banners an id. */
export function parseBanners(value: unknown, options: { isOwnUrl?: (url: string) => boolean; newId?: () => string } = {}): StoreBanner[] {
  if (!Array.isArray(value)) throw new ValidationError('banners must be a list');
  if (value.length > MAX_BANNERS) throw new ValidationError(`banners accepts at most ${MAX_BANNERS} banners`);
  const banners = value.map((raw, position) => parseBanner(raw, position, options.isOwnUrl ?? (() => false), options.newId ?? randomUUID));
  if (new Set(banners.map((banner) => banner.id)).size !== banners.length) throw new ValidationError('banners have a repeated id');
  return banners;
}

/** Every picture the banners point at (the ones in our own storage must stay uploaded and are never swept). */
export function bannerImageUrls(banners: readonly StoreBanner[]): string[] {
  return banners.flatMap((banner) => (banner.mobileImageUrl === null ? [banner.imageUrl] : [banner.imageUrl, banner.mobileImageUrl]));
}

/** Whether a banner shows at `now`: switched on and inside its schedule. */
export function isBannerVisible(banner: StoreBanner, now: Date): boolean {
  if (!banner.active) return false;
  const time = now.getTime();
  if (banner.startsAt !== null && Date.parse(banner.startsAt) > time) return false;
  if (banner.endsAt !== null && Date.parse(banner.endsAt) <= time) return false;
  return true;
}

export function visibleBanners(banners: readonly StoreBanner[], now: Date): PublicBanner[] {
  return banners
    .filter((banner) => isBannerVisible(banner, now))
    .map((banner) => ({
      id: banner.id,
      imageUrl: banner.imageUrl,
      mobileImageUrl: banner.mobileImageUrl,
      alt: banner.alt,
      title: banner.title,
      text: banner.text,
      ctaLabel: banner.ctaLabel,
      link: banner.link,
      tone: banner.tone,
      position: banner.position,
    }));
}
