export const ANALYTICS_TIME_ZONE = 'America/Sao_Paulo';

/** Days shown when the caller gives no period (today included). */
export const DEFAULT_PERIOD_DAYS = 30;
/** Longest period a single request may cover (both ends included). */
export const MAX_PERIOD_DAYS = 366;

export interface FunnelCounts {
  /** Conversations started in the period (`conversations.created_at`). */
  conversations: number;
  /** ...in which the agent sent at least one outgoing message. */
  answered: number;
  /** ...that are now with a person (`status = 'human'`) or in which a staff member wrote at least once. Not a subset of `answered`. */
  handedOff: number;
  /** Custom order requests (any status) raised in those conversations. */
  customRequests: number;
  /** ...of which staff approved (a quote that became an order). */
  quotesApproved: number;
  /** Live (not test), not cancelled orders linked to those conversations: placed by the agent or created from an approved quote. */
  orders: number;
  /** ...of which are paid (`paid_at` is set). */
  paidOrders: number;
  /** Total of the paid orders minus what was refunded, in cents. */
  revenueCents: number;
  /** Refunded cents of the paid orders. */
  refundedCents: number;
  /** Outgoing agent messages sent in the period, whenever the conversation started. */
  aiReplies: number;
}

export interface AgentFunnelRow extends FunnelCounts {
  /** `null` groups the conversations of channels that have no agent. */
  agentId: string | null;
  name: string;
}

export interface AgentFunnel {
  /** First day of the period, `YYYY-MM-DD`, São Paulo calendar. */
  from: string;
  /** Last day of the period (included), `YYYY-MM-DD`. */
  to: string;
  agents: AgentFunnelRow[];
  total: FunnelCounts;
}

export const NO_AGENT_NAME = 'Sem agente';

export const EMPTY_COUNTS: Readonly<FunnelCounts> = Object.freeze({
  conversations: 0,
  answered: 0,
  handedOff: 0,
  customRequests: 0,
  quotesApproved: 0,
  orders: 0,
  paidOrders: 0,
  revenueCents: 0,
  refundedCents: 0,
  aiReplies: 0,
});

const DAY_MS = 86_400_000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Milliseconds (UTC midnight) of a real calendar day written `YYYY-MM-DD`, or null. */
export function dayNumber(value: string): number | null {
  const match = DAY_RE.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? time : null;
}

export const formatDay = (time: number): string => new Date(time).toISOString().slice(0, 10);

export const addDays = (day: string, days: number): string => formatDay(dayNumber(day)! + days * DAY_MS);

/** Whole days from `from` to `to`, both included. */
export const periodDays = (from: string, to: string): number => (dayNumber(to)! - dayNumber(from)!) / DAY_MS + 1;

/** Today's date on the São Paulo calendar. */
export function todayInSaoPaulo(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ANALYTICS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function sumCounts(rows: readonly FunnelCounts[]): FunnelCounts {
  const total: FunnelCounts = { ...EMPTY_COUNTS };
  for (const row of rows) {
    for (const key of Object.keys(total) as (keyof FunnelCounts)[]) total[key] += row[key];
  }
  return total;
}
