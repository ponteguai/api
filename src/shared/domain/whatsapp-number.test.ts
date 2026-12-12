import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toWhatsappNumber } from './whatsapp-number';

describe('toWhatsappNumber', () => {
  it('adds Brazil\'s country code to an area code plus number, however it is written', () => {
    for (const raw of ['45999990000', '(45) 99999-0000', '045 99999-0000', ' 45 9999-0000 ']) {
      assert.match(toWhatsappNumber(raw) ?? '', /^55\d{10,11}$/, raw);
    }
    assert.equal(toWhatsappNumber('(45) 99999-0000'), '5545999990000');
    assert.equal(toWhatsappNumber('45 3333-4444'), '554533334444');
  });

  it('keeps a number that already has its country code, and any international one written with +', () => {
    assert.equal(toWhatsappNumber('5545999990000'), '5545999990000');
    assert.equal(toWhatsappNumber('+55 45 99999-0000'), '5545999990000');
    assert.equal(toWhatsappNumber('+595 981 123456'), '595981123456');
    assert.equal(toWhatsappNumber('0055 45 99999-0000'), '5545999990000');
  });

  it('refuses what is not a usable number', () => {
    for (const raw of [null, undefined, '', 'abc', '99999-0000', '12345', '+123', '1'.repeat(16)]) {
      assert.equal(toWhatsappNumber(raw), null, String(raw));
    }
  });
});
