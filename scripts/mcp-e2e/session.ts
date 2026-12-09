// TEST-ONLY: a full tool session against a booted API (scripts/mcp-e2e/server.ts), through the official MCP SDK client over
// Streamable HTTP, with locally minted tokens. It cannot prove the real Clerk OAuth consent flow (that needs a Clerk instance
// and a browser); it proves everything behind it: discovery, challenge, tools, permissions, tenancy, audit.
//
//   DATABASE_URL=<runtime role> API_URL=http://localhost:3202 MCP_E2E_SECRET=... node --import tsx scripts/mcp-e2e/session.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { FakeMcpTokenVerifier } from '../../src/modules/mcp/testing/fake-token-verifier';
import { SetAiAccess } from '../../src/modules/tenancy/application/ai-access';
import { DrizzleTenantRepository } from '../../src/modules/tenancy/infrastructure/drizzle-repositories';
import * as schema from '../../src/shared/infrastructure/persistence/schema';
import { createSeedKit } from '../../src/shared/infrastructure/persistence/testing/seed';

type Answer = { error: { code: string } | null; data: Record<string, any> };

async function main(): Promise<void> {
  const { DATABASE_URL, API_URL, MCP_E2E_SECRET } = process.env;
  if (!DATABASE_URL || !API_URL || !MCP_E2E_SECRET) throw new Error('DATABASE_URL, API_URL and MCP_E2E_SECRET are required');
  const resource = `${API_URL}/mcp`;
  const verifier = new FakeMcpTokenVerifier(MCP_E2E_SECRET, resource);
  const kit = createSeedKit(DATABASE_URL);
  const steps: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => {
    const started = Date.now();
    await run();
    steps.push(`ok  ${name} (${Date.now() - started} ms)`);
  };

  try {
    await step('401 with the OAuth challenge when there is no token', async () => {
      const response = await fetch(resource, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
    });
    await step('protected-resource metadata', async () => {
      const metadata = (await (await fetch(`${API_URL}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, any>;
      assert.equal(metadata.resource, resource);
      assert.ok(Array.isArray(metadata.authorization_servers) && metadata.scopes_supported.includes('profile'));
    });

    const { user, tenant, store } = await kit.tenant('Loja E2E');
    const { order, customer } = await kit.paidOrder(tenant.id, store.id, { email: 'comprador@example.com' });
    const client = new Client({ name: 'mcp-e2e', version: '1.0.0' });
    const bearer = verifier.mint({ userId: user.clerkUserId, clientId: 'client_e2e', scopes: ['profile'] });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
      const result = await client.callTool({ name, arguments: args });
      const data = result.structuredContent as Record<string, any>;
      return { error: result.isError ? (data.error as { code: string }) : null, data };
    };

    await step('tools/list advertises the catalogue with annotations', async () => {
      const { tools } = await client.listTools();
      assert.ok(tools.length >= 27, `${tools.length} tools`);
      assert.ok(tools.every((tool) => tool.annotations && tool.inputSchema.additionalProperties === false));
    });
    await step('AI access is off by default', async () => {
      assert.equal((await call('whoami')).data.companies[0].aiAccessEnabled, false);
      assert.equal((await call('list_stores')).error?.code, 'ai_access_disabled');
    });
    await new SetAiAccess(kit.db, new DrizzleTenantRepository(kit.db)).execute(tenant.id, { enabled: true });

    await step('catalog: create, list, update, deactivate', async () => {
      const created = await call('create_product', { sku: `E2E-${randomUUID().slice(0, 6)}`, name: 'Produto E2E', retailPriceCents: 1990 });
      assert.equal(created.error, null);
      const productId = created.data.product.id as string;
      assert.equal((await call('list_products', { q: 'E2E' })).data.total, 1);
      assert.equal((await call('update_product', { productId, retailPriceCents: 2490 })).data.product.retailPriceCents, 2490);
      assert.equal((await call('set_product_active', { productId, active: false })).data.product.active, false);
    });
    await step('orders: shipment, tracking validation, status, timeline', async () => {
      const detail = await call('get_order', { orderId: order.id });
      const item = detail.data.order.items[0] as { id: string; quantity: number };
      const shipment = await call('create_shipment', { orderId: order.id, items: [{ orderItemId: item.id, quantity: item.quantity }], carrierCode: 'correios' });
      assert.equal(shipment.error, null);
      const shipmentId = shipment.data.shipment.id as string;
      assert.equal((await call('update_shipment', { orderId: order.id, shipmentId, trackingCode: 'INVALIDO' })).error?.code, 'validation_error');
      assert.equal((await call('update_shipment', { orderId: order.id, shipmentId, trackingCode: 'AB123456789BR', status: 'posted' })).data.shipment.status, 'posted');
      assert.equal((await call('add_shipment_event', { orderId: order.id, shipmentId, description: 'Saiu para entrega' })).error, null);
      assert.ok((await call('get_order', { orderId: order.id })).data.order.shipments[0].events.length >= 2);
    });
    await step('customer, store settings and theme validation', async () => {
      assert.equal((await call('update_customer', { customerId: customer.id, name: 'Maria E2E' })).data.customer.name, 'Maria E2E');
      assert.equal((await call('update_store_settings', { storeId: store.id, primaryColor: '#123456' })).data.store.primaryColor, '#123456');
      assert.equal((await call('update_theme', { storeId: store.id, theme: { version: 1, palette: { primary: 'azul' } } })).error?.code, 'invalid_input');
    });
    await step('no refund / billing / team / admin tools exist', async () => {
      for (const name of ['refund_order', 'create_refund', 'start_checkout', 'invite_member', 'suspend_tenant']) assert.equal((await call(name)).error?.code, 'unknown_tool');
    });
    await step('the audit trail records the AI client as the actor', async () => {
      const rows = await kit.db.run(tenant.id, () => kit.db.tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.actorType, 'mcp')));
      assert.ok(rows.length >= 6, `${rows.length} audit rows`);
      assert.ok(rows.every((row) => row.actorId === user.clerkUserId && /via client_e2e$/.test(row.actorLabel ?? '') && /\[MCP tool: [a-z_]+\]$/.test(row.summary)));
    });
    await client.close();
    for (const line of steps) console.log(line);
    console.log(`\nMCP e2e session passed: ${steps.length} steps against ${API_URL}`);
  } catch (error) {
    for (const line of steps) console.log(line);
    console.error('\nMCP e2e session FAILED:', error instanceof Error ? (error.stack ?? error.message) : error);
    process.exitCode = 1;
  } finally {
    await kit.close();
  }
}

void main();
