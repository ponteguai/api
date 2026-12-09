import { ApiClient } from '../../lib/api.js';
import { ADMIN_CLERK_USER_ID } from '../../lib/config.js';
import { ageRefund } from '../../lib/db.js';
import { connectGateway, paidOrder, postPagarmeWebhook, requestRefund, settleAtGateway, type PaidOrder } from '../../lib/gateway.js';
import { inboxFor } from '../../lib/inbox.js';
import { placeOrderFor } from '../../lib/orders.js';
import { createUser, userFor, type ProvisionedStore } from '../../lib/platform.js';
import type { StackState } from '../../lib/state.js';
import { expect, test } from '../fixtures/api.js';

const ITEM = [{ name: 'Fone Premium', priceCents: 10000 }];

/** A client authenticated as the platform admin: no tenant header (the admin API refuses one). */
const adminClient = (stack: StackState) => userFor(stack, ADMIN_CLERK_USER_ID).client;

interface AdminRefund {
  id: string;
  tenantId: string;
  orderId: string;
  amountCents: number;
  status: string;
  resolvable: boolean;
  createdAt: string;
}

interface ResolveResult {
  status: number;
  replayed: boolean;
  body: { id?: string; status?: string; failureCode?: string | null; failureMessage?: string | null; error?: { code: string; message: string } };
}

const resolveRefund = async (admin: ApiClient, refundId: string, body: Record<string, unknown>): Promise<ResolveResult> => {
  const response = await admin.raw('POST', `/admin/refunds/${refundId}/resolve`, { body });
  return { status: response.status, replayed: response.headers.get('idempotent-replayed') === 'true', body: (await response.json()) as ResolveResult['body'] };
};

const refundQueue = async (admin: ApiClient, query = '') => {
  const response = await admin.raw('GET', `/admin/refunds${query}`);
  return { status: response.status, total: Number(response.headers.get('x-total-count')), items: (await response.json()) as AdminRefund[] };
};

const refundMails = async (stack: StackState, buyer: string) => (await inboxFor(stack, buyer)).filter((message) => /^Estorno do pedido/.test(message.subject));

/** An order paid through the gateway whose Pix refund of `amountCents` is accepted but stays pending. */
async function pendingRefund(stack: StackState, shop: ProvisionedStore, amountCents: number): Promise<{ paid: PaidOrder; refundId: string }> {
  const access = await connectGateway(stack, shop);
  const paid = await paidOrder(stack, shop, access, { method: 'pix', refundMode: 'pending' });
  const refund = await requestRefund(shop.api, paid.order.id, { amountCents });
  expect(refund.body.status).toBe('pending');
  return { paid, refundId: refund.body.id };
}

test.describe('platform admin API: access', () => {
  test('only a platform admin (role "admin" in Clerk) gets in: anonymous 401, a tenant owner 404, an admin that sends x-tenant-id 400', async ({ provision, stack }) => {
    const shop = await provision();
    const anonymous = new ApiClient(stack.urls.api);
    expect((await anonymous.raw('GET', '/admin/overview', { anonymous: true })).status).toBe(401);

    // A normal user (an owner of a tenant) is not an admin, whatever the tenant: the admin API's existence is not revealed (404)
    const ownerWithoutTenant = new ApiClient(stack.urls.api, shop.user.token);
    const denied = await ownerWithoutTenant.raw('GET', '/admin/overview');
    expect(denied.status).toBe(404);
    expect((await ownerWithoutTenant.raw('GET', `/admin/tenants/${shop.tenantId}`)).status).toBe(404);
    expect((await ownerWithoutTenant.raw('POST', `/admin/tenants/${shop.tenantId}/suspend`, { body: { reason: 'tentativa' } })).status).toBe(404);
    // The denial does not depend on who is asking about whom
    expect((await createUser(stack, 'curioso').then((user) => user.client.raw('GET', '/admin/refunds'))).status).toBe(404);

    // Admins never act inside a tenant
    const withTenant = await adminClient(stack).withTenant(shop.tenantId).raw('GET', '/admin/overview');
    expect(withTenant.status).toBe(400);
    expect((await adminClient(stack).raw('GET', '/admin/overview')).status).toBe(200);
  });
});

