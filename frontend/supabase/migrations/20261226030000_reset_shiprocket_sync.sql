begin;

drop trigger if exists trg_shiprocket_order_change on public.orders;

drop function if exists public.handle_shiprocket_order_change() cascade;
drop function if exists public.enqueue_shiprocket_sync(uuid, boolean, boolean) cascade;
drop function if exists public.claim_shiprocket_sync(uuid, boolean, boolean) cascade;
drop function if exists public.claim_shiprocket_sync(uuid) cascade;
drop function if exists public.process_shiprocket_webhook(text, uuid, text, text, text, text, text) cascade;

drop table if exists public.shiprocket_webhook_events cascade;

alter table public.orders
  drop column if exists shiprocket_status,
  drop column if exists shiprocket_order_id,
  drop column if exists shiprocket_shipment_id,
  drop column if exists shiprocket_error,
  drop column if exists shiprocket_tracking_status,
  drop column if exists shiprocket_tracking_updated_at,
  drop column if exists shiprocket_awb,
  drop column if exists shiprocket_courier,
  drop column if exists shiprocket_tracking_url,
  drop column if exists shiprocket_label_url,
  drop column if exists shiprocket_attempt_count,
  drop column if exists shiprocket_last_attempt_at,
  drop column if exists shiprocket_next_retry_at;

alter table public.orders
  add column shiprocket_status text not null default 'not_created',
  add column shiprocket_order_id text,
  add column shiprocket_shipment_id text,
  add column shiprocket_error text,
  add column shiprocket_tracking_status text,
  add column shiprocket_tracking_updated_at timestamptz,
  add column shiprocket_awb text,
  add column shiprocket_courier text,
  add column shiprocket_tracking_url text,
  add column shiprocket_label_url text,
  add column shiprocket_attempt_count integer not null default 0,
  add column shiprocket_last_attempt_at timestamptz,
  add column shiprocket_next_retry_at timestamptz;

create unique index orders_shiprocket_order_id_unique_idx
  on public.orders (shiprocket_order_id)
  where shiprocket_order_id is not null;

create index orders_shiprocket_retry_idx
  on public.orders (shiprocket_status, shiprocket_next_retry_at)
  where shiprocket_status in ('not_created', 'failed', 'reconciliation_required', 'created');

create table public.shiprocket_webhook_events (
  event_id text primary key check (event_id ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now()
);

alter table public.shiprocket_webhook_events enable row level security;
revoke all on public.shiprocket_webhook_events from public, anon, authenticated;
grant all on public.shiprocket_webhook_events to service_role;

create function public.claim_shiprocket_sync(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
begin
  select * into v_order
    from public.orders
    where id = p_order_id
    for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_order.shiprocket_order_id is not null and
     v_order.shiprocket_shipment_id is not null and
     v_order.shiprocket_awb is not null and
     v_order.shiprocket_label_url is not null then
    if v_order.shiprocket_status is distinct from 'created' then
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
      'shipmentId', v_order.shiprocket_shipment_id,
      'awb', v_order.shiprocket_awb,
      'courier', v_order.shiprocket_courier,
      'trackingUrl', v_order.shiprocket_tracking_url,
      'labelUrl', v_order.shiprocket_label_url
    );
  end if;

  if v_order.shiprocket_status = 'processing' and
     v_order.shiprocket_last_attempt_at > now() - interval '2 minutes' then
    return jsonb_build_object('status', 'processing');
  end if;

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
    'order', to_jsonb(v_order)
  );
end;
$$;

create function public.process_shiprocket_webhook(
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

  select * into v_order
    from public.orders
    where id = p_order_id
    for update;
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
          case
            when jsonb_typeof(v_order.status_history) = 'array'
              then v_order.status_history
            else '[]'::jsonb
          end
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
        'Pending', 'Payment Verified', 'Shipped'
      )) or
      (v_next_status = 'Delivered' and v_order.status in (
        'Pending', 'Payment Verified', 'Shipped', 'Delivered'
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

revoke all on function public.claim_shiprocket_sync(uuid) from public, anon, authenticated;
revoke all on function public.process_shiprocket_webhook(text, uuid, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_shiprocket_sync(uuid) to service_role;
grant execute on function public.process_shiprocket_webhook(text, uuid, text, text, text, text, text)
  to service_role;

commit;
