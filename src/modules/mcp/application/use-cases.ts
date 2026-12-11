import type { GetOrderRequest, ApproveOrderRequest, ListOrderRequests, RejectOrderRequest } from '../../assistant/application/management-use-cases';
import type { GetProduct, CreateProduct, GetCatalogFacets, ListProducts, UpdateProduct } from '../../catalog/application/use-cases';
import type { GetCustomer, ListCustomers, UpdateCustomer } from '../../customers/application/use-cases';
import type { CreateThemePreview, GetStoreTheme, SaveStoreTheme } from '../../design/application/use-cases';
import type { CarrierRegistry } from '../../orders/application/carrier-gateway';
import type { ListShipmentEvents, RecordShipmentNote } from '../../orders/application/shipment-events';
import type { AddShipment, CancelOrder, GetOrder, ListOrders, MarkOrderPaid, UpdateShipment } from '../../orders/application/use-cases';
import type { ListOrderPayments } from '../../payments/application/payment-use-cases';
import type { ListOrderRefunds } from '../../payments/application/refund-use-cases';
import type { ListStoreProducts } from '../../storefront/application/use-cases';
import type { GetStore, ListStores, UpdateStore } from '../../tenancy/application/use-cases';
import type { ResolveMcpTenant } from './tenant-resolution';

/** The application use cases the tools call: the very ones behind the dashboard API, so every rule, limit, notification and audit entry applies. */
export interface McpUseCases {
  companies: ResolveMcpTenant;
  listStores: ListStores;
  getStore: GetStore;
  updateStore: UpdateStore;
  listProducts: ListProducts;
  getCatalogFacets: GetCatalogFacets;
  getProduct: GetProduct;
  createProduct: CreateProduct;
  updateProduct: UpdateProduct;
  listStoreProducts: ListStoreProducts;
  listOrders: ListOrders;
  getOrder: GetOrder;
  markOrderPaid: MarkOrderPaid;
  cancelOrder: CancelOrder;
  addShipment: AddShipment;
  updateShipment: UpdateShipment;
  recordShipmentNote: RecordShipmentNote;
  listShipmentEvents: ListShipmentEvents;
  listOrderPayments: ListOrderPayments;
  listOrderRefunds: ListOrderRefunds;
  carriers: CarrierRegistry;
  listCustomers: ListCustomers;
  getCustomer: GetCustomer;
  updateCustomer: UpdateCustomer;
  listOrderRequests: ListOrderRequests;
  getOrderRequest: GetOrderRequest;
  approveOrderRequest: ApproveOrderRequest;
  rejectOrderRequest: RejectOrderRequest;
  getTheme: GetStoreTheme;
  saveTheme: SaveStoreTheme;
  previewTheme: CreateThemePreview;
}

export interface McpToolsConfig {
  /** Host of the platform's storefronts (`PLATFORM_DOMAIN`): lets `preview_theme` return a ready-to-open link. */
  platformDomain: string | undefined;
}
