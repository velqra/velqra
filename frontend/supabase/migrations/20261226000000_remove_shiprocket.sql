drop trigger if exists trg_shiprocket_order_change on public.orders;

drop function if exists public.handle_shiprocket_order_change();
drop function if exists public.enqueue_shiprocket_sync(uuid, boolean, boolean);
drop function if exists public.claim_shiprocket_sync(uuid, boolean, boolean);
drop function if exists public.process_shiprocket_webhook(text, uuid, text, text, text, text, text);

drop table if exists public.shiprocket_webhook_events;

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
  drop column if exists shiprocket_attempt_count,
  drop column if exists shiprocket_last_attempt_at,
  drop column if exists shiprocket_next_retry_at;
