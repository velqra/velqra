const hasPayuPaymentConfirmation = order =>
  Array.isArray(order?.status_history) &&
  order.status_history.some(entry =>
    entry.status === 'Payment Verified' && entry.updatedBy === 'PayU'
  );

const hasOrderConfirmation = order =>
  Array.isArray(order?.status_history) &&
  order.status_history.some(entry => entry.status === 'Confirmed');

const isAdminOrderVisible = order => {
  if (!order) return false;
  if (order.payment_method === 'online') return hasPayuPaymentConfirmation(order);
  if (order.payment_method === 'cod') return hasOrderConfirmation(order);
  return false;
};

module.exports = { hasPayuPaymentConfirmation, hasOrderConfirmation, isAdminOrderVisible };
