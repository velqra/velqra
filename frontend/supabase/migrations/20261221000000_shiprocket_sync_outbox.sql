alter table public.orders
  add column if not exists shiprocket_attempt_count integer not null default 0,
  add column if not exists shiprocket_last_attempt_at timestamptz,
  add column if not exists shiprocket_next_retry_at timestamptz,
  add column if not exists shiprocket_tracking_url text;

create index if not exists orders_shiprocket_retry_idx
  on public.orders (shiprocket_status, shiprocket_next_retry_at)
  where shiprocket_status in ('not_created', 'failed', 'reconciliation_required', 'created');

create table if not exists public.shiprocket_webhook_events (
  event_id text primary key check (event_id ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now()
);

alter table public.shiprocket_webhook_events enable row level security;
revoke all on public.shiprocket_webhook_events from public, anon, authenticated;
grant all on public.shiprocket_webhook_events to service_role;

create or replace function public.claim_shiprocket_sync(
  p_order_id uuid,
  p_retry boolean default false,
  p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_online_verified boolean := false;
  v_recovery_required boolean := false;
begin
  select * into v_order
    from public.orders
    where id = p_order_id
    for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_order.shiprocket_status = 'processing' and
     v_order.shiprocket_last_attempt_at > now() - interval '2 minutes' then
    return jsonb_build_object('status', 'processing');
  end if;

  if v_order.payment_method = 'online' then
    select exists (
      select 1
        from jsonb_array_elements(
          case when jsonb_typeof(v_order.status_history) = 'array'
            then v_order.status_history else '[]'::jsonb end
        ) as entry
        where entry->>'status' = 'Payment Verified'
          and entry->>'updatedBy' = 'PayU'
    ) into v_online_verified;
  end if;

  if v_order.status not in ('Pending', 'Payment Verified', 'Confirmed') or
     (v_order.payment_method = 'online' and not v_online_verified) or
     v_order.payment_method not in ('cod', 'online') then
    return jsonb_build_object('status', 'not_eligible');
  end if;

  if v_order.shiprocket_order_id is not null and
     v_order.shiprocket_shipment_id is not null and
     v_order.shiprocket_awb is not null then
    if v_order.shiprocket_status = 'processing' then
      update public.orders
        set shiprocket_status = 'created',
            shiprocket_next_retry_at = null,
            shiprocket_error = null,
            updated_at = now()
        where id = p_order_id;
    end if;
    return jsonb_build_object(
      'status', 'created',
      'orderId', v_order.shiprocket_order_id,
      'shipmentId', v_order.shiprocket_shipment_id
    );
  end if;

  if not p_retry and v_order.shiprocket_status not in ('not_created', 'not_configured') then
    return jsonb_build_object('status', coalesce(v_order.shiprocket_status, 'not_created'));
  end if;
  if p_retry and v_order.shiprocket_status not in (
      'not_created', 'not_configured', 'failed', 'reconciliation_required', 'created', 'processing'
    ) then
    return jsonb_build_object('status', coalesce(v_order.shiprocket_status, 'not_created'));
  end if;
  if not p_force and v_order.shiprocket_next_retry_at is not null and
     v_order.shiprocket_next_retry_at > now() then
    return jsonb_build_object('status', 'retry_scheduled');
  end if;

  v_recovery_required := v_order.shiprocket_status in ('reconciliation_required', 'processing');
  update public.orders
    set shiprocket_status = 'processing',
        shiprocket_attempt_count = shiprocket_attempt_count + 1,
        shiprocket_last_attempt_at = now(),
        shiprocket_next_retry_at = null,
        shiprocket_error = null,
        updated_at = now()
    where id = p_order_id
    returning * into v_order;

  return jsonb_build_object(
    'status', 'claimed',
    'recoveryRequired', v_recovery_required,
    'order', to_jsonb(v_order)
  );
end;
$$;

create or replace function public.process_shiprocket_webhook(
  p_event_id text,
  p_order_id uuid,
  p_shiprocket_order_id text,
  p_status text,
  p_awb text,
  p_courier text,
  p_tracking_url text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_inserted_event text;
  v_next_status text;
  v_status_changed boolean := false;
  v_paid boolean := false;
  v_history jsonb;
  v_normalized_status text;
begin
  insert into public.shiprocket_webhook_events (event_id)
    values (p_event_id)
    on conflict (event_id) do nothing
    returning event_id into v_inserted_event;
  if v_inserted_event is null then
    return jsonb_build_object('status', 'duplicate');
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.shiprocket_order_id is distinct from p_shiprocket_order_id then
    return jsonb_build_object('status', 'ignored');
  end if;

  v_normalized_status := upper(regexp_replace(trim(p_status), '[_-]+', ' ', 'g'));
  if v_normalized_status in (
      'PICKED UP', 'SHIPPED', 'IN TRANSIT', 'OUT FOR DELIVERY', 'DELIVERY ATTEMPTED'
    ) then
    v_next_status := 'Shipped';
  elsif v_normalized_status in ('DELIVERED', 'DELIVERED TO CONSIGNEE') then
    v_next_status := 'Delivered';
  end if;

  if v_order.payment_method = 'online' then
    select exists (
      select 1
        from jsonb_array_elements(
          case when jsonb_typeof(v_order.status_history) = 'array'
            then v_order.status_history else '[]'::jsonb end
        ) as entry
        where entry->>'status' = 'Payment Verified'
          and entry->>'updatedBy' = 'PayU'
    ) into v_paid;
  else
    v_paid := true;
  end if;

  v_status_changed := coalesce(
    v_paid and (
      (v_next_status = 'Shipped' and v_order.status in (
        'Pending', 'Payment Verified', 'Confirmed', 'Shipped'
      )) or
      (v_next_status = 'Delivered' and v_order.status in (
        'Pending', 'Payment Verified', 'Confirmed', 'Shipped', 'Delivered'
      ))
    ) and v_next_status is distinct from v_order.status,
    false
  );

  v_history := case
    when jsonb_typeof(v_order.status_history) = 'array' then v_order.status_history
    else '[]'::jsonb
  end;
  if v_status_changed then
    v_history := v_history || jsonb_build_array(jsonb_build_object(
      'status', v_next_status,
      'timestamp', now(),
      'updatedBy', 'Shiprocket',
      'trackingStatus', p_status
    ));
  end if;

  update public.orders
    set status = case when v_status_changed then v_next_status else status end,
        status_history = v_history,
        shiprocket_tracking_status = p_status,
        shiprocket_tracking_updated_at = now(),
        shiprocket_awb = coalesce(nullif(p_awb, ''), shiprocket_awb),
        shiprocket_courier = coalesce(nullif(p_courier, ''), shiprocket_courier),
        shiprocket_tracking_url = coalesce(nullif(p_tracking_url, ''), shiprocket_tracking_url),
        updated_at = now()
    where id = p_order_id;

  return jsonb_build_object(
    'status', 'updated',
    'orderStatus', case when v_status_changed then v_next_status else v_order.status end,
    'trackingStatus', p_status,
    'statusChanged', v_status_changed
  );
end;
$$;

revoke all on function public.claim_shiprocket_sync(uuid, boolean, boolean) from public, anon, authenticated;
revoke all on function public.process_shiprocket_webhook(text, uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.claim_shiprocket_sync(uuid, boolean, boolean) to service_role;
grant execute on function public.process_shiprocket_webhook(text, uuid, text, text, text, text, text) to service_role;