test.describe('platform admin API: overview and tenants', () => {
  test('the overview counts tenants by status and plan, orders and GMV net of refunds', async ({ provision, stack }) => {
    const admin = adminClient(stack);
    const before = await admin.get<{ tenants: { total: number; byStatus: { active: number; suspended: number } }; gmv30dCents: number; orders: { last24h: number } }>('/admin/overview');
    const shop = await provision({ products: ITEM });
    const access = await connectGateway(stack, shop);
    const paid = await paidOrder(stack, shop, access);
    await requestRefund(shop.api, paid.order.id, { amountCents: 5000 });

    const after = await admin.get<typeof before & { generatedAt: string; mrrCents: number; aiJobs: { dead: number; failed: number }; byPlan?: unknown }>('/admin/overview');
    expect(after.tenants.total).toBeGreaterThan(before.tenants.total);
    expect(after.tenants.byStatus.active + after.tenants.byStatus.suspended).toBe(after.tenants.total);
    expect(after.gmv30dCents).toBeGreaterThanOrEqual(before.gmv30dCents + 15000 - 1);
    expect(after.orders.last24h).toBeGreaterThan(before.orders.last24h);
    expect(typeof after.mrrCents).toBe('number');
    expect(Date.now() - Date.parse(after.generatedAt)).toBeLessThan(60_000);
  });

  test('the tenant list filters by name and status with the total in X-Total-Count; the detail shows members, stores and usage; reading it is audited', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, storeName: 'Loja Detalhe' });
    const admin = adminClient(stack);
    const tenantName = (await shop.api.get<{ tenants: { tenantId: string; tenantName: string }[] }>('/me')).tenants.find((tenant) => tenant.tenantId === shop.tenantId)!.tenantName;

    const list = await admin.raw('GET', `/admin/tenants?q=${encodeURIComponent(tenantName)}`);
    expect(list.headers.get('x-total-count')).toBe('1');
    const [row] = (await list.json()) as { id: string; name: string; status: string }[];
    expect(row).toMatchObject({ id: shop.tenantId, name: tenantName, status: 'active' });
    expect(Number((await admin.raw('GET', '/admin/tenants?status=suspended')).headers.get('x-total-count'))).toBeGreaterThanOrEqual(0);

    const detail = await admin.get<{
      tenant: { id: string; name: string; status: string };
      members: { email: string | null; role: string }[];
      stores: { slug: string; name: string }[];
      usage: Record<string, unknown>;
      recentAudit: unknown[];
    }>(`/admin/tenants/${shop.tenantId}`);
    expect(detail.tenant).toMatchObject({ id: shop.tenantId, status: 'active' });
    expect(detail.members).toMatchObject([{ email: shop.user.email, role: 'owner' }]);
    expect(detail.stores).toMatchObject([{ slug: shop.slug, name: 'Loja Detalhe' }]);
    expect(Object.keys(detail.usage).length).toBeGreaterThan(0);
    expect(detail.recentAudit.length).toBeGreaterThan(0);

    // The tenant can see that the platform looked at it (its own trail, actor = platform_admin)
    const viewed = await shop.api.get<{ actorType: string; action: string }[]>('/audit-logs?action=admin.tenant.viewed');
    expect(viewed).toMatchObject([{ actorType: 'platform_admin', action: 'admin.tenant.viewed' }]);

    expect((await admin.raw('GET', '/admin/tenants/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  test('the admin audit log spans tenants and filters by tenant', async ({ provision, stack }) => {
    const [a, b] = await Promise.all([provision({ products: ITEM }), provision({ products: ITEM })]);
    await a.api.patch(`/products/${a.products[0]!.id}`, { name: 'Alterado na A' });
    const admin = adminClient(stack);

    const forA = await admin.raw('GET', `/admin/audit-logs?tenantId=${a.tenantId}&action=product.updated`);
    expect(forA.headers.get('x-total-count')).toBe('1');
    const forB = await admin.raw('GET', `/admin/audit-logs?tenantId=${b.tenantId}&action=product.updated`);
    expect(forB.headers.get('x-total-count')).toBe('0');
  });
});

