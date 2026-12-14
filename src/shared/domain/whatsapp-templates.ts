import { TEST_ORDER_NOTICE } from './email-templates';

/**
 * Plain-text WhatsApp messages to buyers, the counterpart of the buyer e-mails. Every dynamic value is flattened to one
 * line and capped, and only http(s) links are kept: the text is written by the platform, never by the buyer or the store.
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

const greeting = (buyerName: string | null) => {
  const name = plain(buyerName, 60);
  return name ? `Olá, ${name}!` : 'Olá!';
};

const finish = (parts: Array<string | null | false>, test: boolean | undefined) => [test ? `*${TEST_ORDER_NOTICE}*` : null, ...parts].filter((part): part is string => Boolean(part)).join('\n');

const storeLine = (storeUrl: string | null | undefined) => {
  const url = link(storeUrl);
  return url ? `Ir para a loja: ${url}` : null;
};

export interface OrderWhatsappLine {
  description: string;
  quantity: number;
  /** Already formatted (R$ 51,00). */
  total: string;
}

export function renderOrderPlacedWhatsapp(input: {
  storeName: string;
  reference: string;
  buyerName: string | null;
  lines: OrderWhatsappLine[];
  total: string;
  paymentUrl: string | null;
  storeUrl?: string | null;
  test?: boolean;
}): string {
  const payment = link(input.paymentUrl);
  return finish(
    [
      `${greeting(input.buyerName)} Recebemos seu pedido *${plain(input.reference, 20)}* na ${plain(input.storeName)}.`,
      '',
      ...input.lines.slice(0, 10).map((line) => `- ${Math.trunc(line.quantity)} x ${plain(line.description, 80)}: ${plain(line.total, 30)}`),
      input.lines.length > 10 ? `- e mais ${input.lines.length - 10} item(ns)` : null,
      `Total: *${plain(input.total, 30)}*`,
      '',
      payment ? `Para concluir a compra, pague por este link: ${payment}` : 'Entraremos em contato com as instruções de pagamento.',
      storeLine(input.storeUrl),
    ],
    input.test,
  );
}

export type ShipmentWhatsappEvent = 'shipped' | 'delivered' | 'problem';

export function renderShipmentWhatsapp(input: {
  event: ShipmentWhatsappEvent;
  storeName: string;
  reference: string;
  buyerName: string | null;
  carrier: string | null;
  trackingCode: string | null;
  trackingUrl: string | null;
  /** Already formatted (dd/mm/aaaa) or null. */
  estimatedDelivery: string | null;
  storeUrl?: string | null;
  test?: boolean;
}): string {
  const store = plain(input.storeName);
  const reference = plain(input.reference, 20);
  const headline = {
    shipped: `Seu pedido *${reference}* na ${store} foi enviado! 📦`,
    delivered: `Seu pedido *${reference}* na ${store} foi entregue.`,
    problem: `Houve um problema na entrega do seu pedido *${reference}* na ${store}. Já estamos cuidando disso e vamos resolver com você.`,
  }[input.event];
  const tracking = link(input.trackingUrl);
  const details = [
    input.carrier ? `Transportadora: ${plain(input.carrier, 60)}` : null,
    input.trackingCode ? `Código de rastreio: ${plain(input.trackingCode, 40)}` : null,
    input.estimatedDelivery && input.event !== 'delivered' ? `Previsão de entrega: ${plain(input.estimatedDelivery, 20)}` : null,
    tracking && input.event === 'shipped' ? `Rastrear: ${tracking}` : null,
  ];
  return finish([greeting(input.buyerName), headline, ...details, storeLine(input.storeUrl), 'Dúvidas? É só responder esta mensagem.'], input.test);
}

/**
 * The quote the store priced for a custom (off-catalog) request, sent to the customer who asked for it on WhatsApp.
 * Written in the first person like the agent that took the request ("Aguarde que retorno com a cotação").
 */
export function renderQuoteWhatsapp(input: {
  storeName: string;
  buyerName: string | null;
  reference: string;
  lines: OrderWhatsappLine[];
  total: string;
  paymentUrl: string | null;
  storeUrl?: string | null;
  test?: boolean;
}): string {
  const payment = link(input.paymentUrl);
  return finish(
    [
      `${greeting(input.buyerName)} Voltei com a cotação do seu pedido na ${plain(input.storeName)} (ref. *${plain(input.reference, 20)}*):`,
      '',
      ...input.lines.slice(0, 10).map((line) => `- ${Math.trunc(line.quantity)} x ${plain(line.description, 80)}: ${plain(line.total, 30)}`),
      input.lines.length > 10 ? `- e mais ${input.lines.length - 10} item(ns)` : null,
      `Total: *${plain(input.total, 30)}*`,
      '',
      payment ? `Se estiver tudo certo, é só pagar por este link: ${payment}` : 'Se estiver tudo certo, me responda por aqui que eu te passo como pagar.',
      'Quer ajustar algo? Me diga que eu vejo com você.',
      storeLine(input.storeUrl),
    ],
    input.test,
  );
}

export function renderRefundWhatsapp(input: {
  storeName: string;
  reference: string;
  buyerName: string | null;
  /** Already formatted (R$ 25,00). */
  amount: string;
  full: boolean;
  storeUrl?: string | null;
  test?: boolean;
}): string {
  const store = plain(input.storeName);
  const reference = plain(input.reference, 20);
  const amount = plain(input.amount, 30);
  return finish(
    [
      greeting(input.buyerName),
      input.full ? `O valor total do seu pedido *${reference}* na ${store} (${amount}) foi estornado.` : `Um estorno parcial de ${amount} do seu pedido *${reference}* na ${store} foi realizado.`,
      'O prazo para o valor aparecer na sua fatura ou conta depende do meio de pagamento e do seu banco.',
      storeLine(input.storeUrl),
      'Dúvidas? É só responder esta mensagem.',
    ],
    input.test,
  );
}
