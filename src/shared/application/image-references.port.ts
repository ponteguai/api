/**
 * Image URLs may point anywhere on https, or at the platform's own storage (which can be plain http in local
 * development). References to our own storage are additionally checked for tenant ownership before they are saved.
 */
export interface ImageReferences {
  /** True when the URL points at the platform's own storage (public base URL). */
  owns(url: string): boolean;
  /**
   * Throws ValidationError when an own URL has an unexpected shape, belongs to another tenant, or its object was never
   * uploaded. URLs that are not ours are ignored. Throws UnavailableError when the storage cannot be asked.
   */
  assertUsable(tenantId: string, urls: readonly string[]): Promise<void>;
}

export const IMAGE_REFERENCES = Symbol('ImageReferences');

/** Used when no storage is configured: only plain https URLs exist. */
export const NO_OWN_IMAGES: ImageReferences = {
  owns: () => false,
  assertUsable: () => Promise.resolve(),
};
