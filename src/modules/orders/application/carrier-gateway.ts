import { ValidationError } from '../../../shared/domain/errors';
import { CARRIER_CATALOG, type CarrierDescriptor } from '../domain/carrier-catalog';
import { carrierDescriptor, isValidCode, normalizeCode, resolveCarrierDescriptor, trackingUrlFor } from '../domain/carriers';
import type { ShipmentDetails, ShipmentStatus } from '../domain/order';

/** One thing that happened to a parcel, as a carrier reports it (already mapped to our vocabulary). */
export interface CarrierEvent {
  /** Stable id of the event at the carrier: what makes receiving it twice harmless. */
  externalId: string;
  occurredAt: Date;
  /** The shipment status this event implies, or null for a plain informative event. */
  status: ShipmentStatus | null;
  description: string;
  location: string | null;
  /** The carrier's own payload for the event (stored size-capped and redacted). */
  raw?: unknown;
}

export interface CarrierTrackingUpdate {
  trackingCode: string;
  events: CarrierEvent[];
}

export interface CarrierCredentials {
  secretKey: string;
  publicKey: string | null;
}

export type HeaderBag = Record<string, string | string[] | undefined>;

/** What the dashboard shows when the operator picks a carrier (`GET /v1/carriers`). */
export interface CarrierView {
  code: string;
  displayName: string;
  /** Deep link with `{code}`, null when there is none. */
  trackingUrlTemplate: string | null;
  landingPageUrl: string | null;
  /** Regular expression source of a valid tracking code, null = no rule. */
  codePattern: string | null;
  codeExample: string | null;
  capabilities: { fetchTrackingEvents: boolean; webhook: boolean };
}

/**
 * A carrier the platform knows. The static catalog covers links and code formats; a real integration adds the optional
 * capabilities (poll a tracking API, receive webhooks) and is registered in the CarrierRegistry (see the README).
 */
export interface CarrierGateway {
  readonly code: string;
  readonly displayName: string;
  describe(): CarrierView;
  buildTrackingUrl(trackingCode: string): string | null;
  normalizeTrackingCode(raw: string): string;
  validateTrackingCode(normalized: string): boolean;
  /** Polls the carrier for the events of one parcel, with the tenant's own credentials. */
  fetchTrackingEvents?(trackingCode: string, credentials: CarrierCredentials): Promise<CarrierEvent[]>;
  /** Verifies the signature of a webhook and extracts its events. Throws UnauthenticatedError when it does not verify. */
  parseWebhook?(headers: HeaderBag, rawBody: Buffer, secrets: Record<string, string>): CarrierTrackingUpdate[];
}

/** A catalog entry as a gateway: link, normalization and validation only. */
export class CatalogCarrier implements CarrierGateway {
  constructor(protected readonly descriptor: CarrierDescriptor) {}
  get code() {
    return this.descriptor.code;
  }
  get displayName() {
    return this.descriptor.displayName;
  }
  describe(): CarrierView {
    const { code, displayName, trackingUrlTemplate, landingPageUrl, codePattern, codeExample } = this.descriptor;
    return { code, displayName, trackingUrlTemplate, landingPageUrl, codePattern, codeExample, capabilities: { fetchTrackingEvents: false, webhook: false } };
  }
  buildTrackingUrl(trackingCode: string): string | null {
    return trackingUrlFor(this.descriptor, this.normalizeTrackingCode(trackingCode));
  }
  normalizeTrackingCode(raw: string): string {
    return normalizeCode(this.descriptor, raw);
  }
  validateTrackingCode(normalized: string): boolean {
    return isValidCode(this.descriptor, normalized);
  }
}

/** Free-text carriers: no link, no format rule, nothing is ever fetched. */
export class ManualCarrier extends CatalogCarrier {
  constructor() {
    super(carrierDescriptor('outro')!);
  }
}

export class CarrierRegistry {
  private readonly gateways = new Map<string, CarrierGateway>();
  private readonly fallback = new ManualCarrier();

  constructor(gateways: readonly CarrierGateway[] = defaultGateways()) {
    for (const gateway of gateways) this.gateways.set(gateway.code, gateway);
    if (!this.gateways.has(this.fallback.code)) this.gateways.set(this.fallback.code, this.fallback);
  }

  get(code: string): CarrierGateway | null {
    return this.gateways.get(code) ?? null;
  }

  /** The gateway for a shipment: its code, else an exact match of the free-text name, else the manual one. */
  resolve(carrierCode: string | null | undefined, carrier: string | null | undefined): CarrierGateway {
    const direct = carrierCode ? this.gateways.get(carrierCode) : undefined;
    if (direct) return direct;
    const named = resolveCarrierDescriptor(null, carrier);
    return (named && this.gateways.get(named.code)) || this.fallback;
  }

  list(): CarrierView[] {
    return [...this.gateways.values()].map((gateway) => {
      const view = gateway.describe();
      return { ...view, capabilities: { fetchTrackingEvents: typeof gateway.fetchTrackingEvents === 'function', webhook: typeof gateway.parseWebhook === 'function' } };
    });
  }

  /** Gateways that can be polled. */
  pollable(): CarrierGateway[] {
    return [...this.gateways.values()].filter((gateway) => typeof gateway.fetchTrackingEvents === 'function');
  }
}

export function defaultGateways(): CarrierGateway[] {
  return CARRIER_CATALOG.map((descriptor) => (descriptor.code === 'outro' ? new ManualCarrier() : new CatalogCarrier(descriptor)));
}

export const CARRIER_REGISTRY = Symbol('CarrierRegistry');

/**
 * Applies the carrier rules to what the operator typed: a known `carrierCode` fills the carrier name, and the tracking
 * code is normalized and checked against the carrier's format (a clear 400; `force` saves it anyway, formats vary).
 * `existing` is the shipment being edited, so changing only the code is checked against its current carrier.
 */
export function prepareCarrierFields<T extends ShipmentDetails>(
  registry: CarrierRegistry,
  details: T,
  existing: { carrier: string | null; carrierCode: string | null } | null,
  force = false,
): T {
  const next = { ...details };
  if (typeof details.carrierCode === 'string' && details.carrierCode.trim() !== '') {
    const gateway = registry.get(details.carrierCode.trim());
    if (!gateway) throw new ValidationError('carrierCode is not a known carrier: see GET /v1/carriers');
    next.carrierCode = gateway.code;
    if (typeof details.carrier !== 'string' || details.carrier.trim() === '') next.carrier = gateway.displayName;
  }
  if (typeof details.trackingCode === 'string' && details.trackingCode.trim() !== '') {
    const carrierCode = next.carrierCode === undefined ? existing?.carrierCode : next.carrierCode;
    const carrierName = next.carrier === undefined ? existing?.carrier : next.carrier;
    const gateway = carrierCode ? registry.get(carrierCode) : null;
    // Free-text carriers are only normalized when the name is an exact known one
    const resolved = gateway ?? registry.resolve(null, carrierName);
    const code = resolved.normalizeTrackingCode(details.trackingCode);
    if (!force && (gateway || resolved.code !== 'outro') && !resolved.validateTrackingCode(code)) {
      const example = resolved.describe().codeExample;
      throw new ValidationError(
        `the tracking code does not look like a ${resolved.displayName} code${example ? ` (e.g. ${example})` : ''}; check it, or send "force": true to save it anyway`,
      );
    }
    next.trackingCode = code;
  }
  return next;
}
