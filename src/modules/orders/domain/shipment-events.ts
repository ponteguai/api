import type { ShipmentStatus } from './order';

export type ShipmentEvent = 'shipped' | 'delivered' | 'problem';

/**
 * Which buyer-facing event a shipment status produces, if any. `posted` and `in_transit` both mean "it left": the
 * ledger counts them once. Pending and cancelled shipments tell the buyer nothing.
 */
export function eventForShipmentStatus(status: ShipmentStatus): ShipmentEvent | null {
  switch (status) {
    case 'posted':
    case 'in_transit':
      return 'shipped';
    case 'delivered':
      return 'delivered';
    case 'failed':
      return 'problem';
    default:
      return null;
  }
}

/**
 * The steps that move a shipment from `current` towards the status a carrier reported, never backwards:
 * a delivered or cancelled shipment never changes, nothing regresses, and the shipment's own state machine is followed
 * (pending -> posted -> in_transit -> delivered; failed from posted/in_transit; failed -> in_transit when it moves again).
 */
export function pathTowards(current: ShipmentStatus, target: ShipmentStatus | null): ShipmentStatus[] {
  if (target === null || current === 'delivered' || current === 'cancelled' || current === target) return [];
  switch (target) {
    case 'posted':
      return current === 'pending' ? ['posted'] : [];
    case 'in_transit':
      return current === 'pending' ? ['posted', 'in_transit'] : current === 'posted' || current === 'failed' ? ['in_transit'] : [];
    case 'delivered':
      return current === 'pending' ? ['posted', 'delivered'] : current === 'failed' ? ['in_transit', 'delivered'] : ['delivered'];
    case 'failed':
      return current === 'pending' ? ['posted', 'failed'] : current === 'posted' || current === 'in_transit' ? ['failed'] : [];
    default:
      return [];
  }
}

/** `2026-03-09` -> `09/03/2026`. */
export function formatCalendarDate(isoDate: string | null): string | null {
  const match = isoDate ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : null;
}
