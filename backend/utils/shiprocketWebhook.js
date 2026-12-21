const crypto = require('crypto');

const isValidShiprocketWebhookToken = (providedToken, configuredToken) => {
  if (typeof providedToken !== 'string' || typeof configuredToken !== 'string' ||
      !providedToken || !configuredToken) {
    return false;
  }

  const provided = Buffer.from(providedToken);
  const configured = Buffer.from(configuredToken);
  return provided.length === configured.length && crypto.timingSafeEqual(provided, configured);
};

const normalizeShiprocketWebhook = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const orderId = String(payload.order_id || '').trim();
  const shiprocketOrderId = String(payload.sr_order_id || '').trim();
  const status = String(payload.shipment_status || payload.current_status || '').trim().slice(0, 100);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId) ||
      !/^\d+$/.test(shiprocketOrderId) || !status) {
    return null;
  }

  return {
    orderId,
    shiprocketOrderId,
    status,
    statusId: String(payload.shipment_status_id || payload.current_status_id || '').trim().slice(0, 32),
    timestamp: String(payload.current_timestamp || '').trim().slice(0, 64),
    awb: String(payload.awb || '').trim().slice(0, 100) || null,
    courier: String(payload.courier_name || '').trim().slice(0, 100) || null
  };
};

const mapShiprocketStatusToOrderStatus = (status) => {
  const normalized = String(status || '').trim().toUpperCase().replace(/[_-]+/g, ' ');
  if (['PICKED UP', 'SHIPPED', 'IN TRANSIT', 'OUT FOR DELIVERY', 'DELIVERY ATTEMPTED'].includes(normalized)) {
    return 'Shipped';
  }
  if (['DELIVERED', 'DELIVERED TO CONSIGNEE'].includes(normalized)) return 'Delivered';
  return null;
};

const getShiprocketWebhookEventId = (event) => crypto.createHash('sha256')
  .update(JSON.stringify([
    event.orderId,
    event.shiprocketOrderId,
    event.status,
    event.statusId,
    event.timestamp,
    event.awb,
    event.courier
  ]))
  .digest('hex');

const canApplyShiprocketOrderStatus = (currentStatus, nextStatus) => {
  if (nextStatus === 'Shipped') {
    return ['Pending', 'Payment Verified', 'Confirmed', 'Shipped'].includes(currentStatus);
  }
  if (nextStatus === 'Delivered') {
    return ['Pending', 'Payment Verified', 'Confirmed', 'Shipped', 'Delivered'].includes(currentStatus);
  }
  return false;
};

module.exports = {
  isValidShiprocketWebhookToken,
  normalizeShiprocketWebhook,
  getShiprocketWebhookEventId,
  mapShiprocketStatusToOrderStatus,
  canApplyShiprocketOrderStatus
};
