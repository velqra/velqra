const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  createPayuCommandHash,
  createPayuRefundForm,
  createPayuRequestHash,
  createPayuResponseHash
} = require('../utils/payu');

const sha512 = value => crypto.createHash('sha512').update(value).digest('hex');

const transaction = {
  key: 'test-key',
  txnid: 'TX123',
  amount: '10.00',
  productinfo: 'Test Item',
  firstname: 'Ada',
  email: 'ada@example.com'
};

test('creates PayU general API hashes from key, command, transaction ID, and salt', () => {
  assert.equal(
    createPayuCommandHash({
      key: 'test-key',
      command: 'cancel_refund_transaction',
      var1: 'PAYU123',
      salt: 'test-salt'
    }),
    sha512('test-key|cancel_refund_transaction|PAYU123|test-salt')
  );
});

test('builds a PayU refund request with the verified PayU ID and a unique refund token', () => {
  const form = createPayuRefundForm({
    key: 'test-key',
    salt: 'test-salt',
    payuId: 'PAYU123',
    token: 'return-token-123',
    amount: 125.5,
    callbackUrl: 'https://api.example.com/api/payment/payu/refund-callback'
  });

  assert.equal(form.get('command'), 'cancel_refund_transaction');
  assert.equal(form.get('var1'), 'PAYU123');
  assert.equal(form.get('var2'), 'return-token-123');
  assert.equal(form.get('var3'), '125.50');
  assert.equal(form.get('var5'), 'https://api.example.com/api/payment/payu/refund-callback');
  assert.equal(form.get('hash'), sha512('test-key|cancel_refund_transaction|PAYU123|test-salt'));
});

test('rejects invalid PayU refund tokens and amounts', () => {
  const valid = {
    key: 'test-key',
    salt: 'test-salt',
    payuId: 'PAYU123',
    token: 'return-token-123',
    amount: 125.5,
    callbackUrl: 'https://api.example.com/api/payment/payu/refund-callback'
  };

  assert.throws(() => createPayuRefundForm({ ...valid, token: 'x'.repeat(24) }));
  assert.throws(() => createPayuRefundForm({ ...valid, amount: 0 }));
});

test('creates the PayU request hash with all empty UDF separators', () => {
  const hash = createPayuRequestHash({ ...transaction, salt: 'test-salt' });

  assert.equal(
    hash,
    sha512('test-key|TX123|10.00|Test Item|Ada|ada@example.com|||||||||||test-salt')
  );
});

test('creates the PayU response hash with all empty UDF values', () => {
  const hash = createPayuResponseHash({
    ...transaction,
    status: 'success'
  }, 'test-salt');

  assert.equal(
    hash,
    sha512('test-salt|success|||||||||||ada@example.com|Ada|Test Item|10.00|TX123|test-key')
  );
});

test('includes PayU additional charges before the salt in response hashes', () => {
  const hash = createPayuResponseHash({
    ...transaction,
    additionalCharges: '2.00',
    status: 'success'
  }, 'test-salt');

  assert.equal(
    hash,
    sha512('2.00|test-salt|success|||||||||||ada@example.com|Ada|Test Item|10.00|TX123|test-key')
  );
});
