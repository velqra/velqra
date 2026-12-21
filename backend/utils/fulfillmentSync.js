const isAdminShiprocketRetryCandidate = (order, onlinePaymentVerified = false) => {
  const status = order?.shiprocket_status || 'not_created';
  const canRetry = ['not_created', 'not_configured', 'failed', 'reconciliation_required'].includes(status) ||
    (status === 'created' && !order.shiprocket_awb);
  if (!order ||
      !['Pending', 'Payment Verified', 'Confirmed'].includes(order.status) ||
      !canRetry) {
    return false;
  }

  return (order.payment_method || 'cod') === 'cod' ||
    (order.payment_method === 'online' && onlinePaymentVerified);
};

const isAutoShiprocketSyncCandidate = (
  order,
  onlinePaymentVerified = false,
  now = Date.now()
) => {
  if (!order ||
      !['Pending', 'Payment Verified', 'Confirmed'].includes(order.status) ||
      !((order.payment_method || 'cod') === 'cod' ||
        (order.payment_method === 'online' && onlinePaymentVerified))) {
    return false;
  }
  const status = order.shiprocket_status || 'not_created';
  if (['not_created', 'not_configured'].includes(status)) return true;
  if (status === 'processing') {
    const lastAttempt = Date.parse(order.shiprocket_last_attempt_at || '');
    return Number.isFinite(lastAttempt) && lastAttempt <= now - 2 * 60_000;
  }
  if (status === 'created' && order.shiprocket_awb) return false;
  const retryAt = Date.parse(order.shiprocket_next_retry_at || '');
  return ['failed', 'reconciliation_required', 'created'].includes(status) &&
    Number.isFinite(retryAt) && retryAt <= now;
};

module.exports = { isAdminShiprocketRetryCandidate, isAutoShiprocketSyncCandidate };
