import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { TranscriptError, buildTranscript, checkExpectations, customerTurns, parseTranscript } from './eval-transcript';
import { parseArguments } from './export-transcript';

const valid = {
  name: 'refund',
  description: 'refund complaint',
  turns: [{ customer: 'Quero meu dinheiro de volta' }],
  expect: { toolsCalled: ['handoff_to_human'], finalTextMatches: ['pessoa|atendente'], status: 'human', maxToolCalls: 3 },
};
const parse = (value: unknown, file = 'evals/transcripts/refund.json') => parseTranscript(JSON.stringify(value), file);

describe('eval transcript format', () => {
  it('accepts a valid transcript and the ones that ship with the repository', () => {
    assert.equal(parse(valid).name, 'refund');
    const directory = path.join(__dirname, '..', '..', 'evals', 'transcripts');
    for (const file of readdirSync(directory).filter((name) => name.endsWith('.json'))) parseTranscript(readFileSync(path.join(directory, file), 'utf8'), file);
  });

  it('explains what is wrong, with the file and the field', () => {
    assert.throws(() => parseTranscript('{nope', 'a.json'), /a\.json: not valid JSON/);
    assert.throws(() => parse({ ...valid, turns: [] }), /refund\.json: invalid transcript[\s\S]*turns: /);
    assert.throws(() => parse({ ...valid, expect: { toolsCalled: ['fly_to_moon'] } }), /expect\.toolsCalled\.0: is not a tool of the agent/);
    assert.throws(() => parse({ ...valid, expect: { finalTextMatches: ['(unclosed'] } }), /expect\.finalTextMatches\.0: is not a valid regular expression/);
    assert.throws(() => parse({ ...valid, expect: { status: 'closed' } }), /expect\.status/);
    assert.throws(() => parse({ ...valid, extra: 1 }), TranscriptError);
    assert.throws(() => parse(valid, 'evals/transcripts/other.json'), /"name" is "refund" but the file is called "other\.json"/);
  });

  it('checks the expectations over what the replay did', () => {
    const expectations = parse(valid).expect;
    const ok = { tools: ['search_catalog', 'handoff_to_human'], finalText: 'Um atendente vai continuar com você', status: 'human' as const };
    assert.deepEqual(checkExpectations(expectations, ok), []);
    const failures = checkExpectations(expectations, { tools: ['a', 'b', 'c', 'd'], finalText: 'Claro!', status: 'ai' });
    assert.equal(failures.length, 4);
    assert.match(failures.join('\n'), /call handoff_to_human[\s\S]*match \/pessoa\|atendente\/[\s\S]*end as "human"[\s\S]*at most 3 tool calls/);
    assert.deepEqual(checkExpectations({ toolsNotCalled: ['create_order'], finalTextNotMatches: ['R\\$\\s*\\d'] }, { tools: ['create_order'], finalText: 'R$ 10', status: 'ai' }).length, 2);
  });
});

describe('transcript export', () => {
  const message = (sender: 'contact' | 'agent' | 'staff', body: string) => ({ sender, body });

  it('keeps the customer side only, merging messages written in a row', () => {
    assert.deepEqual(
      customerTurns([message('contact', 'Oi'), message('contact', 'Tem Sauvage?'), message('agent', 'Tenho sim'), message('contact', ' Quero 2 '), message('staff', 'ok'), message('contact', '')]),
      ['Oi\nTem Sauvage?', 'Quero 2'],
    );
  });

  it('anonymises, scrubs and leaves a skeleton the replay accepts', () => {
    const { transcript, replaced, staffTookPart } = buildTranscript({
      name: 'conversation-1',
      contactName: 'Joana Prado',
      messages: [
        message('contact', 'Oi, aqui é a Joana, zap (45) 99999-0000, joana@exemplo.com'),
        message('agent', 'Olá Joana! Como posso ajudar?'),
        message('contact', 'Meu pedido A1B2C3D4 não chegou. Token abcdefghijklmnopqrstuvwxyz0123456789ABCD'),
        message('staff', 'Já verifico'),
      ],
    });
    const text = JSON.stringify(transcript);
    for (const personal of ['Joana', '99999', 'exemplo.com', 'A1B2C3D4', 'abcdefghijklmnopqrstuvwxyz']) assert.ok(!text.includes(personal), personal);
    assert.deepEqual(transcript.turns.map((turn) => turn.customer.slice(0, 21)), ['Oi, aqui é a [NOME_1]', 'Meu pedido [PEDIDO_1]']);
    assert.deepEqual(replaced, { EMAIL: 1, PEDIDO: 1, TELEFONE: 1, NOME: 1 });
    assert.equal(staffTookPart, true);
    parse(transcript, 'evals/transcripts/conversation-1.json');
    assert.throws(() => buildTranscript({ name: 'x', contactName: null, messages: [message('agent', 'oi')] }), /no customer messages/);
  });

  it('parses the command line', () => {
    const id = '00000000-0000-4000-8000-000000000005';
    const tenant = '00000000-0000-4000-8000-000000000001';
    const defaults = parseArguments(['--', id]);
    assert.match(defaults.name, /^conversation-[0-9a-f]{8}$/);
    assert.equal(defaults.out, path.join('evals', 'transcripts', `${defaults.name}.json`));
    assert.ok(!defaults.out.includes(id), 'the conversation id does not end up in the repository');
    assert.deepEqual(parseArguments([id, '--out', 'evals/transcripts/refund-case.json', `--tenant=${tenant}`, '--force']), {
      conversationId: id,
      tenantId: tenant,
      out: 'evals/transcripts/refund-case.json',
      name: 'refund-case',
      force: true,
    });
    assert.throws(() => parseArguments([]), /Usage/);
    assert.throws(() => parseArguments(['abc']), /UUID/);
    assert.throws(() => parseArguments([id, '--out']), /needs a value/);
    assert.throws(() => parseArguments([id, '--out', 'Bad Name.json']), /not a valid transcript name/);
    assert.throws(() => parseArguments([id, '--name', 'a', '--out', 'b.json']), /must match/);
    assert.throws(() => parseArguments([id, '--nope']), /Unknown argument/);
  });
});
