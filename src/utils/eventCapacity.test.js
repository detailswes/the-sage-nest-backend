const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldReopenAfterCancellation: reopen } = require('./eventCapacity');

test('a full event (auto-closed) reopens when one booking is cancelled', () => {
  assert.equal(reopen({ isActive: false, capacity: 5, stillBookedCount: 4 }), true);
});
test('an event the expert switched off by hand stays off', () => {
  assert.equal(reopen({ isActive: false, capacity: 5, stillBookedCount: 2 }), false);
  assert.equal(reopen({ isActive: false, capacity: 5, stillBookedCount: 0 }), false);
});
test('an already-active event is left alone', () => {
  assert.equal(reopen({ isActive: true, capacity: 5, stillBookedCount: 4 }), false);
});
test('events without a capacity never reopen', () => {
  assert.equal(reopen({ isActive: false, capacity: null, stillBookedCount: 0 }), false);
});
