import { createHmac, timingSafeEqual } from 'node:crypto';
import { UnauthenticatedError } from '../../../../shared/domain/errors';
import type { ShipmentStatus } from '../../domain/order';
import { CatalogCarrier, type CarrierCredentials, type CarrierEvent, type CarrierTrackingUpdate, type HeaderBag } from '../carrier-gateway';

export const FAKE_CARRIER_CODE = 'fakecarrier';
export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';

export interface FakeCarrierPayload {
  parcels: {
    code: string;
    events: { id: string; at: string; status: ShipmentStatus | null; text: string; where?: string; token?: string }[];
  }[];
}

export const signFakePayload = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest('hex');

/** A carrier with every optional capability: signed webhooks and polling. Codes look like `FC` + 8 digits. */
export class FakeCarrierGateway extends CatalogCarrier {
  polled: { trackingCode: string; credentials: CarrierCredentials }[] = [];
  nextPollEvents: CarrierEvent[] = [];
  pollError: Error | null = null;

  constructor() {
    super({
      code: FAKE_CARRIER_CODE,
      displayName: 'Fake Carrier',
      aliases: [],
      trackingUrlTemplate: 'https://track.fake.test/?c={code}',
      landingPageUrl: 'https://track.fake.test/',
      codePattern: '^FC[0-9]{8}$',
      codeExample: 'FC12345678',
      uppercase: true,
      urlVerified: false,
    });
  }

  parseWebhook(headers: HeaderBag, rawBody: Buffer, secrets: Record<string, string>): CarrierTrackingUpdate[] {
    const secret = secrets.signingSecret;
    const header = headers[FAKE_SIGNATURE_HEADER];
    const given = Buffer.from(typeof header === 'string' ? header : '', 'utf8');
    const expected = Buffer.from(secret ? signFakePayload(rawBody.toString('utf8'), secret) : '', 'utf8');
    if (!secret || given.length !== expected.length || !timingSafeEqual(given, expected)) throw new UnauthenticatedError('invalid carrier signature');
    const payload = JSON.parse(rawBody.toString('utf8')) as FakeCarrierPayload;
    return payload.parcels.map((parcel) => ({
      trackingCode: parcel.code,
      events: parcel.events.map((event) => ({
        externalId: event.id,
        occurredAt: new Date(event.at),
        status: event.status,
        description: event.text,
        location: event.where ?? null,
        raw: event,
      })),
    }));
  }

  fetchTrackingEvents(trackingCode: string, credentials: CarrierCredentials): Promise<CarrierEvent[]> {
    this.polled.push({ trackingCode, credentials });
    return this.pollError ? Promise.reject(this.pollError) : Promise.resolve(this.nextPollEvents);
  }
}
