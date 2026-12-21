alter table public.orders
  add column if not exists shiprocket_tracking_status text,
  add column if not exists shiprocket_tracking_updated_at timestamptz,
  add column if not exists shiprocket_awb text,
  add column if not exists shiprocket_courier text;
