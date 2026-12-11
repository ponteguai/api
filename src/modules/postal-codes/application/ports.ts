import type { PostalCodeAddress } from '../domain/postal-code';

/** One CEP database (BrasilAPI, ViaCEP...). */
export interface PostalCodeProvider {
  readonly name: string;
  /** null when the provider says the CEP does not exist; throws (GatewayError) when it cannot answer. */
  lookup(digits: string): Promise<PostalCodeAddress | null>;
}

export const POSTAL_CODE_PROVIDERS = Symbol('PostalCodeProviders');
