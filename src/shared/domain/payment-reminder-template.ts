/**
 * The WhatsApp reminder for an order still waiting for its payment, written in the first person plural from the store.
 * Same rules as the other buyer messages: plain text, every dynamic value flattened to one line and capped, and only an
 * http(s) link is kept. Without a usable link there is nothing to remind about, so the result is null.
 */

export type PaymentReminderNumber = 1 | 2;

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

export function renderPaymentReminderWhatsapp(input: {
  reminder: PaymentReminderNumber;
  storeName: string;
  reference: string;
  buyerName: string | null;
  /** Already formatted (R$ 51,00). */
  total: string;
  paymentUrl: string | null;
}): string | null {
  const url = link(input.paymentUrl);
  if (!url) return null;
  const firstName = plain(input.buyerName, 60).split(' ')[0] ?? '';
  const greeting = firstName ? `Oi, ${firstName}!` : 'Oi!';
  const order = `seu pedido *${plain(input.reference, 20)}* na ${plain(input.storeName)} (${plain(input.total, 30)})`;

  if (input.reminder === 2) {
    return [
      `${greeting} ${order[0]!.toUpperCase()}${order.slice(1)} ainda aguarda o pagamento. O link continua valendo:`,
      url,
      'Se já pagou, é só ignorar esta mensagem. Estamos por aqui para qualquer dúvida.',
    ].join('\n');
  }
  return [
    `${greeting} Passando para lembrar que ${order} está aguardando o pagamento.`,
    `Link: ${url}`,
    'Se já pagou, pode ignorar esta mensagem. Qualquer dúvida é só responder por aqui.',
  ].join('\n');
}
