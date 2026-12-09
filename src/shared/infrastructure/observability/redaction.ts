export const REDACTED = '[REDACTED]';

const MAX_STRING_LENGTH = 2_000;
const MAX_DEPTH = 6;

// Keys whose values are credentials or bearer material, matched by substring on the lower-cased key
const SENSITIVE_KEY = /(authorization|cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|signature|credential|ciphertext|session|jwt|bearer|dsn)/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PATTERNS: Array<[RegExp, string | ((match: string, ...groups: string[]) => string)]> = [
  // Base64 payloads (uploaded or generated images) are huge and personal
  [/data:[a-z0-9.+/-]+;base64,[A-Za-z0-9+/=_-]{16,}/gi, 'data:[REDACTED];base64,[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, `Basic ${REDACTED}`],
  // JWTs (Clerk sessions) and anything shaped like one
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}/g, REDACTED],
  // Provider keys: Stripe (sk_live_..., whsec_...), Pagar.me (sk_...), OpenAI/Gemini-style (sk-..., AIza...)
  [/\b(?:sk|pk|rk|whsec|ak)_[A-Za-z0-9_]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, REDACTED],
  // Credentials inside URLs: user:pass@host and secret-looking query parameters
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/([?&](?:token|key|secret|signature|sig|password|code|apikey|api_key|access_token|preview)=)[^&\s"']+/gi, `$1${REDACTED}`],
];

// Order access tokens, preview tokens, webhook secrets and friends are long opaque strings. UUIDs (ids) are not secrets.
const OPAQUE_RUN = /[A-Za-z0-9_-]{32,}(?:\.[A-Za-z0-9_-]{8,})*/g;

/** Removes secrets and personal payloads from free text. Applied to every log message and error text. */
export function scrubString(input: string): string {
  let text = input.length > MAX_STRING_LENGTH * 4 ? input.slice(0, MAX_STRING_LENGTH * 4) : input;
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement as string);
  text = text.replace(OPAQUE_RUN, (match) => (UUID.test(match) ? match : REDACTED));
  return text.length > MAX_STRING_LENGTH ? `${text.slice(0, MAX_STRING_LENGTH)}...[truncated]` : text;
}

export const isSensitiveKey = (key: string): boolean => SENSITIVE_KEY.test(key);

/**
 * Copy of `value` that is safe to log or send to an error tracker: sensitive keys are masked, strings scrubbed,
 * buffers summarized, errors reduced to name/message/stack, depth and size bounded. Never throws.
 */
export function redactDeep(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[binary ${value.byteLength} bytes]`;
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);

  if (value instanceof Error) {
    return { name: value.name, message: scrubString(value.message), stack: value.stack ? scrubString(value.stack) : undefined };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactDeep(item, depth + 1, seen));

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    result[key] = isSensitiveKey(key) ? REDACTED : redactDeep(item, depth + 1, seen);
  }
  return result;
}

/** Header names that never reach logs or the error tracker, whatever their value looks like. */
export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, isSensitiveKey(name) || /^(x-api-key|proxy-authorization)$/i.test(name) ? REDACTED : redactDeep(value)]),
  );
}
