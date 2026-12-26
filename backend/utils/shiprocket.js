const createShiprocketOrder = async (
  order,
  { supabase, retry = false, force = false } = {}
) => {
  if (!order?.id) {
    throw new Error('Order ID is required for Shiprocket synchronization');
  }
  if (!supabase?.functions) {
    throw new Error('Supabase Edge Functions are not configured');
  }

  const { data, error } = await supabase.functions.invoke('shiprocket-sync', {
    body: { orderId: order.id, retry, force },
    headers: {
      'x-shiprocket-sync-token': process.env.SHIPROCKET_SYNC_TOKEN || ''
    }
  });

  if (error) {
    const status = Number(error?.context?.status || error?.status);
    const statusText = Number.isFinite(status) && status > 0
      ? ` with HTTP ${status}`
      : '';
    throw new Error(
      `Shiprocket Edge Function request failed${statusText}: ${error.message}`
    );
  }
  if (!data || typeof data.status !== 'string') {
    throw new Error('Shiprocket Edge Function returned an invalid response');
  }

  return data;
};

const getShiprocketErrorMessage = (error) => {
  const message = String(error?.message || 'Shiprocket request failed')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  return message.slice(0, 500);
};

module.exports = { createShiprocketOrder, getShiprocketErrorMessage };
