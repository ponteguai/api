/**
 * Sends a WhatsApp message to a buyer from the store's own connected channel. It never throws: the outcome says what
 * happened, so a notification can be recorded as sent, failed or skipped.
 */
export type BuyerWhatsappResult = 'sent' | 'no_channel' | 'failed';

export interface BuyerWhatsapp {
  /** `phone` is digits with the country code (see `toWhatsappNumber`). */
  send(input: { tenantId: string; storeId: string; phone: string; text: string }): Promise<BuyerWhatsappResult>;
}

export const BUYER_WHATSAPP = Symbol('BuyerWhatsapp');

/** No messaging at all (tests, or a module that has no channels): every send is skipped. */
export const NO_BUYER_WHATSAPP: BuyerWhatsapp = { send: () => Promise.resolve('no_channel') };
