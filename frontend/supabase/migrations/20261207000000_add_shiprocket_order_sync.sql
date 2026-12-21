alter table public.orders
  add column if not exists shiprocket_status text not null default 'not_created',
  add column if not exists shiprocket_order_id text,
  add column if not exists shiprocket_shipment_id text,
  add column if not exists shiprocket_error text;

create unique index if not exists orders_shiprocket_order_id_unique_idx
  on public.orders (shiprocket_order_id)
  where shiprocket_order_id is not null;
