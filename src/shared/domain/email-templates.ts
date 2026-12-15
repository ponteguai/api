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

const STORE_LINK_LABEL = 'Ir para a loja';

/** The "go to the store" call to action of buyer e-mails: only for stores with their own frontend (the first allowed origin). */
function storeLink(storeUrl: string | null | undefined): { html: string; text: string } {
  const url = safeUrl(storeUrl);
  return url ? { html: button(url, STORE_LINK_LABEL), text: `${STORE_LINK_LABEL}: ${url}` } : { html: '', text: '' };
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
  /** The store's own frontend, when it has one: adds a "go to the store" button. */
  storeUrl?: string | null;
  /** The order is a test order: the subject gets `[TESTE] ` and the body starts by saying so. */
  test?: boolean;
}): RenderedEmail {
  const subject = subjectFor(`Pedido ${input.reference} recebido - ${input.storeName}`, input.test);
  const url = safeUrl(input.paymentUrl);
  const store = storeLink(input.storeUrl);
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
<p>${escapeHtml(pay)}</p>${url ? button(url, 'Pagar agora') : ''}${store.html}`,
      input.test,
    ),
    text: [
      input.test ? TEST_ORDER_NOTICE : '',
      `Recebemos seu pedido ${input.reference} na ${input.storeName}.`,
      ...input.lines.map((line) => `${line.quantity} x ${line.description} - ${line.total}`),
      `Total: ${input.total}`,
      pay,
      url ? `Pagar agora: ${url}` : '',
      store.text,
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

/** Last line of every announcement: why a store owner gets a service notice (no unsubscribe: it is not marketing). */
export const ANNOUNCEMENT_FOOTER = 'Você recebe este aviso por ser responsável por uma loja na Ponteguai.';

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/g;

/** Escapes a line, then turns `**bold**` into <strong> and bare http(s) URLs into links. */
function inlineMarkdown(line: string): string {
  const emphasis = (part: string) => escapeHtml(part).replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  let html = '';
  let last = 0;
  for (const match of line.matchAll(URL_IN_TEXT)) {
    // Sentence punctuation right after a URL is not part of it
    const raw = match[0].replace(/[.,;:!?)]+$/, '');
    const start = match.index;
    html += emphasis(line.slice(last, start));
    const url = safeUrl(raw);
    html += url ? `<a href="${escapeHtml(url)}" style="color:#0b5fff">${escapeHtml(raw)}</a>` : escapeHtml(raw);
    last = start + raw.length;
  }
  return html + emphasis(line.slice(last));
}

/**
 * "Markdown-lite" to e-mail HTML: blank lines separate paragraphs, a block whose lines all start with `- ` or `* ` is a
 * bullet list, a one-line block starting with `#` is a heading, `**text**` is bold and bare http(s) URLs become links.
 * Everything else is plain text: the input is escaped first, so no HTML written by the author ever reaches the e-mail.
 */
export function markdownLiteToHtml(body: string): string {
  const blocks = body.replace(/\r\n?/g, '\n').split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  return blocks
    .map((block) => {
      const lines = block.split('\n').map((line) => line.trim());
      if (lines.every((line) => /^[-*]\s+/.test(line))) {
        return `<ul style="padding-left:20px;margin:0 0 16px">${lines.map((line) => `<li>${inlineMarkdown(line.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
      }
      if (lines.length === 1 && /^#{1,3}\s+/.test(lines[0]!)) return `<h2 style="margin:0 0 12px;font-size:17px">${inlineMarkdown(lines[0]!.replace(/^#{1,3}\s+/, ''))}</h2>`;
      return `<p style="margin:0 0 16px">${lines.map(inlineMarkdown).join('<br>')}</p>`;
    })
    .join('');
}

/** A platform announcement (maintenance, new prices) to a store's owners. `test` prefixes the subject with `[TESTE] `. */
export function renderAnnouncement(input: { subject: string; body: string; test?: boolean }): RenderedEmail {
  const subject = subjectFor(input.subject, input.test);
  const text = input.body.replace(/\r\n?/g, '\n').trim();
  return {
    subject,
    html: layout(singleLine(input.subject), `${markdownLiteToHtml(text)}<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #e4e7eb;color:#52606d;font-size:13px">${escapeHtml(ANNOUNCEMENT_FOOTER)}</p>`),
    text: `${text}\n\n--\n${ANNOUNCEMENT_FOOTER}`,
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
  /** The store's own frontend, when it has one: adds a "go to the store" button. */
  storeUrl?: string | null;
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
  const store = storeLink(input.storeUrl);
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
      }${url && input.event === 'shipped' ? button(url, 'Rastrear encomenda') : ''}${store.html}<p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`,
      input.test,
    ),
    text: [
      input.test ? TEST_ORDER_NOTICE : '',
      greeting,
      intro,
      ...input.items.map((item) => `- ${item.quantity} x ${item.description}`),
      ...details.map(([label, value]) => `${label}: ${value}`),
      url && input.event === 'shipped' ? `Rastrear encomenda: ${url}` : '',
      store.text,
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
  /** The store's own frontend, when it has one: adds a "go to the store" button. */
  storeUrl?: string | null;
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
  const store = storeLink(input.storeUrl);
  const outro = input.contactEmail ? `Dúvidas? Responda este e-mail ou escreva para ${input.contactEmail}.` : 'Dúvidas? Responda este e-mail.';
  return {
    subject: subjectFor(`Estorno do pedido ${input.reference} - ${input.storeName}`, input.test),
    html: layout(
      `Estorno do pedido ${input.reference}`,
      `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>      <p>${escapeHtml(timing)}</p>${store.html}<p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`,
      input.test,
    ),
          text: [input.test ? TEST_ORDER_NOTICE : '', greeting, intro, timing, store.text, outro].filter(Boolean).join('\n'),
  };
}

export interface ReviewRequestEmailInput {
  storeName: string;
  reference: string;
  buyerName: string | null;
  /** The page where the buyer rates the order. */
  reviewUrl: string;
  /** The second message: a short nudge for a buyer who has not answered the first. */
  reminder: boolean;
  contactEmail: string | null;
  /** Test order: `[TESTE] ` subject prefix and a notice at the top of the body. */
  test?: boolean;
}

/** Buyer e-mail asking how the delivery went, with one button to the rating page. Every dynamic value is escaped. */
export function renderReviewRequest(input: ReviewRequestEmailInput): RenderedEmail {
  const greeting = input.buyerName ? `Olá, ${input.buyerName}!` : 'Olá!';
  const intro = input.reminder
    ? `Ainda dá tempo de contar como foi o seu pedido ${input.reference} na ${input.storeName}. Leva menos de um minuto.`
    : `Seu pedido ${input.reference} na ${input.storeName} foi entregue. Como foi a sua experiência? Leva menos de um minuto.`;
  const url = safeUrl(input.reviewUrl);
  const label = 'Avaliar o pedido';
  const outro = input.contactEmail ? `Se algo não saiu como esperado, responda este e-mail ou escreva para ${input.contactEmail}.` : 'Se algo não saiu como esperado, responda este e-mail.';
  const title = `Como foi o seu pedido ${input.reference}?`;
  return {
    subject: subjectFor(input.reminder ? `Lembrete: avalie o pedido ${input.reference} - ${input.storeName}` : `Como foi o seu pedido ${input.reference}? - ${input.storeName}`, input.test),
    html: layout(title, `<p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>${url ? button(url, label) : ''}<p style="color:#52606d;font-size:14px">${escapeHtml(outro)}</p>`, input.test),
    text: [input.test ? TEST_ORDER_NOTICE : '', greeting, intro, url ? `${label}: ${url}` : '', outro].filter(Boolean).join('\n'),
  };
}
