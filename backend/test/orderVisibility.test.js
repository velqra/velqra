const test = require('node:test');
const assert = require('node:assert/strict');
const { isAdminOrderVisible } = require('../utils/orderVisibility');

test('shows COD orders created after customer OTP confirmation', () => {
  assert.equal(isAdminOrderVisible({
    payment_method: 'cod',
    status: 'Confirmed',
    status_history: [{ status: 'Confirmed', updatedBy: 'Customer OTP' }]
  }), true);
  assert.equal(isAdminOrderVisible({
    payment_method: 'cod',
    status: 'Pending',
    status_history: [{ status: 'Pending', updatedBy: 'System' }]
  }), false);
});

test('hides online orders until PayU confirms payment', () => {
  assert.equal(isAdminOrderVisible({
    payment_method: 'online',
    status: 'Payment Verification Pending',
    status_history: []
  }), false);
  assert.equal(isAdminOrderVisible({
    payment_method: 'online',
    status: 'Payment Failed',
    status_history: [{ status: 'Payment Failed', updatedBy: 'PayU' }]
  }), false);
});

test('shows a paid online order through later status changes', () => {
  assert.equal(isAdminOrderVisible({
    payment_method: 'online',
    status: 'Confirmed',
    status_history: [
      { status: 'Payment Verified', updatedBy: 'PayU' },
      { status: 'Confirmed', updatedBy: 'PayU' }
    ]
  }), true);
  assert.equal(isAdminOrderVisible({
    payment_method: 'online',
    status: 'Cancelled',
    status_history: [{ status: 'Payment Verified', updatedBy: 'PayU' }]
  }), true);
});
