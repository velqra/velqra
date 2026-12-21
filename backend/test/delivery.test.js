const test = require('node:test');
const assert = require('node:assert/strict');
const { canDriverDeliverOrder, canDriverReceiveReturn } = require('../utils/delivery');

const driverId = 'driver-1';
const assignedOrder = { delivery_person_id: driverId, status: 'Shipped' };

test('only the assigned driver can mark a shipped order delivered', () => {
  assert.equal(canDriverDeliverOrder(assignedOrder, driverId), true);
  assert.equal(canDriverDeliverOrder(assignedOrder, 'driver-2'), false);
  assert.equal(canDriverDeliverOrder({ ...assignedOrder, status: 'Delivered' }, driverId), false);
  assert.equal(canDriverDeliverOrder({ ...assignedOrder, status: 'Pending' }, driverId), false);
});

test('drivers can receive only scheduled returns for their assigned orders', () => {
  assert.equal(
    canDriverReceiveReturn({ status: 'Pickup Scheduled' }, assignedOrder, driverId),
    true
  );
  assert.equal(
    canDriverReceiveReturn({ status: 'Pickup Scheduled' }, assignedOrder, 'driver-2'),
    false
  );
  assert.equal(
    canDriverReceiveReturn({ status: 'Refund Initiated' }, assignedOrder, driverId),
    false
  );
  assert.equal(
    canDriverReceiveReturn({ status: 'Refunded' }, assignedOrder, driverId),
    false
  );
});
