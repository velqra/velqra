const hasPayuPaymentConfirmation = order =>
  Array.isArray(order?.status_history) &&
  order.status_history.some(entry =>
    entry.status === 'Payment Verified' && entry.updatedBy === 'PayU'
  );

const isAdminOrderVisible = order => {
  if (!order) return false;
  if (order.payment_method === 'online') return hasPayuPaymentConfirmation(order);
  if (order.payment_method === 'cod') {
    return order.status === 'Pending' &&
      Array.isArray(order.status_history) &&
      order.status_history.some(entry =>
        entry.status === 'Pending' && entry.updatedBy === 'Customer OTP'
      );
  }
  return false;
};

module.exports = { hasPayuPaymentConfirmation, isAdminOrderVisible };
