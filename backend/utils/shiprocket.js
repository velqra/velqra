const axios = require('axios');

const API_URL = 'https://apiv2.shiprocket.in/v1/external';

const getShiprocketErrorMessage = (error) => {
  const providerData = error.response?.data;
  const providerDetails = providerData?.errors
    ? JSON.stringify(providerData.errors)
    : providerData?.message;
  const reason = typeof providerDetails === 'string' && providerDetails
    ? providerDetails
    : String(error.message || 'Shiprocket request failed');
  const message = error.response?.status
    ? `Shiprocket request failed with HTTP ${error.response.status}: ${reason}`
    : reason;
  return message.slice(0, 500);
};

const getPositiveConfigNumber = (env, name, fallback) => {
  const value = Number(env[name] || fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
};

const getShiprocketResponseObjects = (responseData) => {
  const asObjects = (value) => {
    const values = Array.isArray(value) ? value : [value];
    return values.filter(item => item && typeof item === 'object' && !Array.isArray(item));
  };

  return [
    ...asObjects(responseData),
    ...asObjects(responseData?.data),
    ...asObjects(responseData?.data?.data),
    ...asObjects(responseData?.order)
  ];
};

const getShiprocketResponseValue = (responseObjects, keys) => {
  for (const responseObject of responseObjects) {
    for (const key of keys) {
      const value = responseObject[key];
      if (value !== null && value !== undefined && String(value).trim()) return value;
    }
  }
  return null;
};

const getMissingShiprocketIdsMessage = (responseData, responseObjects) => {
  const providerMessage = responseObjects
    .map(responseObject => responseObject.message || responseObject.error)
    .find(value => typeof value === 'string' && value.trim());
  const statusCode = getShiprocketResponseValue(responseObjects, ['status_code', 'statusCode']);
  const responseFields = [...new Set(responseObjects.flatMap(responseObject => Object.keys(responseObject)))]
    .slice(0, 20)
    .join(', ');
  const details = [
    providerMessage ? providerMessage.trim().slice(0, 300) : null,
    statusCode ? `status_code: ${statusCode}` : null,
    responseFields ? `response fields: ${responseFields}` : null,
    !responseObjects.length && responseData != null ? 'unrecognized response format' : null
  ].filter(Boolean);

  return `Shiprocket order response did not include order and shipment IDs${
    details.length ? ` (${details.join('; ')})` : ''
  }`;
};

const buildShiprocketPayload = (order, env = process.env, now = new Date()) => {
  const delivery = order.delivery || {};
  const [customerName, ...lastNameParts] = String(delivery.fullName || order.user_name || 'Customer')
    .trim()
    .split(/\s+/);
  const phoneDigits = String(delivery.phone || '').replace(/\D/g, '');
  const phone = delivery.countryCode === 'IN' && phoneDigits.length === 12 && phoneDigits.startsWith('91')
    ? phoneDigits.slice(2)
    : phoneDigits;
  const email = String(delivery.email || order.user_email || env.SHIPROCKET_DEFAULT_EMAIL || '').trim();
  const country = String(delivery.country || delivery.countryCode || '').trim();
  const items = (order.items || []).map((item, index) => ({
    name: String(item.name || `Item ${index + 1}`),
    sku: String(item.product_id || item.productId || `${order.id}-${index + 1}`),
    units: Number(item.qty),
    selling_price: Number(item.price),
    discount: 0,
    tax: 0,
    hsn: ''
  }));
  const dimensions = {
    length: getPositiveConfigNumber(env, 'SHIPROCKET_PACKAGE_LENGTH_CM', 10),
    breadth: getPositiveConfigNumber(env, 'SHIPROCKET_PACKAGE_BREADTH_CM', 10),
    height: getPositiveConfigNumber(env, 'SHIPROCKET_PACKAGE_HEIGHT_CM', 10),
    weight: getPositiveConfigNumber(env, 'SHIPROCKET_PACKAGE_WEIGHT_KG', 0.5)
  };

  if (!order.id || !items.length || items.some(item =>
    !Number.isSafeInteger(item.units) || item.units < 1 ||
    !Number.isFinite(item.selling_price) || item.selling_price < 0
  )) {
    throw new Error('Order has invalid items for Shiprocket');
  }
  if (!delivery.address || !delivery.city || !delivery.state || !delivery.pincode || !phone || !email || !country) {
    throw new Error('Order is missing required Shiprocket delivery details');
  }

  const orderTotal = Number(order.total);
  if (!Number.isFinite(orderTotal) || orderTotal <= 0) {
    throw new Error('Order total is invalid for Shiprocket');
  }

  const billingDetails = {
    billing_customer_name: customerName,
    billing_last_name: lastNameParts.join(' ') || '-',
    billing_address: String(delivery.address).trim(),
    billing_address_2: String(delivery.landmark || '').trim(),
    billing_city: String(delivery.city).trim(),
    billing_state: String(delivery.state).trim(),
    billing_pincode: String(delivery.pincode).trim(),
    billing_country: country,
    billing_email: email,
    billing_phone: phone
  };

  return {
    order_id: String(order.id),
    order_date: now.toISOString().slice(0, 19).replace('T', ' '),
    pickup_location: String(env.SHIPROCKET_PICKUP_LOCATION || '').trim(),
    comment: String(delivery.note || '').trim(),
    ...billingDetails,
    shipping_is_billing: true,
    shipping_customer_name: billingDetails.billing_customer_name,
    shipping_last_name: billingDetails.billing_last_name,
    shipping_address: billingDetails.billing_address,
    shipping_address_2: billingDetails.billing_address_2,
    shipping_city: billingDetails.billing_city,
    shipping_state: billingDetails.billing_state,
    shipping_pincode: billingDetails.billing_pincode,
    shipping_country: billingDetails.billing_country,
    shipping_email: billingDetails.billing_email,
    shipping_phone: billingDetails.billing_phone,
    order_items: items,
    payment_method: order.payment_method === 'cod' ? 'COD' : 'Prepaid',
    shipping_charges: 0,
    sub_total: orderTotal,
    ...dimensions
  };
};

const createShiprocketOrder = async (
  order,
  { env = process.env, httpClient = axios, now = new Date() } = {}
) => {
  const email = String(env.SHIPROCKET_EMAIL || '').trim();
  const password = String(env.SHIPROCKET_PASSWORD || '');
  if (!email && !password) return { status: 'not_configured' };
  if (!email || !password) throw new Error('Both SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD are required');

  const pickupLocation = String(env.SHIPROCKET_PICKUP_LOCATION || '').trim();
  if (!pickupLocation) throw new Error('SHIPROCKET_PICKUP_LOCATION is required');

  const responseOptions = { timeout: 15000 };
  const authResponse = await httpClient.post(
    `${API_URL}/auth/login`,
    { email, password },
    responseOptions
  );
  const token = authResponse.data?.token;
  if (typeof token !== 'string' || !token) {
    throw new Error('Shiprocket authentication returned no access token');
  }

  const orderResponse = await httpClient.post(
    `${API_URL}/orders/create/adhoc`,
    buildShiprocketPayload(order, env, now),
    {
      ...responseOptions,
      headers: { Authorization: `Bearer ${token}` }
    }
  );
  const responseObjects = getShiprocketResponseObjects(orderResponse.data);
  const shiprocketOrderId = getShiprocketResponseValue(responseObjects, ['order_id', 'orderId']);
  const shipmentId = getShiprocketResponseValue(responseObjects, ['shipment_id', 'shipmentId']);
  if (shiprocketOrderId == null || shipmentId == null) {
    throw new Error(getMissingShiprocketIdsMessage(orderResponse.data, responseObjects));
  }

  return {
    status: 'created',
    orderId: String(shiprocketOrderId),
    shipmentId: String(shipmentId)
  };
};

module.exports = { buildShiprocketPayload, createShiprocketOrder, getShiprocketErrorMessage };
