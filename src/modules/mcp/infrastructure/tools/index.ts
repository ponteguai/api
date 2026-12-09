import type { ToolDefinition } from '../../application/tool';
import type { McpToolsConfig, McpUseCases } from '../../application/use-cases';
import { accountTools } from './account-tools';
import { catalogTools } from './catalog-tools';
import { customerTools } from './customer-tools';
import { orderTools } from './order-tools';
import { requestTools } from './request-tools';
import { storeTools } from './store-tools';

/**
 * Every tool the server offers. There is deliberately no tool for refunds, billing, team members, domains, payment
 * credentials or platform administration: an AI client can read and operate the shop, never move money or change who has access.
 */
export function buildTools(uc: McpUseCases, config: McpToolsConfig): ToolDefinition[] {
  return [...accountTools(uc), ...storeTools(uc, config), ...catalogTools(uc), ...orderTools(uc), ...customerTools(uc), ...requestTools(uc)];
}
