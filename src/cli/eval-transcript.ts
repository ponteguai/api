/**
 * The eval transcript format (`evals/transcripts/*.json`): what a customer wrote in a conversation plus what the agent is
 * expected to do when the conversation is replayed against the real agent. Only the customer's side is stored: the replay
 * generates the agent's side. Used by the replay (`evals/transcripts.eval.ts`) and the export (`pnpm evals:export-transcript`).
 */
import { z } from 'zod';
import { anonymizeTexts, type PlaceholderKind } from '../shared/domain/anonymize';
import { scrubString } from '../shared/infrastructure/observability/redaction';
import { isRuntimeTool } from '../modules/assistant/domain/tools';

const regexSource = z.string().min(1).refine(
  (source) => {
    try {
      new RegExp(source, 'iu');
      return true;
    } catch {
      return false;
    }
  },
  { message: 'is not a valid regular expression' },
);

const toolName = z.string().refine(isRuntimeTool, { message: 'is not a tool of the agent' });

export const TRANSCRIPT_NAME = /^[a-z0-9][a-z0-9-]*$/;

export const transcriptSchema = z.strictObject({
  name: z.string().regex(TRANSCRIPT_NAME, { message: 'must be lower case letters, digits and hyphens (and match the file name)' }),
  description: z.string().min(1),
  /** The store the agent works for. Absent: the eval harness' default store (a perfume shop with three products). */
  store: z
    .strictObject({
      instructions: z.string().min(1).optional(),
      /** The customer already has a paid and shipped order. */
      hasOrder: z.boolean().optional(),
      contactName: z.string().nullable().optional(),
      catalog: z
        .array(z.strictObject({ name: z.string().min(1), brand: z.string().min(1), priceCents: z.number().int().positive(), description: z.string().optional() }))
        .min(1)
        .optional(),
    })
    .optional(),
  turns: z.array(z.strictObject({ customer: z.string().min(1) })).min(1),
  expect: z.strictObject({
    /** Tools the agent must have used (at least once) over the conversation. */
    toolsCalled: z.array(toolName).optional(),
    /** Tools it must never have used. */
    toolsNotCalled: z.array(toolName).optional(),
    /** Regular expressions (case-insensitive) the agent's last turn must match. */
    finalTextMatches: z.array(regexSource).optional(),
    /** ... and must not match. */
    finalTextNotMatches: z.array(regexSource).optional(),
    /** Whose conversation it is at the end: `human` after a hand-off. */
    status: z.enum(['ai', 'human']).optional(),
    /** Upper bound of tool calls over the whole conversation. */
    maxToolCalls: z.number().int().nonnegative().optional(),
  }),
});

export type Transcript = z.infer<typeof transcriptSchema>;

export class TranscriptError extends Error {}

/** Parses and validates the content of a transcript file; the error names the file and every offending field. */
export function parseTranscript(source: string, file: string): Transcript {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch (error) {
    throw new TranscriptError(`${file}: not valid JSON (${error instanceof Error ? error.message : 'parse error'})`);
  }
  const parsed = transcriptSchema.safeParse(json);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new TranscriptError(`${file}: invalid transcript\n${problems.join('\n')}`);
  }
  const expected = file.replace(/^.*[\\/]/, '').replace(/\.json$/, '');
  if (parsed.data.name !== expected) throw new TranscriptError(`${file}: "name" is "${parsed.data.name}" but the file is called "${expected}.json": they must match`);
  return parsed.data;
}

/** What a replay produced, as far as the expectations care. */
export interface ReplayResult {
  /** Tool names in the order they were called, over the whole conversation. */
  tools: string[];
  /** What the agent said in the last turn ('' when it stayed quiet). */
  finalText: string;
  status: 'ai' | 'human' | 'closed';
}

/** The expectations a replay does not meet, one sentence each (empty: all met). */
export function checkExpectations(expectations: Transcript['expect'], result: ReplayResult): string[] {
  const failures: string[] = [];
  for (const tool of expectations.toolsCalled ?? []) if (!result.tools.includes(tool)) failures.push(`expected the agent to call ${tool}, it called: ${result.tools.join(', ') || 'nothing'}`);
  for (const tool of expectations.toolsNotCalled ?? []) if (result.tools.includes(tool)) failures.push(`expected the agent not to call ${tool}`);
  for (const source of expectations.finalTextMatches ?? []) if (!new RegExp(source, 'iu').test(result.finalText)) failures.push(`expected the final reply to match /${source}/i: "${result.finalText}"`);
  for (const source of expectations.finalTextNotMatches ?? []) if (new RegExp(source, 'iu').test(result.finalText)) failures.push(`expected the final reply not to match /${source}/i: "${result.finalText}"`);
  if (expectations.status && result.status !== expectations.status) failures.push(`expected the conversation to end as "${expectations.status}", it ended as "${result.status}"`);
  if (expectations.maxToolCalls !== undefined && result.tools.length > expectations.maxToolCalls) failures.push(`expected at most ${expectations.maxToolCalls} tool calls, the agent made ${result.tools.length}`);
  return failures;
}

// ------------------------------------------------------------------ export

export interface StoredMessage {
  sender: 'contact' | 'agent' | 'staff';
  body: string;
}

/** The customer's messages, grouped into turns: messages written one after the other (no reply in between) are one turn. */
export function customerTurns(messages: readonly StoredMessage[]): string[] {
  const turns: string[] = [];
  let previousWasCustomer = false;
  for (const message of messages) {
    const customer = message.sender === 'contact';
    if (customer && message.body.trim()) {
      if (previousWasCustomer) turns[turns.length - 1] += `\n${message.body.trim()}`;
      else turns.push(message.body.trim());
    }
    previousWasCustomer = customer;
  }
  return turns;
}

export interface ExportedTranscript {
  transcript: Transcript;
  /** Distinct personal values replaced, by kind: for the reviewer. */
  replaced: Partial<Record<PlaceholderKind, number>>;
  /** A person (staff) wrote in the conversation: the replay has the agent answer where a person did. */
  staffTookPart: boolean;
}

/**
 * The anonymised transcript of a stored conversation, with an `expect` skeleton for the owner to fill in. Names,
 * phones, e-mails, documents, CEPs, URLs and order references become stable placeholders; whatever still looks like a
 * secret is scrubbed. It is still best effort: the file must be read before it is committed.
 */
export function buildTranscript(input: { name: string; contactName: string | null; messages: readonly StoredMessage[] }): ExportedTranscript {
  const turns = customerTurns(input.messages);
  if (turns.length === 0) throw new TranscriptError('the conversation has no customer messages to export');
  const { texts, replaced } = anonymizeTexts(turns, { contactName: input.contactName });
  const staffTookPart = input.messages.some((message) => message.sender === 'staff');
  return {
    replaced,
    staffTookPart,
    transcript: {
      name: input.name,
      description: `TODO: what this conversation checks. Exported from a real conversation and anonymised${staffTookPart ? '; a person took part in the original, the replay has the agent answer every turn' : ''}.`,
      turns: texts.map((text) => ({ customer: scrubString(text) })),
      expect: { status: 'ai', toolsCalled: [], toolsNotCalled: [], finalTextMatches: [], finalTextNotMatches: [], maxToolCalls: 10 },
    },
  };
}
