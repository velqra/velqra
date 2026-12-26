const axios = require('axios');

const API_URL = 'https://apiv2.shiprocket.in/v1/external';

const positiveConfigNumber = (value, name, minimum = 0) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= minimum) {
    throw new Error(`${name} must be configured as a positive number`);
  }
  return number;
};

const normalizePhone = (value, countryCode) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (countryCode === 'IN') {
    const phone = digits.length === 12 && digits.startsWith('91')
      ? digits.slice(2)
      : digits;
    if (!/^[6-9]\d{9}$/.test(phone)) {
      throw new Error('Invalid Indian mobile number');
    }
    return phone;
  }
  if (digits.length < 8 || digits.length > 15) {
    throw new Error('Invalid delivery phone number');
  }
  return digits;
};

const buildShiprocketPayload = (order, env = process.env, now = new Date()) => {
  const delivery = order?.delivery || {};
  const fullName = String(delivery.fullName || order?.user_name || '').trim();
  const [customerName, ...lastName] = fullName.split(/\s+/);
  const phone = normalizePhone(delivery.phone, delivery.countryCode);
  const email = String(
    delivery.email || order?.user_email || env.SHIPROCKET_DEFAULT_EMAIL || ''
  ).trim();
  const country = String(delivery.country || '').trim();
  const address = String(delivery.address || '').trim();
  const city = String(delivery.city || '').trim();
  const state = String(delivery.state || '').trim();
  const pincode = String(delivery.pincode || '').trim();
  const items = Array.isArray(order?.items) ? order.items : [];
  const orderTotal = Number(order?.total);
  const isCod = order?.payment_method === 'cod';

  if (!order?.id || !/^[0-9a-f-]{36}$/i.test(String(order.id))) {
    throw new Error('Order ID is invalid for Shiprocket');
  }
  const validPincode = delivery.countryCode === 'IN'
    ? /^\d{6}$/.test(pincode)
    : /^[A-Za-z0-9 -]{3,12}$/.test(pincode);
  if (!fullName || !address || !city || !state || !validPincode ||
      !country || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Order is missing valid Shiprocket customer or delivery details');
  }
  if (!items.length || !Number.isFinite(orderTotal) || orderTotal <= 0) {
    throw new Error('Order total or line items are invalid for Shiprocket');
  }

  const orderItems = items.map((item, index) => {
    const units = Number(item.qty);
    const price = Number(item.price);
    const name = String(item.name || '').trim();
    const sku = String(item.product_id || item.productId || '').trim();
    if (!name || !sku || !Number.isSafeInteger(units) || units < 1 ||
        !Number.isFinite(price) || price < 0) {
      throw new Error(`Order item ${index + 1} is missing valid Shiprocket details`);
    }
    return {
      name,
      sku,
      units,
      selling_price: price,
      discount: 0,
      tax: 0,
      hsn: ''
    };
  });

  const itemSubtotal = orderItems.reduce(
    (sum, item) => sum + item.units * item.selling_price,
    0
  );
  const shippingCharges = Math.round((orderTotal - itemSubtotal) * 100) / 100;
  if (shippingCharges < 0) {
    throw new Error('Order line items exceed the stored order total');
  }

  const pickupLocation = String(env.SHIPROCKET_PICKUP_LOCATION || '').trim();
  if (!pickupLocation) {
    throw new Error('SHIPROCKET_PICKUP_LOCATION must match a location in Shiprocket');
  }

  return {
    order_id: String(order.id),
    order_date: now.toISOString().slice(0, 16).replace('T', ' '),
    pickup_location: pickupLocation,
    comment: String(delivery.note || '').trim(),
    billing_customer_name: customerName,
    billing_last_name: lastName.join(' ') || '-',
    billing_address: address,
    billing_address_2: String(delivery.landmark || '').trim(),
    billing_city: city,
    billing_pincode: pincode,
    billing_state: state,
    billing_country: country,
    billing_email: email,
    billing_phone: phone,
    shipping_is_billing: true,
    shipping_customer_name: customerName,
    shipping_last_name: lastName.join(' ') || '-',
    shipping_address: address,
    shipping_address_2: String(delivery.landmark || '').trim(),
    shipping_city: city,
    shipping_state: state,
    shipping_pincode: pincode,
    shipping_country: country,
    shipping_email: email,
    shipping_phone: phone,
    order_items: orderItems,
    payment_method: isCod ? 'COD' : 'Prepaid',
    shipping_charges: shippingCharges,
    sub_total: itemSubtotal,
    length: positiveConfigNumber(env.SHIPROCKET_PACKAGE_LENGTH_CM, 'SHIPROCKET_PACKAGE_LENGTH_CM', 0.5),
    breadth: positiveConfigNumber(env.SHIPROCKET_PACKAGE_BREADTH_CM, 'SHIPROCKET_PACKAGE_BREADTH_CM', 0.5),
    height: positiveConfigNumber(env.SHIPROCKET_PACKAGE_HEIGHT_CM, 'SHIPROCKET_PACKAGE_HEIGHT_CM', 0.5),
    weight: positiveConfigNumber(env.SHIPROCKET_PACKAGE_WEIGHT_KG, 'SHIPROCKET_PACKAGE_WEIGHT_KG')
  };
};

