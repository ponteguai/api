import type { ApiClient } from './api.js';
import { mediaToApi } from './config.js';

export interface UploadTicket {
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  publicUrl: string;
  expiresAt: string;
  maxBytes: number;
}

export type UploadPurpose = 'product' | 'logo' | 'banner';

/** Asks the API for a signed upload ticket (`POST /stores/:storeId/uploads`). */
export const requestUploadTicket = (api: ApiClient, storeId: string, body: { contentType: string; sizeBytes: number; purpose: UploadPurpose }) =>
  api.post<UploadTicket>(`/stores/${storeId}/uploads`, body);

/** PUTs the file to the ticket's URL with exactly the ticket's headers, like the browser does (file bytes never pass through the API routes). */
export async function putToTicket(ticket: UploadTicket, bytes: Buffer, headers: Record<string, string> = ticket.headers): Promise<Response> {
  return fetch(mediaToApi(ticket.uploadUrl), { method: ticket.method, headers, body: new Uint8Array(bytes) });
}

/** Ticket + PUT in one go; returns the public URL to save in a product's `imageUrls` or a store's `logoUrl`. */
export async function uploadImage(api: ApiClient, storeId: string, bytes: Buffer, options: { contentType?: string; purpose?: UploadPurpose } = {}): Promise<UploadTicket> {
  const contentType = options.contentType ?? 'image/png';
  const ticket = await requestUploadTicket(api, storeId, { contentType, sizeBytes: bytes.length, purpose: options.purpose ?? 'product' });
  const response = await putToTicket(ticket, bytes);
  if (!response.ok) throw new Error(`upload PUT failed: ${response.status} ${await response.text()}`);
  return ticket;
}
