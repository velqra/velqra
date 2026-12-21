const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildStatusEmail,
  getOrderStatusEmailRecipient,
  sendStatusEmail
} = require('../utils/statusEmail');

test('builds safe customer email content for order and return milestones', () => {
  const orderEmail = buildStatusEmail({
    kind: 'order',
    status: 'Shipped',
    orderId: 'order-123456',
    recipientName: '<Customer>'
  });
  assert.equal(orderEmail.subject, 'Your order has shipped — VELQRA order #123456');
  assert.match(orderEmail.html, /&lt;Customer&gt;/);
  assert.match(orderEmail.text, /Your order is on its way/);
  assert.match(buildStatusEmail({
    kind: 'order',
    status: 'Payment Verified',
    orderId: 'order-123456'
  }).text, /payment has been confirmed/i);

  const returnEmail = buildStatusEmail({
    kind: 'return',
    status: 'Item Received',
    orderId: 'order-123456'
  });
  assert.match(returnEmail.subject, /Return item picked up/);
  assert.match(returnEmail.text, /picked up and marked as received/);
  assert.equal(buildStatusEmail({ kind: 'return', status: 'Unknown', orderId: 'x' }), null);
});

test('chooses a valid customer email when the account email is blank or invalid', () => {
  assert.equal(getOrderStatusEmailRecipient({
    user_email: '   ',
    delivery: { email: 'customer@gmail.com' }
  }), 'customer@gmail.com');
  assert.equal(getOrderStatusEmailRecipient({
    user_email: 'invalid-address',
    delivery: { email: ' customer@gmail.com ' }
  }), 'customer@gmail.com');
  assert.equal(getOrderStatusEmailRecipient({
    user_email: 'account@gmail.com',
    delivery: { email: 'customer@gmail.com' }
  }), 'account@gmail.com');
});

test('sends status emails through Resend without exposing provider response details', async () => {
  let request;
  const result = await sendStatusEmail({
    kind: 'order',
    status: 'Delivered',
    orderId: 'order-123456',
    recipient: 'customer@example.com',
    recipientName: 'Customer'
  }, {
    apiKey: 'test-key',
    from: 'orders@example.com',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200 };
    }
  });

  assert.equal(result.sent, true);
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.equal(request.options.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(JSON.parse(request.options.body).to, ['customer@example.com']);
  assert.match(JSON.parse(request.options.body).subject, /delivered/);
});

test('rejects provider failures and skips invalid recipients', async () => {
  await assert.rejects(() => sendStatusEmail({
    kind: 'order',
    status: 'Shipped',
    orderId: 'order-123456',
    recipient: 'customer@example.com'
  }, {
    apiKey: 'test-key',
    from: 'orders@example.com',
    fetchImpl: async () => ({ ok: false, status: 401 })
  }), /HTTP 401/);

  const skipped = await sendStatusEmail({
    kind: 'order',
    status: 'Shipped',
    orderId: 'order-123456',
    recipient: ''
  }, { apiKey: 'test-key', from: 'orders@example.com' });
  assert.deepEqual(skipped, { sent: false, reason: 'invalid_recipient' });
});
