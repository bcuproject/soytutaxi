-- City trips (1 Dec): rides between two addresses in Buenos Aires, priced by road distance.
--  * Stored like airport trips, against a place "CIU" (Ciudad) in airports, never offered as an airport
--    (active = false), so every list, board and report that joins airports keeps working.
--  * Price: fare_rules with direction 'city' for CIU: amount_minor = flagfall, plus per_km_minor per road km,
--    never below min_total_minor. The road distance comes from Google (the quote stores it in journey).
--  * Demo prices (USD): sedan 5 + 1/km (min 8), minivan 8 + 1.60/km (min 12), TaxiBus 20 + 3/km (min 35).

alter table public.fare_rules
  add column if not exists per_km_minor    bigint check (per_km_minor is null or per_km_minor >= 0),
  add column if not exists min_total_minor bigint check (min_total_minor is null or min_total_minor >= 0);

-- City trips have no flight; only arrivals from an airport need one.
alter table public.bookings drop constraint if exists airport_pickup_needs_flight;
alter table public.bookings add constraint airport_pickup_needs_flight check (
  direction <> 'from_airport'
  or (flight_designator is not null and flight_local_arrival_date is not null)
  or (flight_exception_reason is not null and flight_exception_by is not null)
);

-- The CIU place and demo city fares for every operator (idempotent; the seed adds them for new test databases).
create or replace function app.ensure_city_trips(p_operator uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_city uuid; r record;
begin
  insert into public.airports (operator_id, iata, name, meeting_point_es, meeting_point_en, lat, lng, active)
  values (p_operator, 'CIU', 'Ciudad de Buenos Aires', 'En la dirección indicada.', 'At the address given.', -34.6037, -58.3816, false)
  on conflict (operator_id, iata) do nothing;
  select id into v_city from public.airports where operator_id = p_operator and iata = 'CIU';
  for r in select * from (values ('sedan_premium', 500, 100, 800), ('minivan', 800, 160, 1200), ('taxibus', 2000, 300, 3500))
                as x(code, flag, per_km, min_total)
            where exists (select 1 from public.vehicle_classes v where v.operator_id = p_operator and v.code = x.code) loop
    if not exists (select 1 from public.fare_rules f where f.operator_id = p_operator and f.direction = 'city'
                     and f.airport_id = v_city and f.vehicle_class = r.code and f.active) then
      insert into public.fare_rules (operator_id, direction, airport_id, zone_id, vehicle_class, rank, amount_minor, taxes_minor,
                                     currency, est_duration_min, effective, is_demo, per_km_minor, min_total_minor)
      values (p_operator, 'city', v_city, null, r.code, 100, r.flag, 0, 'USD', 30, daterange('2026-01-01', null, '[)'), true,
              r.per_km, r.min_total);
    end if;
  end loop;
end $$;
revoke all on function app.ensure_city_trips(uuid) from public;

select app.ensure_city_trips(id) from public.operators;
