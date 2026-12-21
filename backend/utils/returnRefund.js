const RETURN_SHIPPING_FEE_PAISE = 3000;

const calculateReturnRefund = (items, paymentMethod) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one return item is required');
  }

  const lineSubtotals = items.map(item => {
    const price = Number(item.price);
    const quantity = Number(item.qty);
    if (!Number.isFinite(price) || price < 0 ||
        !Number.isSafeInteger(quantity) || quantity < 1) {
      throw new Error('Return items have an invalid price or quantity');
    }

    return Math.round(price * 100) * quantity;
  });
  const subtotalPaise = lineSubtotals.reduce((sum, amount) => sum + amount, 0);
  const paymentProcessingFeePaise = paymentMethod === 'online'
    ? lineSubtotals.reduce((sum, amount) => sum + Math.round(amount * 2 / 100), 0)
    : 0;
  const refundAmountPaise = subtotalPaise -
    RETURN_SHIPPING_FEE_PAISE -
    paymentProcessingFeePaise;

  return {
    refundSubtotal: subtotalPaise / 100,
    returnShippingFee: RETURN_SHIPPING_FEE_PAISE / 100,
    paymentProcessingFee: paymentProcessingFeePaise / 100,
    refundAmount: refundAmountPaise / 100
  };
};

module.exports = { calculateReturnRefund };
