import { NotFoundError, UnavailableError } from '../../../shared/domain/errors';
import { normalizePostalCode, type PostalCodeAddress } from '../domain/postal-code';
import type { PostalCodeProvider } from './ports';

const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const NOT_FOUND_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 5_000;

interface CacheEntry {
  address: PostalCodeAddress | null;
  expiresAt: number;
}

/**
 * Street, neighborhood, city and state of a CEP, to prefill address forms. Providers are asked in order: the first
 * address wins; a CEP is "not found" only when a provider said so and none found it; when every provider failed the
 * lookup is unavailable (forms then just stay manual). Answers are cached in memory (CEPs rarely change).
 */
export class LookupPostalCode {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly providers: readonly PostalCodeProvider[],
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  async execute(postalCode: unknown): Promise<PostalCodeAddress> {
    const digits = normalizePostalCode(postalCode);
    const cached = this.cache.get(digits);
    if (cached && cached.expiresAt > this.now()) return this.answer(cached.address, digits);

    let notFound = false;
    for (const provider of this.providers) {
      try {
        const address = await provider.lookup(digits);
        if (address) {
          this.remember(digits, address, FOUND_TTL_MS);
          return address;
        }
        notFound = true;
      } catch (error) {
        this.log(`postal code provider ${provider.name} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    if (!notFound) throw new UnavailableError('The postal code service is unavailable. Fill in the address by hand.');
    this.remember(digits, null, NOT_FOUND_TTL_MS);
    return this.answer(null, digits);
  }

  private answer(address: PostalCodeAddress | null, digits: string): PostalCodeAddress {
    if (!address) throw new NotFoundError('PostalCode', digits);
    return address;
  }

  private remember(digits: string, address: PostalCodeAddress | null, ttlMs: number): void {
    // Map keeps insertion order: dropping the first key evicts the oldest entry
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.delete(digits);
    this.cache.set(digits, { address, expiresAt: this.now() + ttlMs });
  }
}
