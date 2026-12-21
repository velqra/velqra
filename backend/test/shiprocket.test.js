const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildShiprocketPayload,
  createShiprocketOrder,
  getShiprocketErrorMessage
} = require('../utils/shiprocket');
const {
  isValidShiprocketWebhookToken,
  normalizeShiprocketWebhook,
  mapShiprocketStatusToOrderStatus,
  canApplyShiprocketOrderStatus
} = require('../utils/shiprocketWebhook');

const env = {
  SHIPROCKET_EMAIL: 'shipments@example.com',
  SHIPROCKET_PASSWORD: 'test-password',
  SHIPROCKET_PICKUP_LOCATION: 'Main Warehouse'
};

const order = {
  id: 'order-123',
  user_name: 'Ada Lovelace',
  user_email: '',
  payment_method: 'cod',
  total: 250,
  delivery: {
    fullName: 'Ada Lovelace',
    phone: '+919876543210',
    email: '',
    address: '12 Main Street',
    landmark: 'Near Park',
    city: 'Gurugram',
    state: 'Haryana',
    pincode: '122001',
    country: 'India',
    countryCode: 'IN'
  },
  items: [{ product_id: 'product-1', name: 'Face Wash', price: 250, qty: 1 }]
};

test('builds a Shiprocket payload from the stored order with COD and package defaults', () => {
  const payload = buildShiprocketPayload(order, {
    ...env,
    SHIPROCKET_DEFAULT_EMAIL: 'orders@example.com'
  }, new Date('2026-12-07T12:00:00.000Z'));

  assert.equal(payload.order_id, 'order-123');
  assert.equal(payload.order_date, '2026-12-07 12:00:00');
  assert.equal(payload.pickup_location, 'Main Warehouse');
  assert.equal(payload.payment_method, 'COD');
  assert.equal(payload.billing_phone, '9876543210');
  assert.equal(payload.billing_email, 'orders@example.com');
  assert.deepEqual(payload.order_items, [{
    name: 'Face Wash',
    sku: 'product-1',
    units: 1,
    selling_price: 250,
    discount: 0,
    tax: 0,
    hsn: ''
  }]);
  assert.deepEqual(
    [payload.length, payload.breadth, payload.height, payload.weight],
    [10, 10, 10, 0.5]
  );
});

test('authenticates and creates a Shiprocket order, returning provider IDs only', async () => {
  const requests = [];
  const result = await createShiprocketOrder(order, {
    env: { ...env, SHIPROCKET_DEFAULT_EMAIL: 'orders@example.com' },
    now: new Date('2026-12-07T12:00:00.000Z'),
    httpClient: {
      async post(url, body, options) {
        requests.push({ url, body, options });
        if (url.endsWith('/auth/login')) return { data: { token: 'access-token' } };
        return { data: { order_id: 321, shipment_id: 654 } };
      }
    }
  });

  assert.equal(requests[0].url, 'https://apiv2.shiprocket.in/v1/external/auth/login');
  assert.deepEqual(requests[0].body, {
    email: 'shipments@example.com',
    password: 'test-password'
  });
  assert.equal(requests[1].url, 'https://apiv2.shiprocket.in/v1/external/orders/create/adhoc');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer access-token');
  assert.deepEqual(result, { status: 'created', orderId: '321', shipmentId: '654' });
});

test('extracts Shiprocket IDs from nested response data', async () => {
  const result = await createShiprocketOrder(order, {
    env: { ...env, SHIPROCKET_DEFAULT_EMAIL: 'orders@example.com' },
    httpClient: {
      async post(url) {
        if (url.endsWith('/auth/login')) return { data: { token: 'access-token' } };
        return { data: { data: [{ order_id: 321, shipment_id: 654 }] } };
      }
    }
  });

  assert.deepEqual(result, { status: 'created', orderId: '321', shipmentId: '654' });
});

test('includes safe Shiprocket response details when IDs are missing', async () => {
  await assert.rejects(
    createShiprocketOrder(order, {
      env: { ...env, SHIPROCKET_DEFAULT_EMAIL: 'orders@example.com' },
      httpClient: {
        async post(url) {
          if (url.endsWith('/auth/login')) return { data: { token: 'access-token' } };
          return {
            data: {
              message: 'Order already exists',
              status_code: 400,
              order_id: 321
            }
          };
        }
      }
    }),
    /Order already exists; status_code: 400/
  );
});

test('reports missing credentials and rejects incomplete Shiprocket configuration', async () => {
  assert.deepEqual(await createShiprocketOrder(order, { env: {} }), { status: 'not_configured' });
  await assert.rejects(
    createShiprocketOrder(order, { env: { SHIPROCKET_EMAIL: 'shipments@example.com' } }),
    /Both SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD are required/
  );
});

test('includes Shiprocket validation details in the saved failure reason', () => {
  assert.equal(
    getShiprocketErrorMessage({
      message: 'Request failed',
      response: {
        status: 422,
        data: { errors: { billing_pincode: ['The pincode is invalid'] } }
      }
    }),
    'Shiprocket request failed with HTTP 422: {"billing_pincode":["The pincode is invalid"]}'
  );
  assert.equal(
    getShiprocketErrorMessage({ message: 'Network Error' }),
    'Network Error'
  );
});

test('normalizes authenticated Shiprocket tracking events and maps safe order transitions', () => {
  const event = normalizeShiprocketWebhook({
    order_id: '123e4567-e89b-42d3-a456-426614174000',
    sr_order_id: 321,
    shipment_status: 'OUT FOR DELIVERY',
    awb: 'awb-123',
    courier_name: 'Courier'
  });

  assert.deepEqual(event, {
    orderId: '123e4567-e89b-42d3-a456-426614174000',
    shiprocketOrderId: '321',
    status: 'OUT FOR DELIVERY',
    awb: 'awb-123',
    courier: 'Courier'
  });
  assert.equal(isValidShiprocketWebhookToken('shared-token', 'shared-token'), true);
  assert.equal(isValidShiprocketWebhookToken('wrong-token', 'shared-token'), false);
  assert.equal(normalizeShiprocketWebhook({ order_id: 'bad', sr_order_id: 321 }), null);
  assert.equal(mapShiprocketStatusToOrderStatus('OUT_FOR_DELIVERY'), 'Shipped');
  assert.equal(mapShiprocketStatusToOrderStatus('DELIVERED'), 'Delivered');
  assert.equal(mapShiprocketStatusToOrderStatus('RTO'), null);
  assert.equal(canApplyShiprocketOrderStatus('Confirmed', 'Shipped'), true);
  assert.equal(canApplyShiprocketOrderStatus('Payment Verified', 'Shipped'), true);
  assert.equal(canApplyShiprocketOrderStatus('Delivered', 'Shipped'), false);
  assert.equal(canApplyShiprocketOrderStatus('Cancelled', 'Delivered'), false);
});
