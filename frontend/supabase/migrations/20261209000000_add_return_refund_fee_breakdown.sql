alter table public.return_requests
  add column if not exists refund_subtotal numeric(12, 2) not null default 0 check (refund_subtotal >= 0),
  add column if not exists return_shipping_fee numeric(12, 2) not null default 0 check (return_shipping_fee >= 0),
  add column if not exists payment_processing_fee numeric(12, 2) not null default 0 check (payment_processing_fee >= 0);
