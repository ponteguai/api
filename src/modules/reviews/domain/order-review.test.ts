import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError } from '../../../shared/domain/errors';
import { MAX_REVIEW_COMMENT, canReviewOrder, orderIdFromReviewCode, parseComment, parseRating, reviewCodeFor, summarizeRatings } from './order-review';

const KEY = Buffer.alloc(32, 7);
const ORDER = '3f2a9c10-1d2b-4c3d-8e9f-0a1b2c3d4e5f';

describe('parseRating', () => {
  it('accepts whole numbers from 1 to 5 and nothing else', () => {
    for (const rating of [1, 2, 3, 4, 5]) assert.equal(parseRating(rating), rating);
    for (const bad of [0, 6, -1, 3.5, '4', null, undefined, NaN, Infinity]) assert.throws(() => parseRating(bad), ValidationError, String(bad));
  });
});

describe('parseComment', () => {
  it('is blank for no comment and trims, normalizes line breaks and drops control characters', () => {
    for (const blank of [undefined, null, '', '   \n  ']) assert.equal(parseComment(blank), null);
    assert.equal(parseComment('  Chegou rápido!  '), 'Chegou rápido!');
    assert.equal(parseComment('a\r\nb\u0000\u0007c'), 'a\nbc');
    assert.equal(parseComment('a\n\n\n\n\nb'), 'a\n\nb');
  });

  it('refuses what is not text and what is too long', () => {
    assert.throws(() => parseComment(5), ValidationError);
    assert.equal(parseComment('x'.repeat(MAX_REVIEW_COMMENT))?.length, MAX_REVIEW_COMMENT);
    assert.throws(() => parseComment('x'.repeat(MAX_REVIEW_COMMENT + 1)), ValidationError);
  });
});

describe('canReviewOrder', () => {
  it('needs a delivered shipment or a completed order, and never a cancelled one', () => {
    assert.equal(canReviewOrder({ status: 'paid', shipments: [{ status: 'posted' }] }), false);
    assert.equal(canReviewOrder({ status: 'paid', shipments: [] }), false);
    assert.equal(canReviewOrder({ status: 'in_fulfillment', shipments: [{ status: 'posted' }, { status: 'delivered' }] }), true);
    assert.equal(canReviewOrder({ status: 'completed', shipments: [] }), true);
    assert.equal(canReviewOrder({ status: 'cancelled', shipments: [{ status: 'delivered' }] }), false);
  });
});

describe('review codes', () => {
  it('round-trips the order id and is the same code every time', () => {
    const code = reviewCodeFor(ORDER, KEY);
    assert.match(code, new RegExp(`^${ORDER}\\.[A-Za-z0-9_-]{22}$`));
    assert.equal(reviewCodeFor(ORDER, KEY), code);
    assert.equal(orderIdFromReviewCode(code, KEY), ORDER);
  });

  it('refuses a tampered signature, another key, another order and malformed input', () => {
    const code = reviewCodeFor(ORDER, KEY);
    const [id, signature] = code.split('.') as [string, string];
    assert.equal(orderIdFromReviewCode(`${id}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`, KEY), null);
    assert.equal(orderIdFromReviewCode(code, Buffer.alloc(32, 8)), null);
    assert.equal(orderIdFromReviewCode(`00000000-0000-4000-8000-000000000000.${signature}`, KEY), null);
    for (const bad of [undefined, null, 5, '', 'nope', `${id}`, `${id}.`, `${code}.x`, `not-a-uuid.${signature}`, 'x'.repeat(200)]) assert.equal(orderIdFromReviewCode(bad, KEY), null, String(bad));
  });
});

describe('summarizeRatings', () => {
  it('counts per star and averages with one decimal', () => {
    assert.deepEqual(summarizeRatings([5, 5, 4, 1]), { count: 4, average: 3.8, distribution: { '1': 1, '2': 0, '3': 0, '4': 1, '5': 2 } });
    assert.deepEqual(summarizeRatings([]), { count: 0, average: null, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } });
  });
});
