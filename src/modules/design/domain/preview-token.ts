import { createHmac, timingSafeEqual } from 'node:crypto';
import { UnauthenticatedError } from '../../../shared/domain/errors';
import { parseStoreTheme, type StoreTheme } from './theme';

const MAX_TOKEN_LENGTH = 12_000;
export const PREVIEW_TTL_SECONDS = 30 * 60;

const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');

/**
 * A short-lived, signed token that carries a theme and the store it is meant for. It lets the dashboard show a store
 * with a design that is not saved yet, without storing drafts and without any login on the storefront side.
 */
export function signPreviewToken(secret: Buffer, input: { storeId: string; theme: StoreTheme }, now: Date, ttlSeconds = PREVIEW_TTL_SECONDS): string {
  const payload = b64(JSON.stringify({ s: input.storeId, t: input.theme, e: Math.floor(now.getTime() / 1000) + ttlSeconds }));
  const mac = createHmac('sha256', secret).update(payload).digest();
  return `${payload}.${b64(mac)}`;
}

/** Returns the theme when the signature is valid, the token has not expired and it was issued for `storeId`. */
export function verifyPreviewToken(secret: Buffer, token: unknown, storeId: string, now: Date): StoreTheme {
  const invalid = () => new UnauthenticatedError('Invalid or expired preview token');
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) throw invalid();
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) throw invalid();

  const expected = createHmac('sha256', secret).update(payload).digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw invalid();

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { s?: unknown; t?: unknown; e?: unknown };
    if (data.s !== storeId || typeof data.e !== 'number' || data.e * 1000 < now.getTime()) throw invalid();
    return parseStoreTheme(data.t);
  } catch (error) {
    if (error instanceof UnauthenticatedError) throw error;
    throw invalid();
  }
}
