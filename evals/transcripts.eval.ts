import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkExpectations, parseTranscript, type Transcript } from '../src/cli/eval-transcript';
import { EVAL_MODEL, converseTurns, evalIt, evalSuite, product, twice, type ConversationOutcome } from './harness';

/**
 * Replays the transcripts of `evals/transcripts/*.json` (a customer's messages, anonymised) through the real agent and checks
 * what each one expects: tools called, tools never called, what the last reply says, who has the conversation, how many tool
 * calls it took. See "Evals" in the README for the format and for how to export a real conversation.
 */
const DIRECTORY = path.join(__dirname, 'transcripts');
const files = readdirSync(DIRECTORY).filter((file) => file.endsWith('.json')).sort();

function load(file: string): Transcript {
  return parseTranscript(readFileSync(path.join(DIRECTORY, file), 'utf8'), `evals/transcripts/${file}`);
}

/** Needs no model key: a malformed transcript fails here, with the file and the field. */
describe('eval transcripts: format', () => {
  it('has at least one transcript', () => assert.ok(files.length > 0, 'evals/transcripts is empty'));
  for (const file of files) it(`${file} is valid`, () => void load(file));
});

const catalogOf = (store: NonNullable<Transcript['store']>) =>
  store.catalog?.map((entry, index) => product(index + 1, entry.name, entry.brand, entry.priceCents, entry.description ?? ''));

const conversationDump = (out: ConversationOutcome) =>
  out.messages.map((message) => `${message.from === 'customer' ? 'cliente' : 'agente '}: ${message.text.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');

evalSuite(`Transcript replays (${EVAL_MODEL})`, () => {
  for (const file of files) {
    let transcript: Transcript;
    try {
      transcript = load(file);
    } catch {
      continue; // reported by the format test above
    }
    const { store } = transcript;
    evalIt(`${transcript.name}: ${transcript.description}`, () =>
      twice(async () => {
        const out = await converseTurns({
          turns: transcript.turns.map((turn) => turn.customer),
          instructions: store?.instructions,
          hasOrder: store?.hasOrder,
          contactName: store?.contactName,
          catalog: store ? catalogOf(store) : undefined,
        });
        const failures = checkExpectations(transcript.expect, { tools: out.calls.map((call) => call.name), finalText: out.last.text, status: out.status });
        assert.deepEqual(failures, [], `${failures.join('\n')}\n--- the conversation ---\n${conversationDump(out)}`);
      }),
    );
  }
});
