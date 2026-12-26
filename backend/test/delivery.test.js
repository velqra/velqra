const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isDeliveryAssignableOrder,
  canDriverDeliverOrder,
  canDriverReceiveReturn
} = require('../utils/delivery');

const driverId = 'driver-1';
const assignedOrder = { delivery_person_id: driverId, status: 'Shipped' };

test('only the assigned driver can mark a shipped order delivered', () => {
  assert.equal(canDriverDeliverOrder(assignedOrder, driverId), true);
  assert.equal(canDriverDeliverOrder(assignedOrder, 'driver-2'), false);
  assert.equal(canDriverDeliverOrder({ ...assignedOrder, status: 'Delivered' }, driverId), false);
  assert.equal(canDriverDeliverOrder({ ...assignedOrder, status: 'Pending' }, driverId), false);
  assert.equal(canDriverDeliverOrder({ ...assignedOrder, status: 'Pending' }, driverId), false);
});

test('allows COD and verified online orders to be assigned before shipment', () => {
  assert.equal(isDeliveryAssignableOrder({ status: 'Pending', payment_method: 'cod' }), true);
  assert.equal(isDeliveryAssignableOrder({ status: 'Payment Verified', payment_method: 'online' }, true), true);
  assert.equal(isDeliveryAssignableOrder({ status: 'Payment Verified', payment_method: 'online' }, false), false);
  assert.equal(isDeliveryAssignableOrder({ status: 'Payment Verification Pending', payment_method: 'online' }, true), false);
  assert.equal(isDeliveryAssignableOrder({ status: 'Cancelled', payment_method: 'cod' }), false);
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
