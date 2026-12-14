/**
 * Exports a real conversation as an ANONYMISED eval transcript.
 *   pnpm evals:export-transcript -- <conversationId> [--tenant=<tenantId>] [--out evals/transcripts/<name>.json] [--force]
 *
 * Reads the conversation as the application's runtime role (DATABASE_URL) in the tenant's scope (row-level security: only that
 * tenant's rows are visible). Without --tenant the tenants are tried one by one until the conversation is found.
 * Writes the customer's messages only (the replay generates the agent's side) with names, phones, e-mails, CPF/CNPJ, CEPs, URLs
 * and order references replaced by stable placeholders, and an `expect` skeleton for you to fill in. Prints counts, never the content.
 *
 * PRIVACY (LGPD): the anonymisation is best effort. Read the file and remove anything that still identifies a person before
 * it is committed; never commit a transcript you have not reviewed, and never commit the raw conversation.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { asc, gt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { DrizzleConversationRepository } from '../modules/assistant/infrastructure/drizzle-assistant.repositories';
import { isUuid } from '../shared/domain/validation';
import * as schema from '../shared/infrastructure/persistence/schema';
import { TenantDatabase } from '../shared/infrastructure/persistence/tenant-database';
import { TRANSCRIPT_NAME, TranscriptError, buildTranscript, parseTranscript, type StoredMessage } from './eval-transcript';

export interface ExportArguments {
  conversationId: string;
  tenantId: string | null;
  out: string;
  name: string;
  force: boolean;
}

export const TRANSCRIPTS_DIR = path.join('evals', 'transcripts');
const MAX_MESSAGES = 500;
const TENANT_PAGE = 100;

export function parseArguments(argv: string[]): ExportArguments {
  let conversationId: string | undefined;
  let tenantId: string | null = null;
  let out: string | null = null;
  let name: string | null = null;
  let force = false;

  const args = argv.filter((arg) => arg !== '--');
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    // `--option value` and `--option=value` both work
    const value = (option: string): string => {
      if (arg.startsWith(`${option}=`)) return arg.slice(option.length + 1);
      const next = args[++index];
      if (!next || next.startsWith('--')) throw new Error(`${option} needs a value`);
      return next;
    };
    if (arg === '--force') force = true;
    else if (arg === '--out' || arg.startsWith('--out=')) out = value('--out');
    else if (arg === '--name' || arg.startsWith('--name=')) name = value('--name');
    else if (arg === '--tenant' || arg.startsWith('--tenant=')) tenantId = value('--tenant');
    else if (arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}`);
    else if (conversationId === undefined) conversationId = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }

  if (!conversationId) throw new Error('Usage: pnpm evals:export-transcript -- <conversationId> [--tenant=<tenantId>] [--out evals/transcripts/<name>.json] [--name <name>] [--force]');
  if (!isUuid(conversationId)) throw new Error('the conversation id must be a UUID');
  if (tenantId !== null && !isUuid(tenantId)) throw new Error('--tenant must be a UUID');

  // The name is part of the file's identity (and of its validation); a hash keeps the conversation id out of the repository
  const derived = name ?? (out ? path.basename(out).replace(/\.json$/i, '') : `conversation-${createHash('sha256').update(conversationId).digest('hex').slice(0, 8)}`);
  if (!TRANSCRIPT_NAME.test(derived)) throw new Error(`"${derived}" is not a valid transcript name: use lower case letters, digits and hyphens`);
  const target = out ?? path.join(TRANSCRIPTS_DIR, `${derived}.json`);
  if (path.basename(target).replace(/\.json$/i, '') !== derived) throw new Error(`the file name (${path.basename(target)}) must match the transcript name (${derived}.json)`);
  return { conversationId, tenantId, out: target, name: derived, force };
}

async function findTenant(db: TenantDatabase, conversations: DrizzleConversationRepository, conversationId: string): Promise<string | null> {
  let after: string | null = null;
  for (;;) {
    const cursor: string | null = after;
    // Every tenant owns a store, and the system scope may read stores to list the tenants
    const tenantIds: string[] = await db.runAsSystem(async () =>
      (
        await db.tx
          .selectDistinct({ tenantId: schema.stores.tenantId })
          .from(schema.stores)
          .where(cursor ? gt(schema.stores.tenantId, cursor) : undefined)
          .orderBy(asc(schema.stores.tenantId))
          .limit(TENANT_PAGE)
      ).map((row) => row.tenantId),
    );
    if (tenantIds.length === 0) return null;
    for (const tenantId of tenantIds) {
      if (await db.run(tenantId, () => conversations.findById(conversationId))) return tenantId;
    }
    after = tenantIds[tenantIds.length - 1]!;
  }
}

async function main(): Promise<number> {
  const args = parseArguments(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  if (existsSync(args.out) && !args.force) throw new Error(`${args.out} already exists: choose another --out or pass --force to overwrite it`);

  const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    const db = new TenantDatabase(drizzle({ client: pool, schema }));
    const conversations = new DrizzleConversationRepository(db);
    const tenantId = args.tenantId ?? (await findTenant(db, conversations, args.conversationId));
    if (!tenantId) throw new Error('conversation not found (is DATABASE_URL the right database?)');

    const loaded = await db.run(tenantId, async () => {
      const conversation = await conversations.findById(args.conversationId);
      if (!conversation) return null;
      return { contactName: conversation.contactName, messages: await conversations.listMessages(args.conversationId, MAX_MESSAGES) };
    });
    if (!loaded) throw new Error('conversation not found in that tenant');

    const messages: StoredMessage[] = loaded.messages.map((message) => ({ sender: message.sender, body: message.body }));
    const { transcript, replaced, staffTookPart } = buildTranscript({ name: args.name, contactName: loaded.contactName, messages });
    const text = `${JSON.stringify(transcript, null, 2)}\n`;
    parseTranscript(text, args.out); // what is written must be what the replay accepts

    mkdirSync(path.dirname(args.out), { recursive: true });
    writeFileSync(args.out, text);
    console.log(`Wrote ${args.out}: ${transcript.turns.length} customer turn(s) from ${loaded.messages.length} message(s)${loaded.messages.length >= MAX_MESSAGES ? ` (the first ${MAX_MESSAGES} only)` : ''}.`);
    console.log(`Replaced (distinct values): ${JSON.stringify(replaced)}`);
    if (staffTookPart) console.log('A person took part in the original conversation; the replay has the agent answer every turn.');
    console.log('NEXT: read the file and remove anything that still identifies a person; fill in "description" and "expect"; only then commit it.');
    return 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'transcript export failed');
      process.exit(error instanceof TranscriptError ? 2 : 1);
    },
  );
}
