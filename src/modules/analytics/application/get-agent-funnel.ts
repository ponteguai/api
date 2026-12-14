import type { TenantTransactionRunner } from '../../../shared/application/tenant-transaction-runner.port';
import { ValidationError } from '../../../shared/domain/errors';
import { assertUuid } from '../../../shared/domain/validation';
import {
  DEFAULT_PERIOD_DAYS,
  MAX_PERIOD_DAYS,
  addDays,
  dayNumber,
  periodDays,
  sumCounts,
  todayInSaoPaulo,
  type AgentFunnel,
  type AgentFunnelRow,
} from '../domain/agent-funnel';

export interface AgentFunnelQuery {
  /** Both ends included, `YYYY-MM-DD` on the São Paulo calendar. */
  from: string;
  to: string;
  storeId?: string;
}

export interface AgentFunnelReader {
  /** One row per agent with activity in the period (conversations started or replies sent); runs inside the tenant scope. */
  read(query: AgentFunnelQuery): Promise<AgentFunnelRow[]>;
}

export const AGENT_FUNNEL_READER = Symbol('AgentFunnelReader');

function parseDay(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || dayNumber(value) === null) throw new ValidationError(`${field} must be a date written YYYY-MM-DD`);
  return value;
}

/** Funnel from conversation to order to payment, per agent, for the conversations started in a period. */
export class GetAgentFunnel {
  constructor(
    private readonly runner: TenantTransactionRunner,
    private readonly reader: AgentFunnelReader,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(tenantId: string, input: { from?: unknown; to?: unknown; storeId?: unknown }): Promise<AgentFunnel> {
    const given = { from: parseDay(input.from, 'from'), to: parseDay(input.to, 'to') };
    // Without `to` the period ends today; without `from` it spans the default window ending at `to`
    const to = given.to ?? todayInSaoPaulo(this.now());
    const from = given.from ?? addDays(to, 1 - DEFAULT_PERIOD_DAYS);
    if (from > to) throw new ValidationError('from must not be after to');
    if (periodDays(from, to) > MAX_PERIOD_DAYS) throw new ValidationError(`the period must not be longer than ${MAX_PERIOD_DAYS} days`);

    let storeId: string | undefined;
    if (input.storeId !== undefined && input.storeId !== '') {
      assertUuid(input.storeId, 'storeId');
      storeId = input.storeId;
    }

    const agents = await this.runner.run(tenantId, () => this.reader.read({ from, to, ...(storeId ? { storeId } : {}) }));
    return { from, to, agents, total: sumCounts(agents) };
  }
}
