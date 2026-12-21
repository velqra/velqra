const crypto = require('crypto');

const sha512 = value => crypto.createHash('sha512').update(value).digest('hex');

const createPayuCommandHash = ({ key, command, var1, salt }) =>
  sha512([key, command, var1, salt].join('|'));

const createPayuRefundForm = ({ key, salt, payuId, token, amount, callbackUrl }) => {
  const parsedAmount = Number(amount);
  if (!key || !salt || !payuId || !callbackUrl ||
      typeof token !== 'string' || token.length === 0 || token.length > 23 ||
      !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new Error('Invalid PayU refund request');
  }

  const command = 'cancel_refund_transaction';
  return new URLSearchParams({
    key,
    command,
    var1: String(payuId),
    var2: token,
    var3: parsedAmount.toFixed(2),
    var5: callbackUrl,
    hash: createPayuCommandHash({ key, command, var1: String(payuId), salt })
  });
};

const createPayuRequestHash = ({
  key,
  txnid,
  amount,
  productinfo,
  firstname,
  email,
  udf1 = '',
  udf2 = '',
  udf3 = '',
  udf4 = '',
  udf5 = '',
  salt
}) => sha512([
  key, txnid, amount, productinfo, firstname, email,
  udf1, udf2, udf3, udf4, udf5,
  '', '', '', '', '',
  salt
].join('|'));

const createPayuResponseHash = ({
  additionalCharges,
  status,
  txnid,
  key,
  amount,
  productinfo,
  firstname,
  email,
  udf1 = '',
  udf2 = '',
  udf3 = '',
  udf4 = '',
  udf5 = ''
}, salt) => sha512([
  ...(additionalCharges ? [additionalCharges] : []),
  salt,
  status,
  '', '', '', '', '',
  udf5, udf4, udf3, udf2, udf1,
  email, firstname, productinfo, amount, txnid, key
].join('|'));

module.exports = {
  createPayuCommandHash,
  createPayuRefundForm,
  createPayuRequestHash,
  createPayuResponseHash
};
