const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildShiprocketPayload,
  getShiprocketAssignmentResult,
  getShiprocketCreateResult,
  getShiprocketLabelUrl,
  verifyShiprocketConnection
} = require('../utils/shiprocket');
const {
  normalizeShiprocketWebhook,
  mapShiprocketStatusToOrderStatus,
  canApplyShiprocketOrderStatus
} = require('../utils/shiprocketWebhook');

test('builds a Shiprocket order payload from the stored order', () => {
  const payload = buildShiprocketPayload({
    id: '6ec7c876-1682-4ae8-a810-7a7b332a0f30',
    user_name: 'Customer',
    user_email: 'customer@example.com',
    payment_method: 'cod',
    total: 1150,
    delivery: {
      fullName: 'Customer Name',
      phone: '9876543210',
      email: 'customer@example.com',
      country: 'India',
      countryCode: 'IN',
      address: 'Main Road',
      city: 'Ateli',
      state: 'Haryana',
      pincode: '123021'
    },
    items: [{
      product_id: 'product-1',
      name: 'Product',
      price: 1000,
      qty: 1
    }]
  }, {
    SHIPROCKET_PICKUP_LOCATION: 'Main Warehouse',
    SHIPROCKET_PACKAGE_LENGTH_CM: '10',
    SHIPROCKET_PACKAGE_BREADTH_CM: '10',
    SHIPROCKET_PACKAGE_HEIGHT_CM: '10',
    SHIPROCKET_PACKAGE_WEIGHT_KG: '0.5'
  });

  assert.equal(payload.order_id, '6ec7c876-1682-4ae8-a810-7a7b332a0f30');
  assert.equal(payload.payment_method, 'COD');
  assert.equal(payload.shipping_charges, 150);
});

test('reads Shiprocket order, shipment, and label results', () => {
  assert.deepEqual(
    getShiprocketCreateResult({
      status_code: 1,
      data: { order_id: 123, shipment_id: 456 }
    }),
    { orderId: '123', shipmentId: '456' }
  );
  assert.deepEqual(
    getShiprocketAssignmentResult({
      awb_assign_status: 1,
      response: {
        data: {
          awb_code: 'AWB123',
          courier_name: 'Test Courier'
        }
      }
    }),
    { awb: 'AWB123', courier: 'Test Courier' }
  );
  assert.equal(
    getShiprocketLabelUrl({
      label_created: 1,
      data: { label_url: 'https://example.com/label.pdf' }
    }),
    'https://example.com/label.pdf'
  );
});

test('normalizes Shiprocket webhooks and maps delivery statuses', () => {
  const event = normalizeShiprocketWebhook({
    order_id: '6ec7c876-1682-4ae8-a810-7a7b332a0f30',
    sr_order_id: '123',
    shipment_status: 'IN_TRANSIT',
    awb: 'AWB123'
  });
  assert.equal(event.orderId, '6ec7c876-1682-4ae8-a810-7a7b332a0f30');
  assert.equal(mapShiprocketStatusToOrderStatus(event.status), 'Shipped');
  assert.equal(canApplyShiprocketOrderStatus('Pending', 'Shipped'), true);
  assert.equal(canApplyShiprocketOrderStatus('Payment Verified', 'Delivered'), true);
  assert.equal(canApplyShiprocketOrderStatus('Payment Verification Pending', 'Shipped'), false);
});

test('reports missing Shiprocket credentials explicitly', async () => {
  const previousEmail = process.env.SHIPROCKET_EMAIL;
  const previousPassword = process.env.SHIPROCKET_PASSWORD;
  delete process.env.SHIPROCKET_EMAIL;
  delete process.env.SHIPROCKET_PASSWORD;
  try {
    await assert.rejects(
      verifyShiprocketConnection(),
      /Shiprocket API credentials are not configured/
    );
  } finally {
    if (previousEmail === undefined) delete process.env.SHIPROCKET_EMAIL;
    else process.env.SHIPROCKET_EMAIL = previousEmail;
    if (previousPassword === undefined) delete process.env.SHIPROCKET_PASSWORD;
    else process.env.SHIPROCKET_PASSWORD = previousPassword;
  }
});
