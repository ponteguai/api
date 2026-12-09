import { ValidationError } from '../../../shared/domain/errors';
import { isUuid } from '../../../shared/domain/validation';

export const UPLOAD_PURPOSES = ['product', 'logo', 'banner'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

/** Raster formats only. SVG is refused on purpose: it can carry scripts and is served from our origin/CDN. */
export const IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
} as const;
export type ImageContentType = keyof typeof IMAGE_TYPES;
export const ALLOWED_IMAGE_MIME_TYPES = Object.keys(IMAGE_TYPES) as ImageContentType[];

export const CONTENT_TYPE_BY_EXTENSION: Record<string, ImageContentType> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
};

export interface UploadRequest {
  contentType: ImageContentType;
  sizeBytes: number;
  purpose: UploadPurpose;
}

export function parseUploadRequest(input: { contentType?: unknown; sizeBytes?: unknown; purpose?: unknown }, maxBytes: number): UploadRequest {
  const contentType = typeof input.contentType === 'string' ? input.contentType.trim().toLowerCase() : '';
  if (!Object.prototype.hasOwnProperty.call(IMAGE_TYPES, contentType)) {
    throw new ValidationError(`contentType must be one of: ${Object.keys(IMAGE_TYPES).join(', ')}`);
  }
  const { sizeBytes } = input;
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
    throw new ValidationError('sizeBytes must be a positive integer');
  }
  if (sizeBytes > maxBytes) {
    throw new ValidationError(`images can have at most ${maxBytes} bytes (${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`);
  }
  if (typeof input.purpose !== 'string' || !(UPLOAD_PURPOSES as readonly string[]).includes(input.purpose)) {
    throw new ValidationError(`purpose must be one of: ${UPLOAD_PURPOSES.join(', ')}`);
  }
  return { contentType: contentType as ImageContentType, sizeBytes, purpose: input.purpose as UploadPurpose };
}

/** `<tenant>/<store>/<purpose>/<uuid>.<ext>`: random, unguessable, and prefixed by the owner. */
export function buildObjectKey(input: { tenantId: string; storeId: string; purpose: UploadPurpose; id: string; contentType: ImageContentType }): string {
  return `${input.tenantId}/${input.storeId}/${input.purpose}/${input.id}.${IMAGE_TYPES[input.contentType]}`;
}

export interface ParsedObjectKey {
  tenantId: string;
  storeId: string;
  purpose: UploadPurpose;
  id: string;
  contentType: ImageContentType;
}

const KEY_RE = /^([^/]+)\/([^/]+)\/(product|logo|banner)\/([^/.]+)\.(jpg|png|webp|avif)$/;

/** Null when the key is not exactly the shape this platform generates. */
export function parseObjectKey(key: string): ParsedObjectKey | null {
  const match = KEY_RE.exec(key);
  if (!match) return null;
  const [, tenantId, storeId, purpose, id, extension] = match;
  if (!isUuid(tenantId) || !isUuid(storeId) || !isUuid(id)) return null;
  return {
    tenantId: tenantId.toLowerCase(),
    storeId: storeId.toLowerCase(),
    purpose: purpose as UploadPurpose,
    id: id.toLowerCase(),
    contentType: CONTENT_TYPE_BY_EXTENSION[extension!]!,
  };
}

/** The first bytes of the file must be the format that was declared (checked where we receive the bytes ourselves). */
export function matchesImageSignature(contentType: ImageContentType, bytes: Uint8Array): boolean {
  const startsWith = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte);
  switch (contentType) {
    case 'image/jpeg':
      return startsWith(0xff, 0xd8, 0xff);
    case 'image/png':
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/webp':
      return startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    case 'image/avif':
      // ISO BMFF: size(4) + "ftyp" + brand "avif" or "avis"
      return bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 && bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && (bytes[11] === 0x66 || bytes[11] === 0x73);
  }
}

/**
 * The part of `url` below `base` (a public base URL, with or without a path), or null when the URL is not under it.
 * Dot segments are already resolved by URL parsing, so `base/../other` cannot slip through.
 */
export function keyUnderBase(url: string, base: string): string | null {
  let target: URL;
  let root: URL;
  try {
    target = new URL(url);
    root = new URL(base);
  } catch {
    return null;
  }
  const rootPath = root.pathname.replace(/\/+$/, '');
  if (target.origin !== root.origin || !target.pathname.startsWith(`${rootPath}/`)) return null;
  const rest = target.pathname.slice(rootPath.length + 1);
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}
