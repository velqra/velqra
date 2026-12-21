const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isAdminShiprocketRetryCandidate,
  isAutoShiprocketSyncCandidate
} = require('../utils/fulfillmentSync');

test('automatically syncs active COD and verified online orders with no Shiprocket order', () => {
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Pending',
    shiprocket_status: 'not_created'
  }), true);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'online',
    status: 'Payment Verified',
    shiprocket_status: 'not_configured'
  }, true), true);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Pending',
    shiprocket_status: null
  }), true);
});

test('does not auto-create shipments for unverified or completed orders', () => {
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'online',
    status: 'Payment Verification Pending',
    shiprocket_status: 'not_created'
  }), false);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'online',
    status: 'Payment Verified',
    shiprocket_status: 'not_created'
  }), false);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Delivered',
    shiprocket_status: 'not_created'
  }), false);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'created'
  }), false);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'failed'
  }), false);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'failed',
    shiprocket_next_retry_at: '2026-12-07T12:00:00.000Z'
  }, false, Date.parse('2026-12-07T12:01:00.000Z')), true);
  assert.equal(isAutoShiprocketSyncCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'failed',
    shiprocket_next_retry_at: '2026-12-07T12:02:00.000Z'
  }, false, Date.parse('2026-12-07T12:01:00.000Z')), false);
});

test('allows manual retry only for active and payment-eligible orders', () => {
  assert.equal(isAdminShiprocketRetryCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'failed'
  }), true);
  assert.equal(isAdminShiprocketRetryCandidate({
    payment_method: 'online',
    status: 'Confirmed',
    shiprocket_status: 'failed'
  }, true), true);
  assert.equal(isAdminShiprocketRetryCandidate({
    payment_method: 'cod',
    status: 'Delivered',
    shiprocket_status: 'failed'
  }), false);
  assert.equal(isAdminShiprocketRetryCandidate({
    payment_method: 'online',
    status: 'Confirmed',
    shiprocket_status: 'failed'
  }), false);
  assert.equal(isAdminShiprocketRetryCandidate({
    payment_method: 'cod',
    status: 'Confirmed',
    shiprocket_status: 'created',
    shiprocket_shipment_id: '654',
    shiprocket_awb: null
  }), true);
});
