/** One page of a list plus how many rows match the filter in total (exposed as the `X-Total-Count` header). */
export interface Page<T> {
  items: T[];
  total: number;
}

export const TOTAL_COUNT_HEADER = 'X-Total-Count';
