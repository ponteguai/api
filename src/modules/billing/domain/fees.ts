import { ValidationError } from '../../../shared/domain/errors';
import { formatBrl } from '../../../shared/domain/money';

/** floor(revenue * bps / 10000), exact even for very large amounts. */
export function feeCents(revenueCents: number, feeBps: number): number {
  if (!Number.isSafeInteger(revenueCents) || revenueCents < 0) throw new ValidationError('revenueCents must be a non-negative integer');
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) throw new ValidationError('feeBps must be between 0 and 10000');
  return Number((BigInt(revenueCents) * BigInt(feeBps)) / 10_000n);
}

export interface FeeWindow {
  start: Date;
  end: Date;
}

/**
 * The span of revenue a renewal invoice settles: from where the last settled window ended or the subscription started
 * (whichever is later: after a cancellation and a new subscription the gap is not billed) up to the renewal instant.
 * Starting at the last settled end means a window whose invoice could not be updated (webhook missed, invoice already
 * finalized) is simply included in the next one. Returns null when there is nothing to settle.
 */
export function feeWindow(lastSettledEnd: Date | null, subscriptionStart: Date | null, periodEnd: Date): FeeWindow | null {
  const candidates = [lastSettledEnd, subscriptionStart].filter((value): value is Date => value !== null);
  if (candidates.length === 0) return null;
  const start = candidates.reduce((latest, value) => (value.getTime() > latest.getTime() ? value : latest));
  if (periodEnd.getTime() <= start.getTime()) return null;
  return { start, end: periodEnd };
}

const date = (value: Date) => value.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

export function percent(feeBps: number): string {
  return `${(feeBps / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
}

/** Text of the invoice line, shown to the tenant on the Stripe invoice. */
export function feeDescription(window: FeeWindow, revenueCents: number, feeBps: number): string {
  return `Taxa sobre faturamento (${percent(feeBps)}) - ${formatBrl(revenueCents)} de ${date(window.start)} a ${date(window.end)}`;
}
