import { z } from 'zod';
import type { McpUseCases } from '../../application/use-cases';
import { defineTool, type ToolDefinition } from '../../application/tool';

/** The two tools that need no company: who you are and which companies you can act in. */
export function accountTools(uc: McpUseCases): ToolDefinition[] {
  return [
    defineTool({
      name: 'whoami',
      title: 'Who am I',
      description:
        'The signed-in user and every company they belong to, with their role and whether the owner enabled AI access there. Start here when you do not know which company to act in. Works even when AI access is disabled.',
      mode: 'read',
      permission: null,
      untrusted: false,
      input: z.strictObject({}),
      run: async ({ user, clientId }) => {
        const companies = await uc.companies.listCompanies(user);
        return {
          user: { id: user.id, name: user.name, email: user.email },
          client: clientId,
          companies: companies.map((company) => ({ id: company.id, name: company.name, role: company.role, aiAccessEnabled: company.aiAccessEnabled })),
        };
      },
    }),
    defineTool({
      name: 'list_tenants',
      title: 'List my companies',
      description: 'The companies the signed-in user belongs to (id, name, role, AI access). Use the id as `tenantId` in the other tools when you belong to several. Works even when AI access is disabled.',
      mode: 'read',
      permission: null,
      untrusted: false,
      input: z.strictObject({}),
      run: async ({ user }) => {
        const companies = await uc.companies.listCompanies(user);
        return { companies: companies.map((company) => ({ id: company.id, name: company.name, role: company.role, aiAccessEnabled: company.aiAccessEnabled })), total: companies.length };
      },
    }),
  ];
}