const getResponseObjects = value => {
  if (!value || typeof value !== 'object') return [];
  const objects = [value];
  if (value.data && typeof value.data === 'object') objects.push(value.data);
  if (value.data?.data && typeof value.data.data === 'object') objects.push(value.data.data);
  if (value.response && typeof value.response === 'object') objects.push(value.response);
  if (value.response?.data && typeof value.response.data === 'object') {
    objects.push(value.response.data);
  }
  if (value.response?.data?.data && typeof value.response.data.data === 'object') {
    objects.push(value.response.data.data);
  }
  if (Array.isArray(value.data)) objects.push(...value.data);
  if (Array.isArray(value.data?.data)) objects.push(...value.data.data);
  return objects.filter(item => item && !Array.isArray(item));
};

const getResponseValue = (objects, keys) => {
  for (const object of objects) {
    for (const key of keys) {
      const value = object[key];
      if (value !== null && value !== undefined && String(value).trim()) return value;
    }
  }
  return null;
};

const getShiprocketCreateResult = data => {
  const objects = getResponseObjects(data);
  const statusCode = Number(getResponseValue(objects, ['status_code']));
  if (statusCode !== 1) {
    throw new Error('Shiprocket create response did not report success');
  }
  const orderId = String(getResponseValue(objects, ['order_id', 'orderId']) || '');
  const shipmentId = String(getResponseValue(objects, ['shipment_id', 'shipmentId']) || '');
  if (!/^\d+$/.test(orderId) || !/^\d+$/.test(shipmentId)) {
    throw new Error('Shiprocket create response did not include valid order and shipment IDs');
  }
  return { orderId, shipmentId };
};

const getShiprocketAssignmentResult = data => {
  const objects = getResponseObjects(data);
  const status = Number(getResponseValue(objects, ['awb_assign_status']));
  if (status !== 1) {
    throw new Error('Shiprocket courier assignment did not report success');
  }
  const awb = String(getResponseValue(objects, ['awb_code', 'awb']) || '').trim();
  const courier = String(getResponseValue(objects, ['courier_name', 'courier']) || '').trim();
  if (!awb || !courier) {
    throw new Error('Shiprocket courier assignment did not include AWB and courier');
  }
  return { awb, courier };
};

const getShiprocketLabelUrl = data => {
  const objects = getResponseObjects(data);
  const labelCreated = Number(getResponseValue(objects, ['label_created']));
  if (labelCreated !== 1) {
    throw new Error('Shiprocket label response did not report success');
  }
  const labelUrl = String(getResponseValue(objects, [
    'label_url', 'labelUrl', 'label', 'url'
  ]) || '').trim();
  if (!/^https?:\/\//i.test(labelUrl)) {
    throw new Error('Shiprocket label response did not include a valid label URL');
  }
  return labelUrl;
};

const getShiprocketErrorMessage = error => {
  const response = error?.response;
  const providerMessage = response?.data?.errors
    ? JSON.stringify(response.data.errors)
    : response?.data?.message || response?.data?.error || error?.message;
  const message = `Shiprocket request failed${response?.status ? ` with HTTP ${response.status}` : ''}: ${
    String(providerMessage || 'Unknown provider error')
  }`;
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
};

const providerRequest = async (path, token, options = {}) => {
  const baseUrl = String(process.env.SHIPROCKET_API_URL || API_URL).replace(/\/+$/, '');
  try {
    const response = await axios({
      url: `${baseUrl}${path}`,
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'content-type': 'application/json' } : {})
      },
      data: options.body,
      timeout: 20_000,
      validateStatus: () => true
    });
    if (response.status < 200 || response.status >= 300) {
      const error = new Error(getShiprocketErrorMessage({
        response: { status: response.status, data: response.data }
      }));
      error.response = response;
      throw error;
    }
    return response.data;
  } catch (error) {
    if (error?.response) throw error;
    throw new Error(getShiprocketErrorMessage(error));
  }
};

const getToken = async () => {
  const email = String(process.env.SHIPROCKET_EMAIL || '').trim();
  const password = String(process.env.SHIPROCKET_PASSWORD || '');
  if (!email || !password) {
    throw new Error('Shiprocket API credentials are not configured');
  }
  const baseUrl = String(process.env.SHIPROCKET_API_URL || API_URL).replace(/\/+$/, '');
  try {
    const response = await axios.post(
      `${baseUrl}/auth/login`,
      { email, password },
      { timeout: 15_000, validateStatus: () => true }
    );
    if (response.status < 200 || response.status >= 300 ||
        typeof response.data?.token !== 'string' || !response.data.token) {
      const error = new Error(getShiprocketErrorMessage({
        response: { status: response.status, data: response.data }
      }));
      error.response = response;
      throw error;
    }
    return response.data.token;
  } catch (error) {
    if (error?.response) throw error;
    throw new Error(getShiprocketErrorMessage(error));
  }
};

