import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { eventForShipmentStatus, formatCalendarDate, pathTowards } from './shipment-events';

describe('shipment events', () => {
  it('maps statuses to buyer-facing events', () => {
    assert.equal(eventForShipmentStatus('posted'), 'shipped');
    assert.equal(eventForShipmentStatus('in_transit'), 'shipped');
    assert.equal(eventForShipmentStatus('delivered'), 'delivered');
    assert.equal(eventForShipmentStatus('failed'), 'problem');
    assert.equal(eventForShipmentStatus('pending'), null);
    assert.equal(eventForShipmentStatus('cancelled'), null);
  });

  it('formats calendar dates for people', () => {
    assert.equal(formatCalendarDate('2026-03-09'), '09/03/2026');
    assert.equal(formatCalendarDate(null), null);
    assert.equal(formatCalendarDate('garbage'), null);
  });

  it('moves a shipment forward along its state machine and never backwards', () => {
    assert.deepEqual(pathTowards('pending', 'in_transit'), ['posted', 'in_transit']);
    assert.deepEqual(pathTowards('pending', 'delivered'), ['posted', 'delivered']);
    assert.deepEqual(pathTowards('posted', 'in_transit'), ['in_transit']);
    assert.deepEqual(pathTowards('in_transit', 'delivered'), ['delivered']);
    assert.deepEqual(pathTowards('in_transit', 'failed'), ['failed']);
    assert.deepEqual(pathTowards('failed', 'in_transit'), ['in_transit']);
    assert.deepEqual(pathTowards('failed', 'delivered'), ['in_transit', 'delivered']);
    // regressions, repeats and terminal states
    assert.deepEqual(pathTowards('in_transit', 'posted'), []);
    assert.deepEqual(pathTowards('in_transit', 'in_transit'), []);
    assert.deepEqual(pathTowards('delivered', 'in_transit'), []);
    assert.deepEqual(pathTowards('delivered', 'failed'), []);
    assert.deepEqual(pathTowards('cancelled', 'delivered'), []);
    assert.deepEqual(pathTowards('posted', 'pending'), []);
    assert.deepEqual(pathTowards('posted', null), []);
  });
});
