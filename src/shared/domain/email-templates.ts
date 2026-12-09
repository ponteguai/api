import type { Role } from './access';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only absolute http(s) URLs may become links; anything else (javascript:, data:, ...) is dropped. */
export function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Header values must be single-line. */
export function singleLine(value: string, max = 150): string {
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

const ROLE_LABEL: Record<Role, string> = {
  owner: 'proprietário',
  admin: 'administrador',
  operator: 'operador',
  support: 'suporte',
};

/** Prefix of the subject of every buyer e-mail about a test order (the store's gateway is in sandbox mode). */
export const TEST_SUBJECT_PREFIX = '[TESTE] ';
/** First line of the body of buyer e-mails about a test order. */
export const TEST_ORDER_NOTICE = 'Este é um pedido de TESTE: a loja está em modo de teste e nenhum pagamento real foi cobrado.';

const subjectFor = (subject: string, test: boolean | undefined): string => singleLine(`${test ? TEST_SUBJECT_PREFIX : ''}${subject}`);

function layout(title: string, bodyHtml: string, test = false): string {
  const notice = test ? `<p style="margin:0 0 16px;padding:10px 12px;background:#fff3cd;border-radius:6px"><strong>${escapeHtml(TEST_ORDER_NOTICE)}</strong></p>` : '';
  return `<!doctype html>
<html lang="pt-BR"><body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2933">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center">
<table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:28px">
<tr><td>${notice}<h1 style="margin:0 0 16px;font-size:20px">${escapeHtml(title)}</h1>${bodyHtml}</td></tr>
</table></td></tr></table></body></html>`;
}

function button(url: string, label: string): string {
  return `<p style="margin:24px 0"><a href="${escapeHtml(url)}" style="background:#0b5fff;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;display:inline-block">${escapeHtml(label)}</a></p>`;
}

export function renderTeamInvitation(input: {
  tenantName: string;
  inviterName: string | null;
  role: Role;
  acceptUrl: string;
  expiresAt: Date;
}): RenderedEmail {
  const inviter = input.inviterName ?? 'Alguém da equipe';
  const role = ROLE_LABEL[input.role];
  const expires = input.expiresAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const url = safeUrl(input.acceptUrl);
  const subject = singleLine(`Convite para ${input.tenantName}`);
  const intro = `${inviter} convidou você para participar de ${input.tenantName} como ${role}.`;
  const outro = `O convite vale até ${expires}. Se você não esperava este e-mail, pode ignorá-lo.`;

  return {
    subject,
    html: layout(
      subject,
      `<p>${escapeHtml(intro)}</p>${url ? button(url, 'Aceitar convite') : ''}<p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`,
    ),
    text: [intro, url ? `Aceitar convite: ${url}` : '', outro].filter(Boolean).join('\n\n'),
  };
}

export interface OrderEmailLine {
  description: string;
  quantity: number;
  unitPrice: string;
  total: string;
}

export function renderOrderConfirmation(input: {
  storeName: string;
  reference: string;
  lines: OrderEmailLine[];
  total: string;
  paymentUrl: string | null;
  /** The order is a test order: the subject gets `[TESTE] ` and the body starts by saying so. */
  test?: boolean;
}): RenderedEmail {
  const subject = subjectFor(`Pedido ${input.reference} recebido - ${input.storeName}`, input.test);
  const url = safeUrl(input.paymentUrl);
  const rows = input.lines
    .map(
      (line) =>
        `<tr><td style="padding:6px 0">${line.quantity} × ${escapeHtml(line.description)}</td><td align="right" style="padding:6px 0">${escapeHtml(line.total)}</td></tr>`,
    )
    .join('');
  const pay = url ? 'Para concluir a compra, finalize o pagamento pelo link abaixo.' : 'Entraremos em contato com as instruções de pagamento.';

  return {
    subject,
    html: layout(
      `Recebemos seu pedido ${input.reference}`,
      `<p>Obrigado por comprar na ${escapeHtml(input.storeName)}.</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid #e4e7eb;border-bottom:1px solid #e4e7eb">${rows}
<tr><td style="padding:8px 0"><strong>Total</strong></td><td align="right"><strong>${escapeHtml(input.total)}</strong></td></tr></table>
<p>${escapeHtml(pay)}</p>${url ? button(url, 'Pagar agora') : ''}`,
      input.test,
    ),
    text: [
      input.test ? TEST_ORDER_NOTICE : '',
      `Recebemos seu pedido ${input.reference} na ${input.storeName}.`,
      ...input.lines.map((line) => `${line.quantity} x ${line.description} - ${line.total}`),
      `Total: ${input.total}`,
      pay,
      url ? `Pagar agora: ${url}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

export function renderStaffAlert(input: {
  title: string;
  lines: string[];
  actionUrl?: string | null;
  actionLabel?: string;
}): RenderedEmail {
  const subject = singleLine(input.title);
  const url = safeUrl(input.actionUrl);
  const label = input.actionLabel ?? 'Abrir';
  return {
    subject,
    html: layout(subject, `${input.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}${url ? button(url, label) : ''}`),
    text: [...input.lines, url ? `${label}: ${url}` : ''].filter(Boolean).join('\n'),
  };
}

export type ShipmentEmailEvent = 'shipped' | 'delivered' | 'problem';

export interface ShipmentEmailInput {
  event: ShipmentEmailEvent;
  storeName: string;
  reference: string;
  buyerName: string | null;
  items: { description: string; quantity: number }[];
  carrier: string | null;
  trackingCode: string | null;
  trackingUrl: string | null;
  /** Already formatted for humans (dd/mm/aaaa) or null. */
  estimatedDelivery: string | null;
  /** Where the buyer can answer (the store's contact), shown as a hint. */
  contactEmail: string | null;
  /** Test order: `[TESTE] ` subject prefix and a notice at the top of the body. */
  test?: boolean;
}

/** Buyer e-mail for a shipment that was shipped, delivered or had a problem. Every dynamic value is escaped. */
export function renderShipmentUpdate(input: ShipmentEmailInput): RenderedEmail {
  const greeting = input.buyerName ? `Olá, ${input.buyerName}!` : 'Olá!';
  const copy: Record<ShipmentEmailEvent, { subject: string; title: string; intro: string }> = {
    shipped: {
      subject: `Seu pedido ${input.reference} foi enviado - ${input.storeName}`,
      title: `Seu pedido ${input.reference} está a caminho`,
      intro: `Uma entrega do seu pedido ${input.reference} na ${input.storeName} foi despachada.`,
    },
    delivered: {
      subject: `Pedido ${input.reference} entregue - ${input.storeName}`,
      title: `Seu pedido ${input.reference} foi entregue`,
      intro: `Uma entrega do seu pedido ${input.reference} na ${input.storeName} foi marcada como entregue.`,
    },
    problem: {
      subject: `Problema na entrega do pedido ${input.reference} - ${input.storeName}`,
      title: `Houve um problema na entrega do pedido ${input.reference}`,
      intro: `Não conseguimos concluir uma entrega do seu pedido ${input.reference} na ${input.storeName}. A loja já foi avisada e vai resolver com você.`,
    },
  };
  const { subject, title, intro } = copy[input.event];
  const url = safeUrl(input.trackingUrl);
  const outro = input.contactEmail ? `Dúvidas? Responda este e-mail ou escreva para ${input.contactEmail}.` : 'Dúvidas? Responda este e-mail.';

  const details: [string, string][] = [];
  if (input.carrier) details.push(['Transportadora', input.carrier]);
  if (input.trackingCode) details.push(['Código de rastreio', input.trackingCode]);
  if (input.estimatedDelivery && input.event !== 'delivered') details.push(['Previsão de entrega', input.estimatedDelivery]);

  const itemRows = input.items.map((item) => `<li>${item.quantity} × ${escapeHtml(item.description)}</li>`).join('');
  const detailRows = details.map(([label, value]) => `<tr><td style="padding:4px 12px 4px 0;color:#52606d">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`).join('');

  return {
    subject: subjectFor(subject, input.test),
    html: layout(
      title,
      `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>${itemRows ? `<ul style="padding-left:20px">${itemRows}</ul>` : ''}${
        detailRows ? `<table role="presentation" cellspacing="0" cellpadding="0">${detailRows}</table>` : ''
      }${url && input.event === 'shipped' ? button(url, 'Rastrear encomenda') : ''}<p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`,
      input.test,
    ),
    text: [
      input.test ? TEST_ORDER_NOTICE : '',
      greeting,
      intro,
      ...input.items.map((item) => `- ${item.quantity} x ${item.description}`),
      ...details.map(([label, value]) => `${label}: ${value}`),
      url && input.event === 'shipped' ? `Rastrear encomenda: ${url}` : '',
      outro,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

export interface RefundEmailInput {
  storeName: string;
  reference: string;
  buyerName: string | null;
  /** Already formatted (R$ 25,00). */
  amount: string;
  /** The order was refunded in full. */
  full: boolean;
  contactEmail: string | null;
  /** Test order: `[TESTE] ` subject prefix and a notice at the top of the body. */
  test?: boolean;
}

/** Buyer e-mail for a refund that went through. Every dynamic value is escaped. */
export function renderRefundSucceeded(input: RefundEmailInput): RenderedEmail {
  const greeting = input.buyerName ? `Olá, ${input.buyerName}!` : 'Olá!';
  const intro = input.full
    ? `O valor total do seu pedido ${input.reference} na ${input.storeName} (${input.amount}) foi estornado.`
    : `Um estorno parcial de ${input.amount} do seu pedido ${input.reference} na ${input.storeName} foi realizado.`;
  const timing = 'O prazo para o valor aparecer na sua fatura ou conta depende do meio de pagamento e do seu banco.';
  const outro = input.contactEmail ? `Dúvidas? Responda este e-mail ou escreva para ${input.contactEmail}.` : 'Dúvidas? Responda este e-mail.';
  return {
    subject: subjectFor(`Estorno do pedido ${input.reference} - ${input.storeName}`, input.test),
    html: layout(
      `Estorno do pedido ${input.reference}`,
      `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p><p>${escapeHtml(timing)}</p><p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`,
      input.test,
    ),
    text: [input.test ? TEST_ORDER_NOTICE : '', greeting, intro, timing, outro].filter(Boolean).join('\n'),
  };
}
