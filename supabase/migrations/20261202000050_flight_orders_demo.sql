-- Flights on WhatsApp (2 Dec): airline ticket "orders" from the demo ticket search. Nothing is charged or issued:
-- there is no ticketing partner yet (e.g. Duffel) and selling tickets needs an agency licence. Kept so the team can
-- see what passengers ask for, and so the demo booking code is stable.
create table if not exists public.flight_orders (
  id              uuid primary key default gen_random_uuid(),
  operator_id     uuid not null references public.operators(id),
  wa_id           text not null,
  passenger_name  text not null check (char_length(passenger_name) between 1 and 80),
  passengers      int not null default 1 check (passengers between 1 and 9),
  origin          text not null check (origin ~ '^[A-Z]{3}$'),
  destination     text not null check (destination ~ '^[A-Z]{3}$'),
  flight          text not null,
  airline         text,
  departs_at      timestamptz not null,
  arrives_at      timestamptz not null,
  total_minor     bigint not null check (total_minor >= 0),
  currency        text not null default 'USD',
  pnr             text not null,
  is_demo         boolean not null default true,
  created_at      timestamptz not null default now()
);
create index if not exists flight_orders_operator_created on public.flight_orders (operator_id, created_at desc);
alter table public.flight_orders enable row level security;
-- Desk staff of the operator can read them.
drop policy if exists flight_orders_staff_read on public.flight_orders;
create policy flight_orders_staff_read on public.flight_orders for select to authenticated
  using (exists (select 1 from public.memberships m where m.operator_id = flight_orders.operator_id and m.user_id = auth.uid() and m.active));

create or replace function public.wa_flight_order_demo(p_operator uuid, p_wa_id text, p_order jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_pnr text; v_id uuid := gen_random_uuid();
begin
  -- 6 letters/digits like an airline booking code (no pgcrypto needed).
  select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '') into v_pnr from generate_series(1, 6);
  insert into public.flight_orders (id, operator_id, wa_id, passenger_name, passengers, origin, destination, flight, airline,
                                    departs_at, arrives_at, total_minor, currency, pnr, is_demo)
  values (v_id, p_operator, p_wa_id, left(trim(p_order ->> 'name'), 80), coalesce((p_order ->> 'passengers')::int, 1),
          upper(p_order ->> 'from'), upper(p_order ->> 'to'), p_order ->> 'flight', p_order ->> 'airline',
          (p_order ->> 'departs')::timestamptz, (p_order ->> 'arrives')::timestamptz, (p_order ->> 'totalMinor')::bigint,
          coalesce(p_order ->> 'currency', 'USD'), v_pnr, true);
  return jsonb_build_object('id', v_id, 'pnr', v_pnr);
end $$;
revoke all on function public.wa_flight_order_demo(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.wa_flight_order_demo(uuid, text, jsonb) to service_role;
