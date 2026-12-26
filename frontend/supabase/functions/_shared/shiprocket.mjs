const API_URL = 'https://apiv2.shiprocket.in/v1/external';

const positiveConfigNumber = (env, name, minimum = 0) => {
  const value = Number(env[name]);
  if (!Number.isFinite(value) || value <= minimum) {
    throw new Error(`${name} must be configured as a positive number`);
  }
  return value;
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

export const buildShiprocketPayload = (order, env, now = new Date()) => {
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
      throw new Error(`Order item ${index + 1} is missing a valid name, SKU, quantity or price`);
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
    length: positiveConfigNumber(env, 'SHIPROCKET_PACKAGE_LENGTH_CM', 0.5),
    breadth: positiveConfigNumber(env, 'SHIPROCKET_PACKAGE_BREADTH_CM', 0.5),
    height: positiveConfigNumber(env, 'SHIPROCKET_PACKAGE_HEIGHT_CM', 0.5),
    weight: positiveConfigNumber(env, 'SHIPROCKET_PACKAGE_WEIGHT_KG')
  };
};

export const getShiprocketResponseObjects = (value) => {
  if (!value || typeof value !== 'object') return [];
  const objects = [value];
  if (value.data && typeof value.data === 'object') objects.push(value.data);
  if (value.data?.data && typeof value.data.data === 'object') objects.push(value.data.data);
  if (value.response?.data && typeof value.response.data === 'object') {
    objects.push(value.response.data);
  }
  if (Array.isArray(value.data)) objects.push(...value.data);
  if (Array.isArray(value.data?.data)) objects.push(...value.data.data);
  return objects.filter(item => item && !Array.isArray(item));
};

export const getShiprocketResponseValue = (objects, keys) => {
  for (const object of objects) {
    for (const key of keys) {
      const value = object[key];
      if (value !== null && value !== undefined && String(value).trim()) return value;
    }
  }
  return null;
};

export const getShiprocketCreateResult = (data) => {
  const objects = getShiprocketResponseObjects(data);
  const statusCode = Number(getShiprocketResponseValue(objects, ['status_code']));
  if (statusCode !== 1) {
    throw new Error('Shiprocket create response did not report success');
  }
  const orderId = String(getShiprocketResponseValue(objects, ['order_id']) || '');
  const shipmentId = String(getShiprocketResponseValue(objects, ['shipment_id']) || '');
  if (!/^\d+$/.test(orderId) || !/^\d+$/.test(shipmentId)) {
    throw new Error('Shiprocket create response did not include valid order and shipment IDs');
  }
  return { orderId, shipmentId };
};

export const getShiprocketAssignmentResult = (data) => {
  const objects = getShiprocketResponseObjects(data);
  const status = Number(getShiprocketResponseValue(objects, ['awb_assign_status']));
  if (status !== 1) {
    throw new Error('Shiprocket courier assignment did not report success');
  }
  const assigned = objects.find(item =>
    item.awb_code || item.awb || item.courier_name
  ) || {};
  const awb = String(assigned.awb_code || assigned.awb || '').trim();
  const courier = String(assigned.courier_name || '').trim();
  if (!awb || !courier) {
    throw new Error('Shiprocket courier assignment response did not include AWB and courier');
  }
  return { awb, courier };
};

export const validateShiprocketPickupLocation = (data, configuredLocation) => {
  const locations = Array.isArray(data?.data?.shipping_address)
    ? data.data.shipping_address
    : [];
  const configured = String(configuredLocation || '').trim();
  if (!configured || !locations.some(item =>
    String(item?.pickup_location || '').trim() === configured
  )) {
    throw new Error(
      'SHIPROCKET_PICKUP_LOCATION does not match a pickup location returned by Shiprocket'
    );
  }
};

export const isAmbiguousShiprocketError = (message) =>
  /timeout|timed out|abort|HTTP 429|HTTP 5\d\d|network/i.test(String(message || ''));

export const getShiprocketErrorMessage = (status, response, fallback = '') => {
  const providerMessage = response?.errors
    ? JSON.stringify(response.errors)
    : response?.message || response?.error || fallback;
  const message = `Shiprocket request failed${status ? ` with HTTP ${status}` : ''}: ${
    String(providerMessage || 'Unknown provider error')
  }`;
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
};

export const shiprocketApiUrl = API_URL;
