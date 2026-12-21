const isAdminShiprocketRetryCandidate = (order, onlinePaymentVerified = false) => {
  if (!order ||
      !['Pending', 'Payment Verified', 'Confirmed'].includes(order.status) ||
      !['not_created', 'not_configured', 'failed'].includes(order.shiprocket_status || 'not_created')) {
    return false;
  }

  return (order.payment_method || 'cod') === 'cod' ||
    (order.payment_method === 'online' && onlinePaymentVerified);
};

const isAutoShiprocketSyncCandidate = (order, onlinePaymentVerified = false) =>
  isAdminShiprocketRetryCandidate(order, onlinePaymentVerified) &&
  (order.shiprocket_status || 'not_created') !== 'failed';

module.exports = { isAdminShiprocketRetryCandidate, isAutoShiprocketSyncCandidate };