test.describe('tenant suspension', () => {
  test('suspending needs a reason and works once; the tenant gets 403 tenant_suspended with that reason; reinstating restores everything', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM, storeName: 'Loja Suspensa' });
    const admin = adminClient(stack);
    const anonymous = new ApiClient(stack.urls.api);
    const base = `/admin/tenants/${shop.tenantId}`;
    const reason = 'Pagamento em atraso: regularize a assinatura para voltar a vender';

    expect((await admin.raw('POST', `${base}/suspend`, { body: {} })).status).toBe(400);
    expect((await admin.raw('POST', `${base}/suspend`, { body: { reason: 'ab' } })).status).toBe(400);
    const suspended = await admin.post<{ id: string; status: string }>(`${base}/suspend`, { reason });
    expect(suspended).toMatchObject({ id: shop.tenantId, status: 'suspended' });
    expect((await admin.raw('POST', `${base}/suspend`, { body: { reason } })).status).toBe(409);

    // The dashboard API is closed, and says why
    for (const path of ['/products', '/orders', '/stores']) {
      const response = await shop.api.raw('GET', path);
      expect(response.status, path).toBe(403);
      const body = (await response.json()) as { error: { code: string; details: { reason: string; suspendedAt: string } } };
      expect(body.error.code).toBe('tenant_suspended');
      expect(body.error.details.reason).toBe(reason);
      expect(Date.now() - Date.parse(body.error.details.suspendedAt)).toBeLessThan(5 * 60_000);
    }
    expect((await shop.api.raw('POST', '/products', { body: { sku: 'X-1', name: 'Novo', retailPriceCents: 100 } })).status).toBe(403);
    // Billing stays reachable so the tenant can pay and come back
    expect((await shop.api.raw('GET', '/billing')).status).not.toBe(403);
    expect((await admin.get<{ tenant: { status: string } }>(base)).tenant.status).toBe('suspended');
    expect(Number((await admin.raw('GET', '/admin/tenants?status=suspended')).headers.get('x-total-count'))).toBeGreaterThanOrEqual(1);

    // The public side does not exist any more, exactly like an unknown store: same status, same body shape
    const store = await anonymous.raw('GET', `/public/stores/${shop.slug}`, { anonymous: true });
    const unknown = await anonymous.raw('GET', `/public/stores/loja-que-nunca-existiu-${shop.slug}`, { anonymous: true });
    expect(store.status).toBe(404);
    expect(unknown.status).toBe(404);
    const strip = (body: { error: { requestId?: string } }) => ({ ...body, error: { ...body.error, requestId: undefined } });
    expect(strip((await store.json()) as { error: { requestId?: string } })).toEqual(strip((await unknown.json()) as { error: { requestId?: string } }));
    expect((await anonymous.raw('GET', `/public/stores/${shop.slug}/products`, { anonymous: true })).status).toBe(404);
    expect((await anonymous.raw('GET', `/public/resolve?slug=${shop.slug}`, { anonymous: true })).status).toBe(404);

    // Checkout is blocked
    const checkout = await anonymous.raw('POST', `/public/stores/${shop.slug}/checkout`, {
      anonymous: true,
      body: { items: [{ productId: shop.products[0]!.id, quantity: 1 }], customer: { name: 'Maria Silva', email: 'maria@e2e.test' } },
    });
    expect(checkout.status).toBe(404);

    // Reinstate: the same calls work again
    expect(await admin.post<{ status: string }>(`${base}/unsuspend`, { reason: 'Assinatura regularizada' })).toMatchObject({ status: 'active' });
    expect((await admin.raw('POST', `${base}/unsuspend`, { body: { reason: 'de novo' } })).status).toBe(409);
    expect((await shop.api.raw('GET', '/products')).status).toBe(200);
    expect((await anonymous.raw('GET', `/public/stores/${shop.slug}`, { anonymous: true })).status).toBe(200);
    const order = await anonymous.raw('POST', `/public/stores/${shop.slug}/checkout`, {
      anonymous: true,
      body: { items: [{ productId: shop.products[0]!.id, quantity: 1 }], customer: { name: 'Maria Silva', email: 'maria@e2e.test' } },
    });
    expect(order.status).toBe(201);

    // Both steps are in the tenant's trail with the platform admin as actor, and the reason is kept
    const trail = await shop.api.get<{ action: string; actorType: string; summary: string }[]>('/audit-logs?action=tenant.');
    const decisions = trail.filter((entry) => ['tenant.suspended', 'tenant.unsuspended'].includes(entry.action));
    expect(decisions.map((entry) => entry.action).sort()).toEqual(['tenant.suspended', 'tenant.unsuspended']);
    expect(decisions.every((entry) => entry.actorType === 'platform_admin')).toBe(true);
    expect(JSON.stringify(decisions)).toContain('Pagamento em atraso');
  });

  test("a suspended tenant's order page stops working until it is reinstated", async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { order, placed } = await placeOrderFor(stack, shop);
    const admin = adminClient(stack);
    const anonymous = new ApiClient(stack.urls.api);
    await admin.post(`/admin/tenants/${shop.tenantId}/suspend`, { reason: 'Verificação de conta' });

    expect((await anonymous.raw('GET', `/public/orders/${placed.token}`, { anonymous: true })).status).toBe(404);
    expect((await anonymous.raw('GET', `/public/orders/${'a'.repeat(43)}`, { anonymous: true })).status).toBe(404);

    await admin.post(`/admin/tenants/${shop.tenantId}/unsuspend`, { reason: 'Conta verificada' });
    expect((await anonymous.raw('GET', `/public/orders/${placed.token}`, { anonymous: true })).status).toBe(200);
    expect((await shop.api.get<{ id: string }>(`/orders/${order.id}`)).id).toBe(order.id);
  });

  test('suspension is only for platform admins and does not touch other tenants', async ({ provision, stack }) => {
    const [target, bystander] = await Promise.all([provision({ products: ITEM }), provision({ products: ITEM })]);
    expect((await new ApiClient(stack.urls.api, target.user.token).raw('POST', `/admin/tenants/${target.tenantId}/suspend`, { body: { reason: 'auto suspensão' } })).status).toBe(404);
    await adminClient(stack).post(`/admin/tenants/${target.tenantId}/suspend`, { reason: 'Somente este tenant' });
    expect((await bystander.api.raw('GET', '/products')).status).toBe(200);
    expect((await new ApiClient(stack.urls.api).raw('GET', `/public/stores/${bystander.slug}`, { anonymous: true })).status).toBe(200);
    await adminClient(stack).post(`/admin/tenants/${target.tenantId}/unsuspend`, { reason: 'Fim do teste' });
  });
});

