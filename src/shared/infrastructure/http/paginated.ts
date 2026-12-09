import type { Response } from 'express';
import { TOTAL_COUNT_HEADER, type Page } from '../../domain/pagination';

/** Sends the page as a plain array (the body contract) and the total in `X-Total-Count`. */
export function sendPage<T>(response: Response, page: Page<T>): T[] {
  response.setHeader(TOTAL_COUNT_HEADER, String(page.total));
  return page.items;
}
