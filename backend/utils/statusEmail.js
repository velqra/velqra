const ORDER_STATUS_COPY = {
  Pending: {
    title: 'Order received',
    message: 'We have received your order. It is currently pending processing.'
  },
  'Payment Verification Pending': {
    title: 'Payment verification pending',
    message: 'We have received your order and are waiting for payment confirmation.'
  },
  'Payment Verified': {
    title: 'Payment confirmed',
    message: 'Your payment has been confirmed. We are preparing your order.'
  },
  Confirmed: {
    title: 'Order confirmed',
    message: 'Your order is confirmed and is being prepared.'
  },
  'Payment Failed': {
    title: 'Payment unsuccessful',
    message: 'The payment for your order could not be completed. Please check your order page for next steps.'
  },
  Shipped: {
    title: 'Your order has shipped',
    message: 'Your order is on its way.'
  },
  Delivered: {
    title: 'Your order was delivered',
    message: 'Your order has been marked as delivered. Thank you for shopping with us.'
  },
  Cancelled: {
    title: 'Order cancelled',
    message: 'Your order has been cancelled.'
  }
};

const RETURN_STATUS_COPY = {
  Pending: {
    title: 'Return requested',
    message: 'We have received your return request.'
  },
  Approved: {
    title: 'Return approved',
    message: 'Your return request has been approved.'
  },
  Rejected: {
    title: 'Return request declined',
    message: 'Your return request has been declined. Please contact customer support if you need help.'
  },
  'Pickup Scheduled': {
    title: 'Return pickup scheduled',
    message: 'A pickup has been scheduled for your return.'
  },
  'Item Received': {
    title: 'Return item picked up',
    message: 'Your returned item has been picked up and marked as received.'
  },
  'Refund Initiated': {
    title: 'Refund initiated',
    message: 'Your refund has been initiated. We will update you again when it is completed.'
  },
  'Refund Processing': {
    title: 'Refund processing',
    message: 'Your refund is being processed.'
  },
  Refunded: {
    title: 'Refund completed',
    message: 'Your refund has been completed.'
  },
  Cancelled: {
    title: 'Return cancelled',
    message: 'Your return request has been cancelled.'
  }
};

const isValidEmailRecipient = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

const getOrderStatusEmailRecipient = order => {
  const delivery = order?.delivery || {};
  return [order?.user_email, delivery.email]
    .map(value => String(value || '').trim())
    .find(value => isValidEmailRecipient(value)) || '';
};

const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[character]);

const buildStatusEmail = ({ kind, status, orderId, recipientName = '' }) => {
  const copy = (kind === 'return' ? RETURN_STATUS_COPY : ORDER_STATUS_COPY)[status];
  if (!copy) return null;

  const orderCode = String(orderId || '').slice(-6).toUpperCase();
  const greetingName = String(recipientName || '').trim();
  const greeting = greetingName ? `Hi ${greetingName},` : 'Hello,';
  const subject = `${copy.title} — VELQRA order #${orderCode}`;
  const orderUrl = new URL('/orders', process.env.FRONTEND_URL || 'https://velqra.co').toString();

  return {
    subject,
    text: `${greeting}\n\n${copy.message}\n\nOrder #${orderCode}\n\nView your orders: ${orderUrl}\n\nVELQRA`,
    html: [
      '<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:28px;color:#17211d">',
      '<p style="font-size:18px;font-weight:700;letter-spacing:2px;color:#173b32">VELQRA</p>',
      `<p>${escapeHtml(greeting)}</p>`,
      `<h1 style="font-size:22px">${escapeHtml(copy.title)}</h1>`,
      `<p>${escapeHtml(copy.message)}</p>`,
      `<p>Order <strong>#${escapeHtml(orderCode)}</strong></p>`,
      `<p><a href="${escapeHtml(orderUrl)}" style="color:#176447;font-weight:700">View your orders</a></p>`,
      '</div>'
    ].join('')
  };
};

const sendStatusEmail = async (options, dependencies = {}) => {
  const email = buildStatusEmail(options);
  if (!email) return { sent: false, reason: 'unsupported_status' };

  const recipient = String(options.recipient || '').trim();
  if (!isValidEmailRecipient(recipient)) {
    return { sent: false, reason: 'invalid_recipient' };
  }

  const apiKey = dependencies.apiKey ?? process.env.RESEND_API_KEY;
  const from = dependencies.from ?? process.env.EMAIL_FROM;
  if (!apiKey || !from) throw new Error('RESEND_API_KEY and EMAIL_FROM must be configured');

  const fetchImpl = dependencies.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Email delivery requires the Fetch API');
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from, to: [recipient], ...email }),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    throw new Error(`Resend email request failed with HTTP ${response.status}`);
  }
  return { sent: true };
};

module.exports = { buildStatusEmail, getOrderStatusEmailRecipient, sendStatusEmail };
