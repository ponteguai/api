import { ValidationError } from '../../../shared/domain/errors';
import { usageMonthStart } from '../../billing/domain/plans';

// ------------------------------------------------------------------ WhatsApp channels

export const CHANNEL_STATUSES = ['created', 'connecting', 'connected', 'disconnected'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

/** Most severe first: the first reason is the headline of the row. */
export const ATTENTION_REASONS = ['disconnected', 'no_agent', 'agent_inactive', 'agent_not_answering'] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];

/** A contact message counts as unanswered when it arrived in this window... */
export const UNANSWERED_WINDOW_MS = 24 * 60 * 60_000;
/** ...and nothing (agent or staff) was sent after it for longer than this. */
export const UNANSWERED_AFTER_MS = 15 * 60_000;

export interface ChannelHealth {
  status: string;
  agent: { active: boolean } | null;
  /** Conversations handled by the agent (`ai`) whose last contact message is unanswered as defined above. */
  unansweredConversations: number;
}

export function channelAttention(channel: ChannelHealth): AttentionReason[] {
  const reasons: AttentionReason[] = [];
  if (channel.status === 'disconnected') reasons.push('disconnected');
  if (!channel.agent) reasons.push('no_agent');
  else if (!channel.agent.active) reasons.push('agent_inactive');
  if (channel.unansweredConversations > 0) reasons.push('agent_not_answering');
  return reasons;
}

/** Rows needing attention first (most severe reason, then most reasons), then by tenant and channel name. */
export function compareByAttention<T extends { attentionReasons: readonly AttentionReason[]; tenant: { name: string }; name: string }>(a: T, b: T): number {
  const rank = (row: T) => (row.attentionReasons.length === 0 ? ATTENTION_REASONS.length : ATTENTION_REASONS.indexOf(row.attentionReasons[0]!));
  return rank(a) - rank(b) || b.attentionReasons.length - a.attentionReasons.length || a.tenant.name.localeCompare(b.tenant.name) || a.name.localeCompare(b.name);
}

// ------------------------------------------------------------------ AI usage

/**
 * Assumed unit costs (infra launch-plan assumptions), in BRL cents. The cost shown is an ESTIMATE: the real bill is the
 * LLM and image providers' (tokens, images), which the platform does not read.
 */
export const ESTIMATED_COST_PER_AI_REPLY_CENTS = 2; // R$ 0,02 per agent reply
export const ESTIMATED_COST_PER_DESIGN_RUN_CENTS = 30; // R$ 0,30 per design run

export const estimatedAiCostCents = (aiReplies: number, designRuns: number): number =>
  aiReplies * ESTIMATED_COST_PER_AI_REPLY_CENTS + designRuns * ESTIMATED_COST_PER_DESIGN_RUN_CENTS;

/** Whole percent of the plan limit used (floored, so 100 means the limit was reached); null when unlimited. */
export function percentUsed(used: number, limit: number | null): number | null {
  if (limit === null) return null;
  if (limit === 0) return used > 0 ? 100 : 0;
  return Math.floor((used * 100) / limit);
}

export interface UsageMonth {
  /** YYYY-MM */
  month: string;
  start: Date;
  end: Date;
}

const monthKey = (start: Date) => `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;

/** A calendar month in Brazil (UTC-3), the window the plan's monthly limits count in. Default: the current month; never a future one. */
export function parseUsageMonth(value: unknown, now: Date): UsageMonth {
  const current = usageMonthStart(now);
  let start = current;
  if (value !== undefined && value !== '') {
    const match = typeof value === 'string' ? /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value) : null;
    if (!match) throw new ValidationError('month must be YYYY-MM');
    start = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1, 3));
    if (start.getTime() > current.getTime()) throw new ValidationError('month cannot be in the future');
    if (start.getUTCFullYear() < 2020) throw new ValidationError('month must be 2020-01 or later');
  }
  return { month: monthKey(start), start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1, 3)) };
}
