const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateReturnRefund } = require('../utils/returnRefund');

test('deducts one return delivery fee and 2% of each online return line', () => {
  assert.deepEqual(calculateReturnRefund([
    { price: 299, qty: 1 },
    { price: 100, qty: 2 }
  ], 'online'), {
    refundSubtotal: 499,
    returnShippingFee: 30,
    paymentProcessingFee: 9.98,
    refundAmount: 459.02
  });
});

test('deducts only one return delivery fee for COD', () => {
  assert.deepEqual(calculateReturnRefund([
    { price: 299, qty: 1 }
  ], 'cod'), {
    refundSubtotal: 299,
    returnShippingFee: 30,
    paymentProcessingFee: 0,
    refundAmount: 269
  });
});

test('rounds PayU fees to paise and rejects invalid return item values', () => {
  assert.equal(calculateReturnRefund([{ price: 10.25, qty: 1 }], 'online').paymentProcessingFee, 0.21);
  assert.throws(
    () => calculateReturnRefund([{ price: 20, qty: 0 }], 'cod'),
    /invalid price or quantity/
  );
});

test('identifies return requests whose deductions leave no positive refund', () => {
  assert.equal(calculateReturnRefund([{ price: 30, qty: 1 }], 'cod').refundAmount, 0);
  assert.ok(calculateReturnRefund([{ price: 20, qty: 1 }], 'online').refundAmount < 0);
});