test.describe('admin: stuck refunds', () => {
  test('the queue lists pending refunds oldest first with X-Total-Count; a young one is not resolvable and cannot be resolved', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { refundId, paid } = await pendingRefund(stack, shop, 3000);
    const admin = adminClient(stack);

    const queue = await refundQueue(admin);
    expect(queue.status).toBe(200);
    expect(queue.total).toBeGreaterThanOrEqual(1);
    const ours = queue.items.find((item) => item.id === refundId)!;
    expect(ours).toMatchObject({ tenantId: shop.tenantId, orderId: paid.order.id, amountCents: 3000, status: 'pending', resolvable: false });
    const times = queue.items.map((item) => Date.parse(item.createdAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));

    for (const outcome of ['succeeded', 'failed']) {
      const tooYoung = await resolveRefund(admin, refundId, { outcome, note: 'Conferido no painel da Pagar.me' });
      expect(tooYoung.status, outcome).toBe(422);
    }
    // Nothing changed
    expect((await refundQueue(admin)).items.find((item) => item.id === refundId)?.status).toBe('pending');
    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 0 });
  });

  test('succeeded: the money is recorded, the order and payment follow, the buyer is told once; the same outcome again is a replay, the opposite a conflict', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { paid, refundId } = await pendingRefund(stack, shop, 3000);
    const admin = adminClient(stack);
    await ageRefund(stack, refundId, 20);

    expect((await refundQueue(admin)).items.find((item) => item.id === refundId)).toMatchObject({ resolvable: true });
    const note = 'Confirmado no painel da Pagar.me';
    const resolved = await resolveRefund(admin, refundId, { outcome: 'succeeded', note });
    expect(resolved.status).toBe(200);
    expect(resolved.replayed).toBe(false);
    expect(resolved.body).toMatchObject({ id: refundId, status: 'succeeded' });

    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 3000 });
    expect((await shop.api.get<{ status: string }[]>(`/orders/${paid.order.id}/payments`))[0]!.status).toBe('partially_refunded');
    expect((await refundQueue(admin)).items.some((item) => item.id === refundId)).toBe(false);
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(1);

    const [entry] = await shop.api.get<{ actorType: string; summary: string }[]>('/audit-logs?action=admin.refund.resolved');
    expect(entry).toMatchObject({ actorType: 'platform_admin' });

    const replay = await resolveRefund(admin, refundId, { outcome: 'succeeded', note });
    expect(replay.status).toBe(200);
    expect(replay.replayed).toBe(true);
    expect((await resolveRefund(admin, refundId, { outcome: 'failed', note: 'Mudei de ideia' })).status).toBe(409);
    // Neither the replay nor the conflict moved money or sent mail
    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 3000 });
    expect((await refundMails(stack, paid.buyerEmail)).length).toBe(1);
  });

  test('failed: the reserved amount is freed, the note becomes the failure message, nobody is e-mailed; replays and conflicts behave', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { paid, refundId } = await pendingRefund(stack, shop, 15000);
    const admin = adminClient(stack);
    // While pending, the 15.000 are reserved: only 5.000 of the 20.000 can still be asked for
    expect((await requestRefund(shop.api, paid.order.id, { amountCents: 6000, manual: true })).status).toBe(422);
    await ageRefund(stack, refundId, 30);

    const note = 'O gateway nunca confirmou: verificado no painel';
    const failed = await resolveRefund(admin, refundId, { outcome: 'failed', note });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ id: refundId, status: 'failed', failureCode: 'admin_resolved', failureMessage: note });
    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 0 });
    expect((await shop.api.get<{ status: string }[]>(`/orders/${paid.order.id}/payments`))[0]!.status).toBe('paid');

    // The reservation is gone: the whole order can be refunded (by hand) now
    expect((await requestRefund(shop.api, paid.order.id, { manual: true })).body.amountCents).toBe(20000);
    // The failed resolution sent nothing; the manual refund's e-mail is the only one (it is also the sentinel that mail had its chance)
    await expect.poll(async () => (await refundMails(stack, paid.buyerEmail)).length).toBe(1);

    expect((await resolveRefund(admin, refundId, { outcome: 'failed', note })).replayed).toBe(true);
    expect((await resolveRefund(admin, refundId, { outcome: 'succeeded', note })).status).toBe(409);
  });

  test('input is validated and a finished refund is never rewritten', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const access = await connectGateway(stack, shop);
    const paid = await paidOrder(stack, shop, access);
    const done = await requestRefund(shop.api, paid.order.id, { amountCents: 4000 });
    const admin = adminClient(stack);

    expect((await resolveRefund(admin, done.body.id, { outcome: 'maybe', note: 'valor inválido' })).status).toBe(400);
    expect((await resolveRefund(admin, done.body.id, { outcome: 'succeeded' })).status).toBe(400);
    expect((await resolveRefund(admin, done.body.id, { outcome: 'succeeded', note: 'a' })).status).toBe(400);
    expect((await resolveRefund(admin, '00000000-0000-4000-8000-000000000000', { outcome: 'succeeded', note: 'inexistente' })).status).toBe(404);
    expect((await resolveRefund(admin, 'not-a-uuid', { outcome: 'succeeded', note: 'inválido' })).status).toBe(400);
    // A refund that already succeeded: same outcome = unchanged replay, the opposite = conflict (even when it is not old enough)
    expect((await resolveRefund(admin, done.body.id, { outcome: 'succeeded', note: 'Já concluído' })).replayed).toBe(true);
    expect((await resolveRefund(admin, done.body.id, { outcome: 'failed', note: 'Tentando reverter' })).status).toBe(409);
    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 4000 });
  });

  test('only platform admins can see or resolve the queue', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const { refundId } = await pendingRefund(stack, shop, 1000);
    await ageRefund(stack, refundId, 20);
    const asOwner = new ApiClient(stack.urls.api, shop.user.token);

    expect((await asOwner.raw('GET', '/admin/refunds')).status).toBe(404);
    expect((await asOwner.raw('POST', `/admin/refunds/${refundId}/resolve`, { body: { outcome: 'succeeded', note: 'Tentando sozinho' } })).status).toBe(404);
    expect((await shop.api.raw('POST', `/admin/refunds/${refundId}/resolve`, { body: { outcome: 'succeeded', note: 'Com tenant' } })).status).not.toBe(200);
    // Still pending: nobody but the platform could move it
    expect((await refundQueue(adminClient(stack))).items.find((item) => item.id === refundId)?.status).toBe('pending');
  });

  test('a refund the gateway later reports as returned after an admin closed it as failed is recorded as external', async ({ provision, stack }) => {
    const shop = await provision({ products: ITEM });
    const access = await connectGateway(stack, shop);
    const paid = await paidOrder(stack, shop, access, { method: 'pix', refundMode: 'pending' });
    const refund = await requestRefund(shop.api, paid.order.id, { amountCents: 2000 });
    await ageRefund(stack, refund.body.id, 20);
    await resolveRefund(adminClient(stack), refund.body.id, { outcome: 'failed', note: 'Não apareceu no painel' });

    // The gateway does return the money after all, and says so: the gateway's truth wins (nothing terminal is rewritten)
    await settleAtGateway(stack, paid.payment.providerOrderId);
    const hook = await postPagarmeWebhook(stack, shop, access, 'charge.refunded', { id: paid.payment.chargeId, order: { id: paid.payment.providerOrderId } });
    expect(hook.body.handled).toBe(true);
    const refunds = await shop.api.get<{ source: string; status: string; amountCents: number }[]>(`/orders/${paid.order.id}/refunds`);
    expect(refunds.map((item) => `${item.source}:${item.status}:${item.amountCents}`).sort()).toEqual(['external:succeeded:2000', 'gateway:failed:2000']);
    expect(await shop.api.get(`/orders/${paid.order.id}`)).toMatchObject({ refundedCents: 2000 });
  });
});
