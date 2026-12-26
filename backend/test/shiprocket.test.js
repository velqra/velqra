const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createShiprocketOrder,
  getShiprocketErrorMessage
} = require('../utils/shiprocket');
const {
  isValidShiprocketWebhookToken,
  normalizeShiprocketWebhook,
  getShiprocketWebhookEventId,
  mapShiprocketStatusToOrderStatus,
  canApplyShiprocketOrderStatus
} = require('../utils/shiprocketWebhook');

const shiprocketHelpers = import(
  '../../frontend/supabase/functions/_shared/shiprocket.mjs'
);

const env = {
  SHIPROCKET_DEFAULT_EMAIL: 'orders@example.com',
  SHIPROCKET_PICKUP_LOCATION: 'Main Warehouse',
  SHIPROCKET_PACKAGE_LENGTH_CM: '10',
  SHIPROCKET_PACKAGE_BREADTH_CM: '12',
  SHIPROCKET_PACKAGE_HEIGHT_CM: '8',
  SHIPROCKET_PACKAGE_WEIGHT_KG: '0.5'
};

const order = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  user_name: 'Ada Lovelace',
  payment_method: 'cod',
  total: 255,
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
  items: [{
    product_id: 'product-1',
    name: 'Face Wash',
    price: 250,
    qty: 1
  }]
};

test('builds a validated COD payload with the correct item subtotal and shipping charge', async () => {
  const { buildShiprocketPayload } = await shiprocketHelpers;
  const payload = buildShiprocketPayload(order, env, new Date('2026-12-07T12:00:00.000Z'));

  assert.equal(payload.order_id, order.id);
  assert.equal(payload.order_date, '2026-12-07 12:00');
  assert.equal(payload.pickup_location, 'Main Warehouse');
  assert.equal(payload.payment_method, 'COD');
  assert.equal(payload.billing_phone, '9876543210');
  assert.equal(payload.billing_email, 'orders@example.com');
  assert.equal(payload.sub_total, 250);
  assert.equal(payload.shipping_charges, 5);
  assert.deepEqual(
    [payload.length, payload.breadth, payload.height, payload.weight],
    [10, 12, 8, 0.5]
  );
  assert.equal(payload.order_items[0].sku, 'product-1');
  assert.equal(payload.order_items[0].units, 1);
  assert.equal(payload.order_items[0].selling_price, 250);
});

test('builds prepaid payloads and validates Indian mobile numbers', async () => {
  const { buildShiprocketPayload } = await shiprocketHelpers;
  const prepaidOrder = { ...order, payment_method: 'online' };
  const payload = buildShiprocketPayload(prepaidOrder, env);
  assert.equal(payload.payment_method, 'Prepaid');
  assert.equal(payload.payment_method, 'Prepaid');

  assert.throws(
    () => buildShiprocketPayload({
      ...prepaidOrder,
      delivery: { ...order.delivery, phone: '1234567890' }
    }, env),
    /Invalid Indian mobile number/
  );
});

test('rejects missing pickup, package dimensions, SKU and customer details rather than inventing values', async () => {
  const { buildShiprocketPayload } = await shiprocketHelpers;
  assert.throws(
    () => buildShiprocketPayload(order, { ...env, SHIPROCKET_PICKUP_LOCATION: '' }),
    /SHIPROCKET_PICKUP_LOCATION/
  );
  assert.throws(
    () => buildShiprocketPayload(order, { ...env, SHIPROCKET_PACKAGE_WEIGHT_KG: '' }),
    /SHIPROCKET_PACKAGE_WEIGHT_KG/
  );
  assert.throws(
    () => buildShiprocketPayload({
      ...order,
      items: [{ ...order.items[0], product_id: null }]
    }, env),
    /name, SKU, quantity or price/
  );
  assert.throws(
    () => buildShiprocketPayload({
      ...order,
      delivery: { ...order.delivery, email: '' },
      user_email: ''
    }, { ...env, SHIPROCKET_DEFAULT_EMAIL: '' }),
    /customer or delivery details/
  );
});

test('validates official create, pickup-location and courier-assignment response envelopes', async () => {
  const {
    getShiprocketAssignmentResult,
    getShiprocketCreateResult,
    getShiprocketErrorMessage,
    isAmbiguousShiprocketError,
    validateShiprocketPickupLocation
  } = await shiprocketHelpers;

  assert.deepEqual(
    getShiprocketCreateResult({
      order_id: 321,
      shipment_id: 654,
      status_code: 1
    }),
    { orderId: '321', shipmentId: '654' }
  );
  assert.throws(
    () => getShiprocketCreateResult({
      order_id: 321,
      shipment_id: 654,
      status_code: 0
    }),
    /did not report success/
  );

  validateShiprocketPickupLocation({
    data: {
      shipping_address: [{ pickup_location: 'Main Warehouse' }]
    }
  }, 'Main Warehouse');
  assert.throws(
    () => validateShiprocketPickupLocation({
      data: {
        shipping_address: [{ pickup_location: 'Other Warehouse' }]
      }
    }, 'Main Warehouse'),
    /does not match/
  );

  assert.deepEqual(
    getShiprocketAssignmentResult({
      awb_assign_status: 1,
      response: {
        data: {
          awb_code: 'AWB-123',
          courier_name: 'Test Courier'
        }
      }
    }),
    { awb: 'AWB-123', courier: 'Test Courier' }
  );
  assert.throws(
    () => getShiprocketAssignmentResult({
      awb_assign_status: 0,
      response: { data: { awb_assign_error: 'No courier' } }
    }),
    /did not report success/
  );

  assert.match(
    getShiprocketErrorMessage(401, { message: 'bad credentials' }),
    /HTTP 401/
  );
  assert.match(
    getShiprocketErrorMessage(503, { message: 'temporary failure' }),
    /HTTP 503/
  );
  assert.equal(isAmbiguousShiprocketError('The operation timed out'), true);
  assert.equal(isAmbiguousShiprocketError('Shiprocket request failed with HTTP 503'), true);
  assert.equal(isAmbiguousShiprocketError('Shiprocket request failed with HTTP 422'), false);
});

