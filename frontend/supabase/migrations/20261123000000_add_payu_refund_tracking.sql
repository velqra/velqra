alter table public.return_requests
  add column if not exists refund_request_token text,
  add column if not exists refund_request_id text,
  add column if not exists refund_mihpayid text,
  add column if not exists refund_provider_status text,
  add column if not exists refund_provider_message text,
  add column if not exists refund_completed_at timestamptz;

create unique index if not exists return_requests_refund_request_token_unique
  on public.return_requests (refund_request_token)
  where refund_request_token is not null;
