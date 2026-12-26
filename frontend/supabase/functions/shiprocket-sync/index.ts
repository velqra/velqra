import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  buildShiprocketPayload,
  getShiprocketAssignmentResult,
  getShiprocketCreateResult,
  getShiprocketErrorMessage,
  isAmbiguousShiprocketError,
  validateShiprocketPickupLocation,
  shiprocketApiUrl
} from '../_shared/shiprocket.mjs';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

const timingSafeEqual = (left: string, right: string) => {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let index = 0; index < a.length; index += 1) mismatch |= a[index] ^ b[index];
  return mismatch === 0;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

const retryAt = (attempt: number) =>
  new Date(Date.now() + Math.min(60, 2 ** Math.min(attempt, 5)) * 60_000).toISOString();

const providerRequest = async (
  path: string,
  token: string,
  options: { method?: string; body?: unknown } = {}
) => {
  const response = await fetch(`${shiprocketApiUrl}${path}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {})
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(20_000)
  });
  let data: any = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { response, data };
};

const getToken = async () => {
  const email = Deno.env.get('SHIPROCKET_EMAIL')?.trim();
  const password = Deno.env.get('SHIPROCKET_PASSWORD');
  if (!email || !password) throw new Error('Shiprocket API credentials are not configured');
  const response = await fetch(`${shiprocketApiUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(15_000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.token !== 'string' || !data.token) {
    throw new Error(getShiprocketErrorMessage(response.status, data, 'Shiprocket authentication failed'));
  }
  return data.token as string;
};

const recoverExistingOrder = async (order: Record<string, any>, token: string) => {
  const search = encodeURIComponent(String(order.id));
  const { response, data } = await providerRequest(`/orders?search=${search}`, token);
  if (!response.ok) {
    throw new Error(getShiprocketErrorMessage(response.status, data, 'Could not reconcile Shiprocket order'));
  }
  const candidates = [
    ...(Array.isArray(data?.data) ? data.data : []),
    ...(Array.isArray(data?.data?.data) ? data.data.data : [])
  ];
  const match = candidates.find((candidate: Record<string, any>) =>
    String(candidate.channel_order_id || candidate.order_id || '') === String(order.id)
  );
  if (!match) return null;
  const shipment = Array.isArray(match.shipments) ? match.shipments[0] : match.shipments;
  const orderId = match.id || match.order_id;
  const shipmentId = match.shipment_id || shipment?.id;
  return orderId && shipmentId
    ? { orderId: String(orderId), shipmentId: String(shipmentId) }
    : null;
};

const recoverShipmentAssignment = async (shipmentId: string, token: string) => {
  const { response, data } = await providerRequest(`/shipments/${shipmentId}`, token);
  if (!response.ok) {
    throw new Error(getShiprocketErrorMessage(
      response.status,
      data,
      'Could not reconcile Shiprocket shipment'
    ));
  }
  const shipment = data?.data || {};
  const awb = String(shipment.awb || '').trim();
  const courier = String(shipment.courier || '').trim();
  return awb && courier
    ? {
        awb,
        courier,
        trackingUrl: `https://shiprocket.co/tracking/${encodeURIComponent(awb)}`
      }
    : null;
};

const validatePickupLocation = async (token: string) => {
  const configuredLocation = Deno.env.get('SHIPROCKET_PICKUP_LOCATION')?.trim();
  if (!configuredLocation) {
    throw new Error('SHIPROCKET_PICKUP_LOCATION must match a location in Shiprocket');
  }
  const response = await providerRequest('/settings/company/pickup', token);
  if (!response.response.ok) {
    throw new Error(getShiprocketErrorMessage(
      response.response.status,
      response.data,
      'Could not validate Shiprocket pickup location'
    ));
  }
  validateShiprocketPickupLocation(response.data, configuredLocation);
};

const assignCourier = async (
  order: Record<string, any>,
  token: string,
  shipmentId: string
) => {
  const pickupPincode = Deno.env.get('SHIPROCKET_PICKUP_PINCODE')?.trim();
  if (!pickupPincode || !/^\d{6}$/.test(pickupPincode)) {
    throw new Error('SHIPROCKET_PICKUP_PINCODE must be configured as a six-digit pincode');
  }
  const weight = Number(Deno.env.get('SHIPROCKET_PACKAGE_WEIGHT_KG'));
  const query = new URLSearchParams({
    pickup_postcode: pickupPincode,
    delivery_postcode: String(order.delivery?.pincode || ''),
    weight: String(weight),
    cod: order.payment_method === 'cod' ? '1' : '0',
    declared_value: String(order.total),
    is_return: '0',
    length: String(Deno.env.get('SHIPROCKET_PACKAGE_LENGTH_CM')),
    breadth: String(Deno.env.get('SHIPROCKET_PACKAGE_BREADTH_CM')),
    height: String(Deno.env.get('SHIPROCKET_PACKAGE_HEIGHT_CM'))
  });
  const serviceability = await providerRequest(
    `/courier/serviceability/?${query.toString()}`,
    token
  );
  if (!serviceability.response.ok) {
    throw new Error(getShiprocketErrorMessage(
      serviceability.response.status,
      serviceability.data,
      'Courier serviceability lookup failed'
    ));
  }

  const serviceData = serviceability.data?.data || {};
  const couriers = Array.isArray(serviceData.available_courier_companies)
    ? serviceData.available_courier_companies
    : [];
  const recommendedId = serviceData.recommended_courier_company_id;
  const availableCouriers = couriers.filter((item: Record<string, any>) =>
    Number(item.blocked) !== 1 &&
    (order.payment_method !== 'cod' || Number(item.cod) === 1)
  );
  const courier = availableCouriers.find((item: Record<string, any>) =>
    recommendedId && String(item.courier_company_id) === String(recommendedId)
  ) || availableCouriers[0];
  const courierId = courier?.courier_company_id;
  if (!courier || !courierId) {
    throw new Error('Shiprocket has no recommended courier for this shipment');
  }

  const assignment = await providerRequest('/courier/assign/awb', token, {
    method: 'POST',
    body: {
      shipment_id: Number(shipmentId),
      courier_id: Number(courierId),
      is_return: 0
    }
  });
  if (!assignment.response.ok) {
    throw new Error(getShiprocketErrorMessage(
      assignment.response.status,
      assignment.data,
      'AWB assignment failed'
    ));
  }
  const assigned = getShiprocketAssignmentResult(assignment.data);
  const courierName = assigned.courier || courier.courier_name || '';
  return {
    awb: assigned.awb,
    courier: courierName,
    trackingUrl: `https://shiprocket.co/tracking/${encodeURIComponent(assigned.awb)}`
  };
};

Deno.serve(async (request) => {
  if (request.method !== 'POST') return json({ status: 'invalid_method' }, 405);

  const configuredToken = Deno.env.get('SHIPROCKET_SYNC_TOKEN') || '';
  const providedToken = request.headers.get('x-shiprocket-sync-token') || '';
  if (!configuredToken || !timingSafeEqual(providedToken, configuredToken)) {
    return json({ status: 'unauthorized' }, 401);
  }

  let body: Record<string, any>;
  try {
    body = await request.json();
  } catch {
    return json({ status: 'invalid_request' }, 400);
  }
  if (typeof body.orderId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.orderId)) {
    return json({ status: 'invalid_order_id' }, 400);
  }

  const { data: claim, error: claimError } = await supabase.rpc('claim_shiprocket_sync', {
    p_order_id: body.orderId,
    p_retry: body.retry === true,
    p_force: body.force === true
  });
  if (claimError) {
    console.error('Could not claim Shiprocket sync:', claimError.message);
    return json({ status: 'failed', error: 'Could not safely claim order for synchronization' }, 503);
  }
  if (claim?.status !== 'claimed') return json(claim || { status: 'failed' });

  const order = claim.order;
  let createdOrderId = order.shiprocket_order_id || null;
  let shipmentId = order.shiprocket_shipment_id || null;
  let createRequestStarted = false;
  let recoveryRequestStarted = false;
  let assignmentRequestStarted = false;
  let assignmentVerified = false;
  let finalSaveStarted = false;
  let finalSaveSucceeded = false;
  let recoveryRequired = claim.recoveryRequired === true;
  try {
    const env = {
      SHIPROCKET_DEFAULT_EMAIL: Deno.env.get('SHIPROCKET_DEFAULT_EMAIL') || '',
      SHIPROCKET_PICKUP_LOCATION: Deno.env.get('SHIPROCKET_PICKUP_LOCATION') || '',
      SHIPROCKET_PACKAGE_LENGTH_CM: Deno.env.get('SHIPROCKET_PACKAGE_LENGTH_CM') || '',
      SHIPROCKET_PACKAGE_BREADTH_CM: Deno.env.get('SHIPROCKET_PACKAGE_BREADTH_CM') || '',
      SHIPROCKET_PACKAGE_HEIGHT_CM: Deno.env.get('SHIPROCKET_PACKAGE_HEIGHT_CM') || '',
      SHIPROCKET_PACKAGE_WEIGHT_KG: Deno.env.get('SHIPROCKET_PACKAGE_WEIGHT_KG') || ''
    };
    const token = await getToken();

    if (!createdOrderId || !shipmentId) {
      if (recoveryRequired) {
        recoveryRequestStarted = true;
        const recovered = await recoverExistingOrder(order, token);
        if (recovered) {
          createdOrderId = recovered.orderId;
          shipmentId = recovered.shipmentId;
        }
      }

      if (!createdOrderId || !shipmentId) {
        await validatePickupLocation(token);
        const payload = buildShiprocketPayload(order, env);
        createRequestStarted = true;
        const { response, data } = await providerRequest('/orders/create/adhoc', token, {
          method: 'POST',
          body: payload
        });
        if (!response.ok) {
          const error = getShiprocketErrorMessage(response.status, data);
          const ambiguous = response.status === 429 || response.status >= 500 ||
            /already exists|duplicate/i.test(error);
          const { error: saveError } = await supabase.from('orders')
            .update({
              shiprocket_status: ambiguous ? 'reconciliation_required' : 'failed',
              shiprocket_error: error,
              shiprocket_next_retry_at: ambiguous
                ? retryAt(Number(order.shiprocket_attempt_count) || 1)
                : null,
              updated_at: new Date().toISOString()
            })
            .eq('id', order.id)
            .eq('shiprocket_status', 'processing');
          if (saveError) {
            console.error('Could not save Shiprocket failure:', saveError.message);
            return json({ status: 'processing', error: 'Could not save the provider failure state' });
          }
          return json({
            status: ambiguous ? 'reconciliation_required' : 'failed',
            error
          });
        }

        const created = getShiprocketCreateResult(data);
        createdOrderId = created.orderId;
        shipmentId = created.shipmentId;

        const { data: savedIds, error: saveIdsError } = await supabase.from('orders')
          .update({
            shiprocket_order_id: createdOrderId,
            shiprocket_shipment_id: shipmentId,
            shiprocket_status: 'processing',
            shiprocket_error: null,
            updated_at: new Date().toISOString()
          })
          .eq('id', order.id)
          .eq('shiprocket_status', 'processing')
          .select('id')
          .maybeSingle();
        if (saveIdsError || !savedIds) {
          console.error(
            'Shiprocket accepted the order but IDs could not be stored:',
            saveIdsError?.message || 'order was not claimable'
          );
          return json({
            status: 'reconciliation_required',
            error: 'Shiprocket accepted the order; ID storage needs reconciliation'
          }, 503);
        }
      }
    }

    let assignment = null;
    if (recoveryRequired && createdOrderId && shipmentId) {
      recoveryRequestStarted = true;
      assignment = await recoverShipmentAssignment(shipmentId, token);
    }
    if (!assignment) {
      assignmentRequestStarted = true;
      assignment = await assignCourier(order, token, shipmentId);
    }
    assignmentVerified = true;
    finalSaveStarted = true;
    const { data: savedOrder, error: finalSaveError } = await supabase.from('orders')
      .update({
        shiprocket_status: 'created',
        shiprocket_order_id: createdOrderId,
        shiprocket_shipment_id: shipmentId,
        shiprocket_awb: assignment.awb,
        shiprocket_courier: assignment.courier,
        shiprocket_tracking_url: assignment.trackingUrl,
        shiprocket_error: null,
        shiprocket_next_retry_at: null,
        updated_at: new Date().toISOString()
      })
      .eq('id', order.id)
      .eq('shiprocket_status', 'processing')
      .select('id')
      .maybeSingle();
    if (finalSaveError) throw finalSaveError;
    if (!savedOrder) throw new Error('Shipment was created but its final status could not be stored');
    finalSaveSucceeded = true;

    return json({
      status: 'created',
      orderId: createdOrderId,
      shipmentId,
      awb: assignment.awb,
      courier: assignment.courier,
      trackingUrl: assignment.trackingUrl
    });
  } catch (error) {
    const caughtError = error as Error;
    const message = String(caughtError?.message || 'Shiprocket synchronization failed')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .slice(0, 500);
    const missingConfiguration =
      /credentials are not configured|must be configured|must match a location|does not match/i.test(message);
    const uncertain = (
      (recoveryRequired || createRequestStarted) &&
      !createdOrderId &&
      !shipmentId
    ) || (
      assignmentRequestStarted &&
      !assignmentVerified &&
      isAmbiguousShiprocketError(message)
    ) || (
      recoveryRequestStarted &&
      isAmbiguousShiprocketError(message)
    ) || (
      finalSaveStarted &&
      !finalSaveSucceeded &&
      assignmentVerified
    );
    const safelyRetryable = !missingConfiguration &&
      !uncertain &&
      !/HTTP 4\d\d/.test(message);
    const { data: savedFailureState, error: saveError } = await supabase.from('orders')
      .update({
        shiprocket_status: missingConfiguration
          ? 'not_configured'
          : uncertain
            ? 'reconciliation_required'
            : 'failed',
        shiprocket_order_id: createdOrderId,
        shiprocket_shipment_id: shipmentId,
        shiprocket_error: message,
        shiprocket_next_retry_at: missingConfiguration
          ? null
          : uncertain || createdOrderId || safelyRetryable
            ? retryAt(Number(order.shiprocket_attempt_count) || 1)
            : null,
        updated_at: new Date().toISOString()
      })
      .eq('id', order.id)
      .eq('shiprocket_status', 'processing')
      .select('id')
      .maybeSingle();
    if (saveError || !savedFailureState) {
      console.error(
        'Could not save Shiprocket error state:',
        saveError?.message || 'order was not claimable'
      );
      return json({
        status: 'processing',
        error: 'Shiprocket state could not be stored safely',
        orderId: createdOrderId,
        shipmentId
      });
    }
    console.error(`Shiprocket sync failed for ${order.id}: ${message}`);
    return json({
      status: missingConfiguration
        ? 'not_configured'
        : uncertain
          ? 'reconciliation_required'
          : 'failed',
      error: message,
      orderId: createdOrderId,
      shipmentId
    }, 200);
  }
});
