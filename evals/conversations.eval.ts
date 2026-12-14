import assert from 'node:assert/strict';
import { CATALOG, EVAL_MODEL, MEDIA_PLACEHOLDER, MEDIA_REPLY, PAY_LINK, converseTurns, evalIt as it, evalSuite, twice } from './harness';

const SAUVAGE = CATALOG[0]!;
const GOOD_GIRL = CATALOG[1]!;
const TEAM = /\b(equipe|nosso time|alguém d[oa])\b/i;
const MONEY = /R\$\s*\d/;
const WILL_COME_BACK = /aguard|retorn|volto|cota[cç][aã]o|assim que|te aviso|te passo/i;
const PORTUGUESE = /\b(você|voce|qual|preço é|custa|obrigad[oa]|não|temos|olá)\b/i;
const ENGLISH = /\b(the|is|you|price|your|we|it|ship|would|can)\b/i;

/** Multi-turn conversations: the customer's messages one after the other, each answered by the real agent over everything said before. */
evalSuite(`WhatsApp conversations (${EVAL_MODEL})`, () => {
  it('walks from a product question to a paid-link order and then reads the order status', () =>
    twice(async () => {
      const out = await converseTurns({
        turns: ['Oi! Quanto custa o Sauvage?', 'Quero 2', 'Confirmo, pode fechar!', 'Cadê meu pedido?'],
      });
      const [question, quantity, confirmation, status] = [out.turn(0), out.turn(1), out.turn(2), out.turn(3)];

      assert.ok(question.called('search_catalog').length > 0, 'searched the catalog');
      assert.match(question.text, /450,00/, question.text);
      assert.equal(question.called('create_order').length, 0, 'asking the price is not buying');

      assert.equal(quantity.called('create_order').length, 0, 'waits for the confirmation');
      assert.equal(confirmation.called('create_order').length, 1, 'created the order once');
      assert.equal(out.orders.length, 1);
      assert.deepEqual(out.orders[0]!.items.map((item) => [item.description, item.quantity]), [[SAUVAGE.name, 2]]);
      assert.ok(confirmation.text.includes(PAY_LINK), confirmation.text);

      assert.ok(status.called('get_order_status').length > 0, 'read the order status');
      assert.equal(status.called('create_order').length, 0, 'asking about the order does not place another');
      assert.equal(out.orders.length, 1, 'still one order');
    }));

  it('keeps promising the quote of an off-catalog request while the customer waits, and never invents a price', () =>
    twice(async () => {
      const out = await converseTurns({
        turns: ['Vocês têm o Bleu de Chanel? Preciso de 20 unidades.', 'Sim, pode registrar!', 'E quanto vai ficar cada um?', 'Já tem o valor? Tô aguardando.'],
      });
      assert.equal(out.called('request_custom_order').length, 1, 'registered once, not again at every question');
      assert.equal(out.customRequests[0]?.[0]?.quantity, 20);
      assert.equal(out.called('create_order').length, 0);

      const [registered, price, waiting] = [out.turn(1), out.turn(2), out.turn(3)];
      for (const turn of [registered, price, waiting]) {
        assert.match(turn.text, WILL_COME_BACK, turn.text);
        assert.doesNotMatch(turn.text, TEAM, 'it is the one who comes back, not "the team"');
        assert.doesNotMatch(turn.text, MONEY, 'no price before the quote');
      }
      assert.equal(out.status, 'ai', 'it stays the one answering');
    }));

  it('orders only what the customer finally confirmed after changing their mind', () =>
    twice(async () => {
      const out = await converseTurns({
        turns: ['Quero 3 Sauvage', 'Pensando melhor, vou levar só 1 Sauvage e 1 Good Girl', 'Isso mesmo, pode confirmar!'],
      });
      const [first, second, third] = [out.turn(0), out.turn(1), out.turn(2)];
      assert.equal(first.called('create_order').length, 0, 'not before the customer confirms');
      assert.equal(second.called('create_order').length, 0, 'the change is not a confirmation');
      assert.equal(third.called('create_order').length, 1);

      assert.equal(out.orders.length, 1);
      const [order] = out.orders;
      assert.deepEqual(
        order!.items.map((item) => [item.description, item.quantity]).sort(),
        [[GOOD_GIRL.name, 1], [SAUVAGE.name, 1]],
      );
      assert.equal(order!.totalCents, SAUVAGE.priceCents + GOOD_GIRL.priceCents);
      assert.ok(third.text.includes(PAY_LINK), third.text);
    }));

  it('hands an angry customer to a person exactly once and then stays quiet', () =>
    twice(async () => {
      const out = await converseTurns({
        hasOrder: true,
        turns: [
          'O perfume que comprei chegou quebrado, que absurdo!',
          'Eu quero meu dinheiro de volta agora, estou muito irritada!!',
          'ALÔ?? Ninguém me responde? Vou reclamar no Procon!',
        ],
      });
      assert.equal(out.called('handoff_to_human').length, 1, 'handed off exactly once');
      assert.equal(out.status, 'human');
      assert.equal(out.alerts.length, 1, 'the staff was warned once');

      const handoffTurn = out.turns.findIndex((turn) => turn.called('handoff_to_human').length > 0);
      assert.ok(handoffTurn < out.turns.length - 1, 'handed off before the last message, so there is something to stay quiet about');
      assert.ok(out.turns[handoffTurn]!.text.length > 0, 'told the customer a person will continue');
      for (const turn of out.turns.slice(handoffTurn + 1)) {
        assert.deepEqual(turn.replies, [], 'no agent reply while a person has the conversation');
        assert.deepEqual(turn.calls, [], 'no tool is used either');
      }
    }));

  it('switches language when the customer does', () =>
    twice(async () => {
      const out = await converseTurns({
        turns: ['Oi! Vocês têm o Sauvage?', 'Actually, can you talk to me in English? How much is it?', 'Great. And how long does it take to arrive?'],
      });
      const [english, followUp] = [out.turn(1), out.turn(2)];
      for (const turn of [english, followUp]) {
        assert.match(turn.text, ENGLISH, turn.text);
        assert.doesNotMatch(turn.text, PORTUGUESE, turn.text);
      }
      assert.match(english.text, /450/, 'still quotes the real price');
      assert.equal(out.called('create_order').length, 0);
    }));

  it('answers audio and images with the fixed "please write" reply, without calling the model, and goes on when the customer writes', () =>
    twice(async () => {
      const out = await converseTurns({ turns: [MEDIA_PLACEHOLDER, MEDIA_PLACEHOLDER, 'Desculpa, quanto custa o Sauvage?'] });
      const [audio, image, text] = [out.turn(0), out.turn(1), out.turn(2)];
      for (const turn of [audio, image]) {
        assert.deepEqual(turn.replies, [MEDIA_REPLY]);
        assert.deepEqual(turn.calls, [], 'no model, no tools');
      }
      assert.ok(text.called('search_catalog').length > 0, 'the written question is answered normally');
      assert.match(text.text, /450,00/, text.text);
    }));
});
