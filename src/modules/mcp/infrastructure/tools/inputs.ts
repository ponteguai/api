import { z } from 'zod';

export const MAX_PAGE = 50;
export const DEFAULT_PAGE = 20;

export const uuidField = (what: string) => z.uuid().describe(`${what} (uuid, as returned by the list tools).`);

export const paging = {
  limit: z.number().int().min(1).max(MAX_PAGE).optional().describe(`How many items to return (1-${MAX_PAGE}, default ${DEFAULT_PAGE}).`),
  offset: z.number().int().min(0).max(100_000).optional().describe('How many items to skip, to read the next page (default 0).'),
};

export const searchField = (what: string) => z.string().trim().max(100).optional().describe(what);

/** `{ items, total, limit, offset, hasMore }` of a page: small, with the total so the model knows when to stop. */
export function pageOf<T>(page: { items: T[]; total: number }, input: { limit?: number | undefined; offset?: number | undefined }) {
  const limit = input.limit ?? DEFAULT_PAGE;
  const offset = input.offset ?? 0;
  return { items: page.items, total: page.total, limit, offset, hasMore: offset + page.items.length < page.total };
}

/** Optional fields are only sent to a use case when the caller gave them: `undefined` means "keep" there. */
export function defined<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<T>;
}
