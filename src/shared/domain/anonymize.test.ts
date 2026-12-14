import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  Placeholders,
  anonymizeTexts,
  introducedNames,
  isValidCpf,
  maskDocuments,
  maskEmails,
  maskIdentifiers,
  maskNames,
  maskPhones,
  maskPostalCodes,
  maskUrls,
} from './anonymize';

const mask = (fn: (text: string, placeholders: Placeholders) => string, text: string) => fn(text, new Placeholders());

describe('anonymize', () => {
  it('replaces phones however they are written, with one placeholder per number', () => {
    const placeholders = new Placeholders();
    const out = maskPhones('Meu zap é (45) 99999-0000, ou +55 45 99999 0000, ou 45999990000. O da minha irmã: 4535231234', placeholders);
    assert.equal(out, 'Meu zap é [TELEFONE_1], ou [TELEFONE_1], ou [TELEFONE_1]. O da minha irmã: [TELEFONE_2]');
    assert.equal(mask(maskPhones, 'Liga 99999-0000 depois'), 'Liga [TELEFONE_1] depois');
    assert.equal(mask(maskPhones, 'call +1 415 555 0132 please'), 'call [TELEFONE_1] please');
  });

  it('does not touch quantities, prices or years', () => {
    const text = 'Quero 20 unidades do Sauvage a R$ 450,00 (total R$ 9.000,00), pedido de 2030 e 1234 itens';
    assert.equal(anonymizeTexts([text]).texts[0], text);
  });

  it('replaces e-mails, case-insensitively and keeping the sentence', () => {
    const placeholders = new Placeholders();
    assert.equal(maskEmails('Manda para Maria.Silva@Gmail.com, ou maria.silva@gmail.com.', placeholders), 'Manda para [EMAIL_1], ou [EMAIL_1].');
  });

  it('replaces CPF and CNPJ, formatted or bare, but leaves a phone that is not a valid CPF', () => {
    assert.equal(isValidCpf('529.982.247-25'), true);
    assert.equal(isValidCpf('111.111.111-11'), false);
    assert.equal(mask(maskDocuments, 'CPF 529.982.247-25 e 52998224725'), 'CPF [DOCUMENTO_1] e [DOCUMENTO_1]');
    assert.equal(mask(maskDocuments, 'cnpj: 11.222.333/0001-81 / 11222333000181'), 'cnpj: [DOCUMENTO_1] / [DOCUMENTO_1]');
    assert.equal(mask(maskDocuments, 'cpf 123.456.789-00'), 'cpf [DOCUMENTO_1]', 'after the word CPF whatever number is replaced');
    assert.equal(mask(maskDocuments, 'meu zap 45999990000'), 'meu zap 45999990000');
  });

  it('replaces CEPs', () => {
    assert.equal(mask(maskPostalCodes, 'Moro no CEP 85851-000 e também 85851000?'), 'Moro no CEP [CEP_1] e também 85851000?');
    assert.equal(mask(maskPostalCodes, 'cep: 85851000'), 'CEP: [CEP_1]');
  });

  it('replaces URLs (with and without scheme) but keeps the closing punctuation', () => {
    const placeholders = new Placeholders();
    const out = maskUrls('Veja https://pay.pagar.me/checkout/abc123?token=xyz, www.minhaloja.com.br. E instagram.com/maria.silva!', placeholders);
    assert.equal(out, 'Veja [URL_1], [URL_2]. E [URL_3]!');
  });

  it('replaces order references, tracking codes and ids', () => {
    assert.equal(mask(maskIdentifiers, 'Meu pedido A1B2C3D4 e o código BR123456789BR'), 'Meu pedido [PEDIDO_1] e o código [PEDIDO_2]');
    assert.equal(mask(maskIdentifiers, 'ref #a1b2c3d4'), 'ref #[PEDIDO_1]');
    assert.equal(mask(maskIdentifiers, 'id 00000000-0000-4000-8000-000000000005'), 'id [PEDIDO_1]');
    assert.equal(mask(maskIdentifiers, 'pedido pendente, código promocional'), 'pedido pendente, código promocional');
  });

  it('replaces the contact name and names it introduced, ignoring accents and case, without breaking other words', () => {
    assert.deepEqual(introducedNames('Oi, meu nome é João Pereira da Silva e sou a Ana. Sou o dono'), ['João Pereira da Silva', 'Ana']);
    const placeholders = new Placeholders();
    assert.equal(
      maskNames('Oi, aqui é a JOAO pereira. Joao quer comprar com a Mariana; mariano não', ['João Pereira', 'Mariana'], placeholders),
      'Oi, aqui é a [NOME_1]. [NOME_1] quer comprar com a [NOME_2]; mariano não',
    );
    assert.equal(maskNames('Oi Zé', ['Zé'], new Placeholders()), 'Oi Zé', 'names shorter than 3 letters are left alone');
  });

  it('runs the whole pipeline with placeholders shared across the turns of a conversation', () => {
    const { texts, replaced } = anonymizeTexts(
      [
        'Oi, sou a Carla Souza, meu zap é (45) 98888-7777 e o e-mail carla@exemplo.com.br',
        'CPF 529.982.247-25, CEP 85851-000. Carla de novo, 45988887777',
        'Cadê o pedido A1B2C3D4? Mando foto em https://wa.me/5545988887777',
      ],
      { contactName: 'Carla S.' },
    );
    assert.deepEqual(texts, [
      'Oi, sou a [NOME_1], meu zap é [TELEFONE_1] e o e-mail [EMAIL_1]',
      'CPF [DOCUMENTO_1], CEP [CEP_1]. [NOME_1] de novo, [TELEFONE_1]',
      'Cadê o pedido [PEDIDO_1]? Mando foto em [URL_1]',
    ]);
    assert.deepEqual(replaced, { EMAIL: 1, URL: 1, DOCUMENTO: 1, PEDIDO: 1, CEP: 1, TELEFONE: 1, NOME: 1 });
    const joined = texts.join(' ');
    for (const secret of ['Carla', 'Souza', '98888', '529.982', 'exemplo.com', 'A1B2C3D4', '85851']) assert.ok(!joined.includes(secret), secret);
  });
});
