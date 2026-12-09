export type OrderStatusKey = 'pending_payment' | 'paid' | 'in_fulfillment' | 'completed' | 'cancelled';

export interface DashboardSummary {
  orders: {
    /** Live orders only: test orders are not counted here. */
    byStatus: Record<OrderStatusKey, number>;
    /** Paid live orders that still have something to ship or deliver. */
    awaitingShipment: number;
    /** Orders placed while a store was in test mode (all statuses): shown apart, never part of the figures above or of revenue. */
    testOrders: number;
  };
  /** Revenue of live orders paid in the period (São Paulo calendar), without cancelled, refunded or test orders. */
  revenue: { todayCents: number; monthCents: number; previousMonthCents: number };
  /** Orders the WhatsApp agents proposed that staff still have to price and approve. */
  pendingOrderRequests: number;
  /** Conversations waiting for a person (the agent handed them over). */
  conversationsWithStaff: number;
}

export interface SummaryReader {
  read(): Promise<DashboardSummary>;
}

export const SUMMARY_READER = Symbol('SummaryReader');
