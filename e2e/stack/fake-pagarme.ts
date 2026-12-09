// Fake Pagar.me v5 API (payment links + order lookup) and a fake hosted payment page.
//   node --import tsx stack/fake-pagarme.ts <port>
// The API's Pagar.me adapter has no base-URL setting, so `stack/preload/redirect-fetch.mjs` points it here.
// GET /__requests lists the calls received (with the order code and items), POST /__reset clears them.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const port = Number(process.argv[2] ?? 3305);

interface LinkRequest {
  id: string;
  url: string;
  authorization: string | null;
  body: { order_code?: string; cart_settings?: { items?: { name: string; amount: number; default_quantity: number }[] } };
}

const requests: LinkRequest[] = [];

/**
 * Provider orders registered by the specs (`POST /__orders`): what `GET /core/v5/orders/:id` reads back and what
 * `DELETE /core/v5/charges/:id` cancels. `refundMode` decides how that cancellation behaves:
 *   sync (default)  the money goes back at once (cards)
 *   pending         accepted, `pending_refund`; stays pending until `POST /__orders/:id/settle` (Pix, boleto)
 *   reject          422 from the gateway
 *   error           500 from the gateway
 */
type RefundMode = 'sync' | 'pending' | 'reject' | 'error';

interface ProviderOrder {
  id: string;
  code: string;
  amountCents: number;
  method: string;
  refundMode: RefundMode;
  canceledCents: number;
  pendingCents: number;
}

const providerOrders = new Map<string, ProviderOrder>();
const refundCalls: { chargeId: string; amountCents: number; reason: string | null; answered: string }[] = [];
let providerSequence = 0;

const chargeOf = (order: ProviderOrder) => ({
  id: `ch_${order.id}`,
  status: order.canceledCents >= order.amountCents ? 'canceled' : 'paid',
  payment_method: order.method,
  amount: order.amountCents,
  paid_amount: order.amountCents,
  canceled_amount: order.canceledCents,
});

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const method = request.method ?? 'GET';

  if (method === 'GET' && url.pathname === '/__requests') return json(response, 200, requests);
  if (method === 'GET' && url.pathname === '/__refund-calls') return json(response, 200, refundCalls);
  if (method === 'POST' && url.pathname === '/__reset') {
    requests.length = 0;
    refundCalls.length = 0;
    providerOrders.clear();
    return json(response, 200, { ok: true });
  }
  if (method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true });

  // Test control: register a paid provider order (the API reads it back after a webhook) and settle pending refunds
  if (method === 'POST' && url.pathname === '/__orders') {
    const body = JSON.parse((await readBody(request)) || '{}') as Partial<ProviderOrder> & { amountCents: number; code: string };
    providerSequence += 1;
    const order: ProviderOrder = {
      id: `or_e2e${String(providerSequence).padStart(5, '0')}${Math.random().toString(36).slice(2, 6)}`,
      code: body.code,
      amountCents: body.amountCents,
      method: body.method ?? 'credit_card',
      refundMode: body.refundMode ?? 'sync',
      canceledCents: 0,
      pendingCents: 0,
    };
    providerOrders.set(order.id, order);
    return json(response, 201, { id: order.id, chargeId: `ch_${order.id}` });
  }
  const control = /^\/__orders\/([^/]+)(?:\/(settle))?$/.exec(url.pathname);
  if (control) {
    const order = providerOrders.get(decodeURIComponent(control[1]!));
    if (!order) return json(response, 404, { message: 'unknown provider order' });
    if (method === 'POST' && control[2] === 'settle') {
      // `cents` omitted: the pending refunds finally went through; given: that much was returned (also directly at the gateway)
      const body = JSON.parse((await readBody(request)) || '{}') as { cents?: number };
      const cents = body.cents ?? order.pendingCents;
      order.canceledCents += cents;
      order.pendingCents = Math.max(0, order.pendingCents - cents);
    }
    return json(response, 200, order);
  }

  // What the buyer sees after being redirected to the gateway
  const page = /^\/pay\/(pl_[A-Za-z0-9_]+)$/.exec(url.pathname);
  if (method === 'GET' && page) {
    const link = requests.find((entry) => entry.id === page[1]);
    const items = link?.body.cart_settings?.items ?? [];
    const total = items.reduce((sum, item) => sum + item.amount * item.default_quantity, 0);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Pagar.me (fake)</title></head><body><main><h1>Pagamento Pagar.me (fake)</h1><p data-order-code>${escapeHtml(link?.body.order_code ?? '')}</p><p data-total>${total}</p><ul>${items
        .map((item) => `<li>${item.default_quantity} x ${escapeHtml(item.name)}</li>`)
        .join('')}</ul></main></body></html>`,
    );
    return;
  }

  if (url.pathname.startsWith('/core/v5/')) {
    const authorization = request.headers.authorization ?? null;
    if (!authorization?.startsWith('Basic ')) return json(response, 401, { message: 'Authentication required' });

    if (method === 'POST' && url.pathname === '/core/v5/paymentlinks') {
      const body = JSON.parse((await readBody(request)) || '{}') as LinkRequest['body'];
      const id = `pl_e2e${String(requests.length + 1).padStart(4, '0')}`;
      requests.push({ id, url: url.pathname, authorization, body });
      return json(response, 200, { id, url: `http://localhost:${port}/pay/${id}` });
    }
    const order = /^\/core\/v5\/orders\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && order) {
      const known = providerOrders.get(decodeURIComponent(order[1]!));
      if (known) return json(response, 200, { id: known.id, code: known.code, status: 'paid', amount: known.amountCents, charges: [chargeOf(known)] });
      return json(response, 200, { id: order[1], code: null, status: 'pending', amount: 0, charges: [] });
    }

    const charge = /^\/core\/v5\/charges\/ch_([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && charge) {
      const target = providerOrders.get(decodeURIComponent(charge[1]!));
      if (!target) return json(response, 404, { message: 'Charge not found' });
      const body = JSON.parse((await readBody(request)) || '{}') as { amount?: number; reason?: string };
      const amount = body.amount ?? 0;
      const call = { chargeId: `ch_${target.id}`, amountCents: amount, reason: body.reason ?? null, answered: '' };
      refundCalls.push(call);
      const left = target.amountCents - target.canceledCents - target.pendingCents;
      if (target.refundMode === 'error') {
        call.answered = '500';
        return json(response, 500, { message: 'gateway down' });
      }
      if (target.refundMode === 'reject' || amount > left) {
        call.answered = '422';
        return json(response, 422, { message: 'The charge cannot be canceled' });
      }
      if (target.refundMode === 'pending') {
        target.pendingCents += amount;
        call.answered = 'pending_refund';
        return json(response, 200, { ...chargeOf(target), last_transaction: { status: 'pending_refund' } });
      }
      target.canceledCents += amount;
      call.answered = 'refunded';
      return json(response, 200, { ...chargeOf(target), last_transaction: { status: 'refunded' } });
    }
  }
  json(response, 404, { message: 'not found' });
}).listen(port, () => console.log(`fake Pagar.me on ${port}`));
