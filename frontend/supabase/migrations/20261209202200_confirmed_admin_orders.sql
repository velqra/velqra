update public.orders
  set status = case when status = 'Pending' then 'Confirmed' else status end,
      status_history = case
        when status_history @> '[{"status":"Confirmed"}]'::jsonb then status_history
        else (
          case
            when jsonb_typeof(status_history) = 'array' then status_history
            else '[]'::jsonb
          end
        ) || jsonb_build_array(jsonb_build_object(
          'status', 'Confirmed',
          'timestamp', coalesce(created_at, now()),
          'updatedBy', 'Customer OTP',
          'details', 'Order confirmation OTP verified'
        ))
      end,
      updated_at = case when status = 'Pending' then now() else updated_at end
  where payment_method = 'cod'
    and (status = 'Pending' or not (status_history @> '[{"status":"Confirmed"}]'::jsonb));

update public.orders
  set status = 'Confirmed',
      status_history = (
        case
          when jsonb_typeof(status_history) = 'array' then status_history
          else '[]'::jsonb
        end
      ) || jsonb_build_array(jsonb_build_object(
        'status', 'Confirmed',
        'timestamp', coalesce(updated_at, now()),
        'updatedBy', 'PayU',
        'details', 'PayU payment verified'
      )),
      updated_at = now()
  where payment_method = 'online'
    and status = 'Payment Verified';

create or replace function public.confirm_order_payment(
  p_order_id uuid,
  p_reference_id text,
  p_mihpayid text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_history jsonb;
  v_paid boolean;
begin
  select * into v_order
    from public.orders
    where id = p_order_id
    for update;
  if not found then
    raise exception 'Order not found';
  end if;

  if jsonb_typeof(v_order.status_history) = 'array' then
    select exists (
      select 1
        from jsonb_array_elements(v_order.status_history) as entry
        where entry->>'status' = 'Payment Verified'
          and entry->>'updatedBy' = 'PayU'
    ) into v_paid;
  else
    v_paid := false;
  end if;
  if v_paid then
    return jsonb_build_object('order', to_jsonb(v_order), 'updated', false);
  end if;
  if v_order.status <> 'Payment Verification Pending' or
     v_order.reference_id is distinct from p_reference_id then
    return jsonb_build_object('order', to_jsonb(v_order), 'updated', false);
  end if;

  if not v_order.stock_reserved then
    if v_order.stock_held then
      update public.orders
        set stock_held = false
        where id = p_order_id;
    end if;
    perform public.adjust_order_stock(v_order.items, p_order_id, true, false);
  end if;

  v_history := case
    when jsonb_typeof(v_order.status_history) = 'array' then v_order.status_history
    else '[]'::jsonb
  end;
  v_history := v_history || jsonb_build_array(jsonb_build_object(
    'status', 'Payment Verified',
    'timestamp', now(),
    'updatedBy', 'PayU',
    'details', 'PayU ID: ' || coalesce(nullif(p_mihpayid, ''), 'N/A')
  ), jsonb_build_object(
    'status', 'Confirmed',
    'timestamp', now(),
    'updatedBy', 'PayU',
    'details', 'Payment captured and order confirmed'
  ));

  update public.orders
    set status = 'Confirmed',
        status_history = v_history,
        stock_reserved = true,
        stock_held = false,
        updated_at = now()
    where id = p_order_id
    returning * into v_order;
  return jsonb_build_object('order', to_jsonb(v_order), 'updated', true);
end;
$$;

revoke all on function public.confirm_order_payment(uuid, text, text) from public, anon, authenticated;
grant execute on function public.confirm_order_payment(uuid, text, text) to service_role;
