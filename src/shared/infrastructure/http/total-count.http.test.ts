import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import 'reflect-metadata';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ConversationsController, OrderRequestsController } from '../../../modules/assistant/infrastructure/assistant.controllers';
import { ListConversations, ListOrderRequests, GetConversationMessages, SendStaffMessage, SetConversationStatus, ApproveOrderRequest, RejectOrderRequest } from '../../../modules/assistant/application/management-use-cases';
import { CatalogController } from '../../../modules/catalog/infrastructure/catalog.controller';
import { CreateProduct, GetCatalogFacets, GetProduct, ListProducts, UpdateProduct } from '../../../modules/catalog/application/use-cases';
import { CreateCustomer, GetCustomer, ListCustomers, UpdateCustomer } from '../../../modules/customers/application/use-cases';
import { CustomersController } from '../../../modules/customers/infrastructure/customers.controller';
import { EraseCustomerData, ExportCustomerData } from '../../../modules/customers/application/privacy-use-cases';
import { TenantAccessGuard } from '../../../modules/identity/infrastructure/auth.guards';
import { AddShipment, CancelOrder, CreateOrder, GetOrder, ListOrders, MarkOrderPaid, UpdateOrder, UpdateShipment } from '../../../modules/orders/application/use-cases';
import { ListShipmentEvents, RecordShipmentNote } from '../../../modules/orders/application/shipment-events';
import { OrdersController } from '../../../modules/orders/infrastructure/orders.controller';
import { CreateOrderShareLink, CreatePublicPaymentLink, GetPublicFacets, GetPublicOrder, GetPublicProduct, GetPublicStore, ListPublicProducts, ListStoreProducts, PublishStoreProduct, QuoteCart, StorefrontCheckout, UnpublishStoreProduct } from '../../../modules/storefront/application/use-cases';
import { PublicStorefrontApiController, StoreCatalogController } from '../../../modules/storefront/infrastructure/storefront.controllers';
import { ENV } from '../config/env';
import { RATE_LIMIT_STORE } from '../../application/rate-limit-store.port';
import { InMemoryRateLimitStore } from './in-memory-rate-limit-store';

type Execute = (...args: never[]) => unknown;
const received: Record<string, unknown[]> = {};
const stub = (name: string, execute?: Execute) => ({
  execute: (...args: unknown[]) => {
    received[name] = args;
    return execute ? (execute as (...a: unknown[]) => unknown)(...args) : undefined;
  },
});

const page = (items: unknown[], total: number) => ({ items, total });
const TENANT = '3f2c1d0e-8a7b-4c6d-9e5f-0a1b2c3d4e5f';

const useCases: [abstract new (...args: never[]) => unknown, Execute?][] = [
  [CreateProduct],
  [ListProducts, () => page([{ id: 'p1' }, { id: 'p2' }], 137)],
  [GetProduct],
  [UpdateProduct],
  [GetCatalogFacets, () => ({ brands: [{ name: 'Dior', productCount: 2 }], tags: [] })],
  [CreateCustomer],
  [ListCustomers, () => page([{ id: 'c1' }], 42)],
  [GetCustomer],
  [UpdateCustomer],
  [ExportCustomerData],
  [EraseCustomerData],
  [CreateOrder],
  [ListOrders, () => page([{ id: 'o1' }], 0)],
  [GetOrder],
  [UpdateOrder],
  [MarkOrderPaid],
  [CancelOrder],
  [AddShipment],
  [UpdateShipment],
  [RecordShipmentNote],
  [ListShipmentEvents],
  [ListConversations, () => page([{ id: 'v1' }], 8)],
  [GetConversationMessages],
  [SendStaffMessage],
  [SetConversationStatus],
  [ListOrderRequests, () => page([{ id: 'r1' }], 3)],
  [ApproveOrderRequest],
  [RejectOrderRequest],
  [ListStoreProducts],
  [PublishStoreProduct],
  [UnpublishStoreProduct],
  [CreateOrderShareLink],
  [GetPublicStore],
  [ListPublicProducts, () => page([{ id: 'pub1', priceCents: 100 }], 55)],
  [GetPublicProduct],
  [GetPublicFacets, () => ({ brands: [], tags: [{ name: 'masculino', productCount: 3 }] })],
  [QuoteCart],
  [StorefrontCheckout],
  [GetPublicOrder],
  [CreatePublicPaymentLink],
];

describe('X-Total-Count on list endpoints', () => {
  let app: NestExpressApplication;
  let base = '';

  before(async () => {
    const module = await Test.createTestingModule({
      controllers: [CatalogController, CustomersController, OrdersController, ConversationsController, OrderRequestsController, StoreCatalogController, PublicStorefrontApiController],
      providers: [
        { provide: ENV, useValue: {} },
        { provide: RATE_LIMIT_STORE, useValue: new InMemoryRateLimitStore() },
        ...useCases.map(([token, execute]) => ({ provide: token, useValue: stub(token.name, execute) })),
      ],
    })
      .overrideGuard(TenantAccessGuard)
      .useValue({
        canActivate: (context: { switchToHttp: () => { getRequest: () => Record<string, unknown> } }) => {
          context.switchToHttp().getRequest().actor = { tenantId: TENANT, userId: 'u', role: 'owner' };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });
  after(() => app.close());

  const cases: [string, string, number, string][] = [
    ['products', '/products', 137, 'ListProducts'],
    ['customers', '/customers', 42, 'ListCustomers'],
    ['orders', '/orders', 0, 'ListOrders'],
    ['conversations', '/conversations', 8, 'ListConversations'],
    ['order requests', '/order-requests', 3, 'ListOrderRequests'],
    ['public products', '/public/stores/loja/products', 55, 'ListPublicProducts'],
  ];

  for (const [label, url, total, useCase] of cases) {
    it(`${label}: the body stays a plain array and the total is in the header`, async () => {
      const response = await fetch(`${base}${url}?limit=1&offset=5`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-total-count'), String(total));
      const body: unknown = await response.json();
      assert.ok(Array.isArray(body), 'unchanged contract: an array');
      assert.ok(received[useCase], 'the use case was called');
    });
  }

  it('passes the filters on and never lets limit or offset change the total semantics', async () => {
    await fetch(`${base}/products?q=cabo&active=true&limit=2&offset=4`);
    assert.deepEqual(received.ListProducts, [TENANT, { q: 'cabo', active: true, limit: 2, offset: 4 }]);
  });

  it('passes brand and tag filters on: one tag as a string, a repeated tag as a list', async () => {
    await fetch(`${base}/products?brand=Dior&tag=masculino`);
    assert.deepEqual(received.ListProducts, [TENANT, { brand: 'Dior', tag: 'masculino', active: undefined }]);
    await fetch(`${base}/public/stores/loja/products?brand=Dior&tag=masculino&tag=amadeirado`);
    assert.deepEqual(received.ListPublicProducts, ['loja', { search: undefined, brand: 'Dior', tag: ['masculino', 'amadeirado'], limit: undefined, offset: undefined }]);
  });

  it('serves the facets routes (the dashboard one is not mistaken for a product id)', async () => {
    const dashboard = await fetch(`${base}/products/facets`);
    assert.equal(dashboard.status, 200);
    assert.deepEqual(await dashboard.json(), { brands: [{ name: 'Dior', productCount: 2 }], tags: [] });
    assert.equal(received.GetProduct, undefined);
    const store = await fetch(`${base}/public/stores/loja/facets`);
    assert.equal(store.status, 200);
    assert.equal(store.headers.get('cache-control'), 'public, max-age=60');
    assert.deepEqual(received.GetPublicFacets, ['loja']);
  });
});
