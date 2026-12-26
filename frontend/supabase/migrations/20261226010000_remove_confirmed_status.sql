update public.orders
  set status = case
      when payment_method = 'online' then 'Payment Verified'
      else 'Pending'
    end,
      status_history = (
        select coalesce(jsonb_agg(entry), '[]'::jsonb)
        from jsonb_array_elements(
          case
            when jsonb_typeof(status_history) = 'array' then status_history
            else '[]'::jsonb
          end
        ) as entry
        where entry->>'status' is distinct from 'Confirmed'
      ),
      updated_at = now()
  where status = 'Confirmed';

update public.orders
  set status_history = (
    select coalesce(jsonb_agg(entry), '[]'::jsonb)
    from jsonb_array_elements(
      case
        when jsonb_typeof(status_history) = 'array' then status_history
        else '[]'::jsonb
      end
    ) as entry
    where entry->>'status' is distinct from 'Confirmed'
  ),
  updated_at = now()
  where status_history @> '[{"status":"Confirmed"}]'::jsonb;
