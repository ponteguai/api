/**
 * The WhatsApp message that asks a buyer to rate a delivered order, written in the first person plural from the store.
 * Same rules as the other buyer messages: plain text, every dynamic value flattened to one line and capped, and only an
 * http(s) link is kept. Without a usable link there is nothing to ask, so the result is null.
 */

const plain = (value: string | null | undefined, max = 120): string => (value ?? '').replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '').trim().slice(0, max);

function link(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function renderReviewRequestWhatsapp(input: {
  /** The second message: a short nudge for a buyer who has not answered the first. */
  reminder: boolean;
  storeName: string;
  reference: string;
  buyerName: string | null;
  /** The page where the buyer rates the order. */
  reviewUrl: string | null;
}): string | null {
  const url = link(input.reviewUrl);
  if (!url) return null;
  const firstName = plain(input.buyerName, 60).split(' ')[0] ?? '';
  const greeting = firstName ? `Oi, ${firstName}!` : 'Oi!';
  const order = `pedido *${plain(input.reference, 20)}* na ${plain(input.storeName)}`;

  if (input.reminder) {
    return [`${greeting} Ainda dá tempo de contar como foi o seu ${order}. Leva menos de um minuto:`, url, 'Se algo não saiu como esperado, é só responder por aqui.'].join('\n');
  }
  return [`${greeting} Seu ${order} foi entregue. Como foi a sua experiência? Avalie em menos de um minuto:`, url, 'Se algo não saiu como esperado, é só responder por aqui.'].join('\n');
}