const verifyShiprocketConnection = async () => {
  await getToken();
  return true;
};

const assignCourier = async (order, token, shipmentId) => {
  const pickupPincode = String(process.env.SHIPROCKET_PICKUP_PINCODE || '').trim();
  if (!/^\d{6}$/.test(pickupPincode)) {
    throw new Error('SHIPROCKET_PICKUP_PINCODE must be configured as a six-digit pincode');
  }
  const query = new URLSearchParams({
    pickup_postcode: pickupPincode,
    delivery_postcode: String(order.delivery?.pincode || ''),
    weight: String(process.env.SHIPROCKET_PACKAGE_WEIGHT_KG || ''),
    cod: order.payment_method === 'cod' ? '1' : '0',
    declared_value: String(order.total),
    is_return: '0',
    length: String(process.env.SHIPROCKET_PACKAGE_LENGTH_CM || ''),
    breadth: String(process.env.SHIPROCKET_PACKAGE_BREADTH_CM || ''),
    height: String(process.env.SHIPROCKET_PACKAGE_HEIGHT_CM || '')
  });
  const serviceability = await providerRequest(
    `/courier/serviceability/?${query.toString()}`,
    token
  );
  const serviceData = serviceability?.data || {};
  const couriers = Array.isArray(serviceData.available_courier_companies)
    ? serviceData.available_courier_companies
    : [];
  const recommendedId = serviceData.recommended_courier_company_id;
  const availableCouriers = couriers.filter(courier =>
    Number(courier.blocked) !== 1 &&
    (order.payment_method !== 'cod' || Number(courier.cod) === 1)
  );
  const courier = availableCouriers.find(item =>
    recommendedId && String(item.courier_company_id) === String(recommendedId)
  ) || availableCouriers[0];
  if (!courier?.courier_company_id) {
    throw new Error('Shiprocket has no recommended courier for this shipment');
  }

  const assignment = await providerRequest('/courier/assign/awb', token, {
    method: 'POST',
    body: {
      shipment_id: Number(shipmentId),
      courier_id: Number(courier.courier_company_id),
      is_return: 0
    }
  });
  const assigned = getShiprocketAssignmentResult(assignment);
  return {
    awb: assigned.awb,
    courier: assigned.courier || courier.courier_name || '',
    trackingUrl: `https://shiprocket.co/tracking/${encodeURIComponent(assigned.awb)}`
  };
};

const generateLabel = async (token, shipmentId) => {
  const labelResponse = await providerRequest('/courier/generate/label', token, {
    method: 'POST',
    body: { shipment_id: [Number(shipmentId)] }
  });
  return getShiprocketLabelUrl(labelResponse);
};

const createShiprocketOrder = async order => {
  if (!order?.id) throw new Error('Order ID is required for Shiprocket synchronization');

  let orderId = String(order.shiprocket_order_id || '').trim();
  let shipmentId = String(order.shiprocket_shipment_id || '').trim();
  let awb = String(order.shiprocket_awb || '').trim();
  let courier = String(order.shiprocket_courier || '').trim();
  let trackingUrl = String(order.shiprocket_tracking_url || '').trim();
  let labelUrl = String(order.shiprocket_label_url || '').trim();
  const partial = { orderId, shipmentId, awb, courier, trackingUrl, labelUrl };

  try {
    const token = await getToken();

    if (!orderId || !shipmentId) {
      const payload = buildShiprocketPayload(order);
      const createResponse = await providerRequest('/orders/create/adhoc', token, {
        method: 'POST',
        body: payload
      });
      const created = getShiprocketCreateResult(createResponse);
      orderId = created.orderId;
      shipmentId = created.shipmentId;
      Object.assign(partial, { orderId, shipmentId });
    }

    if (!awb) {
      const assigned = await assignCourier(order, token, shipmentId);
      awb = assigned.awb;
      courier = assigned.courier;
      trackingUrl = assigned.trackingUrl;
      Object.assign(partial, { awb, courier, trackingUrl });
    }

    if (!labelUrl) {
      labelUrl = await generateLabel(token, shipmentId);
      partial.labelUrl = labelUrl;
    }

    return {
      status: 'created',
      orderId,
      shipmentId,
      awb,
      courier,
      trackingUrl,
      labelUrl
    };
  } catch (error) {
    error.partial = partial;
    throw error;
  }
};

module.exports = {
  buildShiprocketPayload,
  createShiprocketOrder,
  getShiprocketAssignmentResult,
  getShiprocketCreateResult,
  getShiprocketErrorMessage,
  getShiprocketLabelUrl,
  verifyShiprocketConnection
};
