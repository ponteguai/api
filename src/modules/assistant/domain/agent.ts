import { ValidationError } from '../../../shared/domain/errors';
import { optionalText, requireText } from '../../../shared/domain/validation';

export const AGENT_TOOLS = [
  'search_catalog',
  'quote_cart',
  'create_order',
  'get_order_status',
  'request_custom_order',
  'handoff_to_human',
] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

export interface Agent {
  id: string;
  tenantId: string;
  name: string;
  /** Store-specific instructions written by the tenant (tone, policies, FAQ). */
  systemPrompt: string;
  /** Overrides the platform default model when set. */
  model: string | null;
  temperature: number;
  enabledTools: AgentTool[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentInput {
  name?: unknown;
  systemPrompt?: unknown;
  model?: unknown;
  temperature?: unknown;
  enabledTools?: unknown;
  active?: unknown;
}

const MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

function parseTools(value: unknown): AgentTool[] {
  if (!Array.isArray(value)) throw new ValidationError('enabledTools must be a list');
  const unique = [...new Set(value)];
  const unknown = unique.filter((tool) => !(AGENT_TOOLS as readonly unknown[]).includes(tool));
  if (unknown.length > 0) throw new ValidationError(`unknown tools: ${unknown.join(', ')}. Available: ${AGENT_TOOLS.join(', ')}`);
  return unique as AgentTool[];
}

function parseTemperature(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ValidationError('temperature must be a number between 0 and 1');
  }
  return Math.round(value * 100) / 100;
}

function parseModel(value: unknown): string | null {
  const model = optionalText(value, 'model', 100);
  if (model !== null && !MODEL_RE.test(model)) throw new ValidationError('model has an invalid format');
  return model;
}

/** By default an agent can use every tool; the tenant narrows that list per agent. */
export function newAgent(input: AgentInput & { id: string; tenantId: string }, now: Date): Agent {
  return {
    id: input.id,
    tenantId: input.tenantId,
    name: requireText(input.name, 'name', 1, 100),
    systemPrompt: input.systemPrompt === undefined ? '' : requireText(input.systemPrompt, 'systemPrompt', 0, 8000),
    model: input.model === undefined ? null : parseModel(input.model),
    temperature: input.temperature === undefined ? 0.3 : parseTemperature(input.temperature),
    enabledTools: input.enabledTools === undefined ? [...AGENT_TOOLS] : parseTools(input.enabledTools),
    active: input.active === undefined ? true : requireBoolean(input.active, 'active'),
    createdAt: now,
    updatedAt: now,
  };
}

export function applyAgentPatch(agent: Agent, patch: AgentInput, now: Date): Agent {
  return {
    ...agent,
    name: patch.name === undefined ? agent.name : requireText(patch.name, 'name', 1, 100),
    systemPrompt: patch.systemPrompt === undefined ? agent.systemPrompt : requireText(patch.systemPrompt, 'systemPrompt', 0, 8000),
    model: patch.model === undefined ? agent.model : parseModel(patch.model),
    temperature: patch.temperature === undefined ? agent.temperature : parseTemperature(patch.temperature),
    enabledTools: patch.enabledTools === undefined ? agent.enabledTools : parseTools(patch.enabledTools),
    active: patch.active === undefined ? agent.active : requireBoolean(patch.active, 'active'),
    updatedAt: now,
  };
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ValidationError(`${field} must be a boolean`);
  return value;
}