test('uses the provider idempotent create response for concurrent retries and later AWB assignment', async () => {
  const {
    getShiprocketAssignmentResult,
    getShiprocketCreateResult
  } = await shiprocketHelpers;
  const createResponse = {
    order_id: 321,
    shipment_id: 654,
    status_code: 1
  };

  const concurrentResults = [
    getShiprocketCreateResult(createResponse),
    getShiprocketCreateResult(createResponse)
  ];
  assert.deepEqual(concurrentResults, [
    { orderId: '321', shipmentId: '654' },
    { orderId: '321', shipmentId: '654' }
  ]);

  assert.deepEqual(
    getShiprocketAssignmentResult({
      awb_assign_status: 1,
      response: {
        data: {
          awb_code: 'AWB-456',
          courier_name: 'Later Courier'
        }
      }
    }),
    { awb: 'AWB-456', courier: 'Later Courier' }
  );
});

test('invokes the protected Supabase Edge Function with retry intent and returns its real status', async () => {
  const previousToken = process.env.SHIPROCKET_SYNC_TOKEN;
  process.env.SHIPROCKET_SYNC_TOKEN = 'internal-token';
  const requests = [];
  try {
    const result = await createShiprocketOrder(order, {
      retry: true,
      force: true,
      supabase: {
        functions: {
          async invoke(name, options) {
            requests.push({ name, options });
            return {
              data: { status: 'created', orderId: '321', shipmentId: '654' },
              error: null
            };
          }
        }
      }
    });

    assert.deepEqual(requests, [{
      name: 'shiprocket-sync',
      options: {
        body: { orderId: order.id, retry: true, force: true },
        headers: { 'x-shiprocket-sync-token': 'internal-token' }
      }
    }]);
    assert.deepEqual(result, { status: 'created', orderId: '321', shipmentId: '654' });
  } finally {
    if (previousToken === undefined) delete process.env.SHIPROCKET_SYNC_TOKEN;
    else process.env.SHIPROCKET_SYNC_TOKEN = previousToken;
  }
});

test('surfaces Edge Function failures and malformed responses', async () => {
  await assert.rejects(
    createShiprocketOrder(order, {
      supabase: { functions: { invoke: async () => ({ data: null, error: new Error('offline') }) } }
    }),
    /Edge Function request failed: offline/
  );
  await assert.rejects(
    createShiprocketOrder(order, {
      supabase: {
        functions: {
          invoke: async () => ({
            data: null,
            error: { message: 'Edge Function returned a non-2xx status code', context: { status: 401 } }
          })
        }
      }
    }),
    /Edge Function request failed with HTTP 401/
  );
  await assert.rejects(
    createShiprocketOrder(order, {
      supabase: { functions: { invoke: async () => ({ data: {}, error: null }) } }
    }),
    /invalid response/
  );
  assert.equal(
    getShiprocketErrorMessage({ message: 'temporary\u0000failure' }),
    'temporary failure'
  );
});

test('normalizes official Shiprocket webhook fields and validates the x-api-key token', () => {
  const event = normalizeShiprocketWebhook({
    order_id: order.id,
    sr_order_id: 321,
    shipment_status: 'OUT FOR DELIVERY',
    shipment_status_id: 19,
    current_timestamp: '21 12 2026 10:30:00',
    awb: 'awb-123',
    courier_name: 'Courier'
  });

  assert.deepEqual(event, {
    orderId: order.id,
    shiprocketOrderId: '321',
    status: 'OUT FOR DELIVERY',
    statusId: '19',
    timestamp: '21 12 2026 10:30:00',
    awb: 'awb-123',
    courier: 'Courier'
  });
  assert.equal(isValidShiprocketWebhookToken('shared-token', 'shared-token'), true);
  assert.equal(isValidShiprocketWebhookToken('wrong-token', 'shared-token'), false);
  assert.equal(normalizeShiprocketWebhook({ order_id: 'bad', sr_order_id: 321 }), null);
  assert.equal(getShiprocketWebhookEventId(event), getShiprocketWebhookEventId({ ...event }));
  assert.notEqual(
    getShiprocketWebhookEventId(event),
    getShiprocketWebhookEventId({ ...event, status: 'DELIVERED' })
  );
  assert.equal(mapShiprocketStatusToOrderStatus('OUT_FOR_DELIVERY'), 'Shipped');
  assert.equal(mapShiprocketStatusToOrderStatus('DELIVERED'), 'Delivered');
  assert.equal(mapShiprocketStatusToOrderStatus('RTO'), null);
  assert.equal(canApplyShiprocketOrderStatus('Confirmed', 'Shipped'), true);
  assert.equal(canApplyShiprocketOrderStatus('Payment Verified', 'Shipped'), true);
  assert.equal(canApplyShiprocketOrderStatus('Delivered', 'Shipped'), false);
  assert.equal(canApplyShiprocketOrderStatus('Cancelled', 'Delivered'), false);
});
