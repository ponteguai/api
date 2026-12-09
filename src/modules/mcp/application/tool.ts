import { z } from 'zod';
import type { Permission } from '../../../shared/domain/access';
import type { User } from '../../identity/domain/identity';
import type { ResolvedCompany } from './tenant-resolution';

export interface ToolAnnotations {
  /** The tool never changes anything. */
  readOnlyHint: boolean;
  /** The change cannot be undone with another call of the tools (or removes something). */
  destructiveHint: boolean;
  /** Calling again with the same arguments changes nothing more. */
  idempotentHint: boolean;
  /** The tool talks to systems outside the platform. Always false here: tools only touch the company's own data. */
  openWorldHint: boolean;
}

/** What a tool run knows: who is calling and in which company (already authorized for this tool). */
export interface ToolContext {
  company: ResolvedCompany;
  user: User;
  clientId: string;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  mode: 'read' | 'write';
  /** The company permission the caller's role must have; `null` for the two tools that need no company (whoami, list_tenants). */
  permission: Permission | null;
  annotations: ToolAnnotations;
  /** The output carries text written by buyers or other third parties (names, notes, addresses, messages): labelled for the model. */
  untrusted: boolean;
  /** Strict input schema, every field described. `tenantId` is added by the framework for company tools. */
  input: z.ZodObject;
  run: (context: ToolContext, input: never) => Promise<Record<string, unknown>>;
}

interface ToolSpec<S extends z.ZodObject> extends Omit<ToolDefinition, 'input' | 'run' | 'annotations'> {
  input: S;
  annotations?: Partial<ToolAnnotations>;
  run: (context: ToolContext, input: z.output<S>) => Promise<Record<string, unknown>>;
}

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** Declares a tool; the defaults follow its mode (reads are read-only and idempotent, writes are neither unless said). */
export function defineTool<S extends z.ZodObject>(spec: ToolSpec<S>): ToolDefinition {
  return { ...spec, annotations: { ...(spec.mode === 'read' ? READ : WRITE), ...spec.annotations }, run: spec.run };
}

/** The optional company selector every company tool accepts. */
export const tenantIdField = z
  .uuid()
  .optional()
  .describe('The company to act in (uuid, from list_tenants). Optional when you belong to a single company; required when you belong to several.');
