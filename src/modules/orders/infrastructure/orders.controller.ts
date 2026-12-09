import { Body, Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { sendPage } from '../../../shared/infrastructure/http/paginated';
import { parseInput } from '../../../shared/infrastructure/http/parse-input';
import { Permission, TenantId } from '../../identity/infrastructure/auth-context';
import { TenantAccessGuard } from '../../identity/infrastructure/auth.guards';
import { CARRIER_REGISTRY, type CarrierRegistry } from '../application/carrier-gateway';
import { ListShipmentEvents, RecordShipmentNote } from '../application/shipment-events';
import {
  AddShipment,
  CancelOrder,
  CreateOrder,
  GetOrder,
  ListOrders,
  MarkOrderPaid,
  UpdateOrder,
  UpdateShipment,
} from '../application/use-cases';

const catalogItem = z.object({ productId: z.string(), quantity: z.number() }).strict();
const offCatalogItem = z
  .object({ description: z.string(), unitPriceCents: z.number(), quantity: z.number() })
  .strict();

const addressBody = z
  .object({
    recipientName: z.string(),
    postalCode: z.string(),
    street: z.string(),
    number: z.string(),
    complement: z.string().nullable().optional(),
    neighborhood: z.string(),
    city: z.string(),
    state: z.string(),
  })
  .strict();

export const createOrderBody = z
  .object({
    storeId: z.string(),
    customerId: z.string(),
    items: z.array(z.union([catalogItem, offCatalogItem])),
    notes: z.string().optional(),
    shippingAddress: addressBody.optional(),
  })
  .strict();

export const updateOrderBody = z.object({ shippingAddress: addressBody.nullable().optional(), notes: z.string().nullable().optional() }).strict();

const shipmentDetails = {
  carrier: z.string().nullable().optional(),
  carrierCode: z.string().nullable().optional(),
  trackingCode: z.string().nullable().optional(),
  estimatedDeliveryDate: z.string().nullable().optional(),
  contactName: z.string().nullable().optional(),
  contactPhone: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  /** Save a tracking code even when it does not match the carrier's usual format. */
  force: z.boolean().optional(),
};

export const addShipmentBody = z
  .object({
    items: z.array(z.object({ orderItemId: z.string(), quantity: z.number() }).strict()),
    ...shipmentDetails,
  })
  .strict();

export const updateShipmentBody = z
  .object({
    status: z.enum(['pending', 'posted', 'in_transit', 'delivered', 'failed', 'cancelled']).optional(),
    ...shipmentDetails,
  })
  .strict();

export const shipmentNoteBody = z
  .object({
    description: z.string(),
    location: z.string().nullable().optional(),
    occurredAt: z.string().optional(),
    /** `false` keeps the note internal (staff only). */
    visibleToBuyer: z.boolean().optional(),
  })
  .strict();

export const listQuery = z.object({
  status: z.string().optional(),
  storeId: z.string().optional(),
  customerId: z.string().optional(),
  q: z.string().max(100).optional(),
  /** `all` (default), `exclude` (hide test orders) or `only`; validated by the use case. */
  test: z.string().optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});

@Controller('orders')
@UseGuards(TenantAccessGuard)
export class OrdersController {
  constructor(
    @Inject(CreateOrder) private readonly createOrder: CreateOrder,
    @Inject(ListOrders) private readonly listOrders: ListOrders,
    @Inject(GetOrder) private readonly getOrder: GetOrder,
    @Inject(UpdateOrder) private readonly updateOrder: UpdateOrder,
    @Inject(MarkOrderPaid) private readonly markPaid: MarkOrderPaid,
    @Inject(CancelOrder) private readonly cancelOrder: CancelOrder,
    @Inject(AddShipment) private readonly addShipment: AddShipment,
    @Inject(UpdateShipment) private readonly updateShipment: UpdateShipment,
    @Inject(RecordShipmentNote) private readonly recordNote: RecordShipmentNote,
    @Inject(ListShipmentEvents) private readonly listEvents: ListShipmentEvents,
  ) {}

  @Post()
  @Permission('orders:write')
  create(@TenantId() tenantId: string, @Body() body: unknown) {
    return this.createOrder.execute(tenantId, parseInput(createOrderBody, body));
  }

  @Get()
  async list(@TenantId() tenantId: string, @Query() query: unknown, @Res({ passthrough: true }) response: Response) {
    return sendPage(response, await this.listOrders.execute(tenantId, parseInput(listQuery, query)));
  }

  @Get(':orderId')
  get(@TenantId() tenantId: string, @Param('orderId') orderId: string) {
    return this.getOrder.execute(tenantId, orderId);
  }

  @Patch(':orderId')
  @Permission('orders:write')
  update(@TenantId() tenantId: string, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.updateOrder.execute(tenantId, orderId, parseInput(updateOrderBody, body));
  }

  @Post(':orderId/mark-paid')
  @HttpCode(200)
  @Permission('orders:write')
  paid(@TenantId() tenantId: string, @Param('orderId') orderId: string) {
    return this.markPaid.execute(tenantId, orderId);
  }

  @Post(':orderId/cancel')
  @HttpCode(200)
  @Permission('orders:write')
  cancel(@TenantId() tenantId: string, @Param('orderId') orderId: string) {
    return this.cancelOrder.execute(tenantId, orderId);
  }

  @Post(':orderId/shipments')
  @Permission('shipments:write')
  shipment(@TenantId() tenantId: string, @Param('orderId') orderId: string, @Body() body: unknown) {
    return this.addShipment.execute(tenantId, orderId, parseInput(addShipmentBody, body));
  }

  @Patch(':orderId/shipments/:shipmentId')
  @Permission('shipments:write')
  patchShipment(
    @TenantId() tenantId: string,
    @Param('orderId') orderId: string,
    @Param('shipmentId') shipmentId: string,
    @Body() body: unknown,
  ) {
    return this.updateShipment.execute(tenantId, orderId, shipmentId, parseInput(updateShipmentBody, body));
  }

  // The timeline of a shipment, newest first (status changes are recorded automatically)
  @Get(':orderId/shipments/:shipmentId/events')
  events(@TenantId() tenantId: string, @Param('orderId') orderId: string, @Param('shipmentId') shipmentId: string) {
    return this.listEvents.execute(tenantId, orderId, shipmentId);
  }

  @Post(':orderId/shipments/:shipmentId/events')
  @Permission('orders:write')
  note(@TenantId() tenantId: string, @Param('orderId') orderId: string, @Param('shipmentId') shipmentId: string, @Body() body: unknown) {
    return this.recordNote.execute(tenantId, orderId, shipmentId, parseInput(shipmentNoteBody, body));
  }
}

/** The carriers the platform knows (links and tracking-code formats), for the shipment form. */
@Controller('carriers')
@UseGuards(TenantAccessGuard)
export class CarriersController {
  constructor(@Inject(CARRIER_REGISTRY) private readonly registry: CarrierRegistry) {}

  @Get()
  @Header('Cache-Control', 'private, max-age=300')
  list() {
    return this.registry.list();
  }
}
