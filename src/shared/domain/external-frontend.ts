/**
 * A store that lists allowed origins (`stores.allowed_origins`) is served by its own frontend: the first origin is its
 * address. The storefront stops rendering the store and points visitors there, and buyer e-mails link to it.
 */
export function externalFrontendUrl(allowedOrigins: readonly string[] | null | undefined): string | null {
  return allowedOrigins?.[0] ?? null;
}
