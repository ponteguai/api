import { CARRIER_CATALOG, type CarrierDescriptor } from './carrier-catalog';

const byCode = new Map(CARRIER_CATALOG.map((descriptor) => [descriptor.code, descriptor]));

const plain = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const byName = new Map<string, CarrierDescriptor>();
for (const descriptor of CARRIER_CATALOG) {
  if (descriptor.code === 'outro') continue;
  for (const name of [descriptor.displayName, descriptor.code.replace(/_/g, ' '), ...descriptor.aliases]) byName.set(plain(name), descriptor);
}

export function carrierDescriptor(code: string | null | undefined): CarrierDescriptor | null {
  return code ? (byCode.get(code) ?? null) : null;
}

/** The descriptor for a shipment: its `carrierCode`, else an exact (accent/case-insensitive) match of the free-text name. */
export function resolveCarrierDescriptor(carrierCode: string | null | undefined, carrier: string | null | undefined): CarrierDescriptor | null {
  const byCodeMatch = carrierDescriptor(carrierCode);
  if (byCodeMatch) return byCodeMatch;
  return carrier ? (byName.get(plain(carrier)) ?? null) : null;
}

export function normalizeCode(descriptor: CarrierDescriptor | null, raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  return descriptor?.uppercase ? compact.toUpperCase() : compact;
}

export function isValidCode(descriptor: CarrierDescriptor, code: string): boolean {
  return descriptor.codePattern === null || new RegExp(descriptor.codePattern).test(code);
}

export function trackingUrlFor(descriptor: CarrierDescriptor | null, trackingCode: string | null): string | null {
  if (!descriptor || !trackingCode || !descriptor.trackingUrlTemplate) return null;
  return descriptor.trackingUrlTemplate.replace('{code}', encodeURIComponent(trackingCode));
}

/** Tracking link of a shipment as stored (carrierCode and/or free-text name, plus the code the operator typed). */
export function shipmentTrackingUrl(shipment: { carrierCode: string | null; carrier: string | null; trackingCode: string | null }): string | null {
  const descriptor = resolveCarrierDescriptor(shipment.carrierCode, shipment.carrier);
  if (!descriptor || !shipment.trackingCode) return null;
  const code = normalizeCode(descriptor, shipment.trackingCode);
  return trackingUrlFor(descriptor, code);
}
