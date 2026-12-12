import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ACCENTED, UNACCENTED, foldText } from './product-catalog-sql';

describe('brand folding', () => {
  it('maps every accented letter to one plain letter', () => {
    assert.equal([...ACCENTED].length, [...UNACCENTED].length);
    assert.match(UNACCENTED, /^[A-Za-z]+$/);
  });

  it('ignores case and accents', () => {
    assert.equal(foldText('Lancôme'), 'lancome');
    assert.equal(foldText('LANCÔME'), foldText('lancome'));
    assert.equal(foldText('Água de Cheiro'), 'agua de cheiro');
    assert.equal(foldText('Dior'), 'dior');
  });

  it('is the expression the brand index of migration 0006 was built on', () => {
    const migration = readFileSync(join(__dirname, 'migrations', '0006_brand_accents.sql'), 'utf8');
    assert.ok(migration.includes(`lower(translate(brand, '${ACCENTED}', '${UNACCENTED}'))`));
  });
});
