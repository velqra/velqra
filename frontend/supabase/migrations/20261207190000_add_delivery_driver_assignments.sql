alter table public.orders
  add column if not exists delivery_person_id uuid
    references public.users (id) on delete set null;

create index if not exists orders_delivery_person_status_idx
  on public.orders (delivery_person_id, status, updated_at desc);
