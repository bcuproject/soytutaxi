-- SoyTuTaxi · "I'm here": landed command, GPS pin and pickup-point QR codes.
--
--  * A passenger with a trip today can type "aterricé" / "landed" on WhatsApp: the driver is told and the
--    passenger gets the arrival buttons (immigration / luggage / outside).
--  * A GPS pin sent on WhatsApp around pickup time goes to the driver as a map link (any trip, airport or city).
--  * Pickup-point QR codes (airport bays, hotels, public places): scanning one tells the driver "I'm at Bay A3"
--    with the point's exact position, or starts a booking from that point. Hotel QR codes (accounts.qr_code)
--    work the same way.

create table if not exists public.pickup_points (
  id          uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operators(id) on delete cascade,
  code        text not null unique check (code ~ '^[a-z0-9]{6,24}$'),
  kind        text not null check (kind in ('airport_bay', 'hotel', 'public')),
  name        text not null check (length(name) between 2 and 80),
  detail      text check (detail is null or length(detail) <= 160),          -- "Terminal A · puerta 5 · cartel azul"
  airport_id  uuid references public.airports(id),
  zone_id     uuid references public.zones(id),
  lat         double precision not null check (lat between -90 and 90),
  lng         double precision not null check (lng between -180 and 180),
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table public.pickup_points enable row level security;
alter table public.pickup_points force row level security;
revoke all on public.pickup_points from anon, authenticated;

alter table public.bookings
  add column if not exists passenger_lat    double precision,
  add column if not exists passenger_lng    double precision,
  add column if not exists passenger_place  text check (passenger_place is null or length(passenger_place) <= 160),
  add column if not exists passenger_pin_at timestamptz;

-- arrival_update (033) now also takes 'landed' from the passenger (typed "aterricé"): it never moves a later
-- status back, and stops the automatic landing message.
create or replace function app.arrival_update(p_booking uuid, p_status text, p_door text, p_actor_kind text, p_actor uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; v_door text := nullif(left(trim(coalesce(p_door, '')), 40), ''); v_assign uuid;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found', 404); end if;
  if b.direction <> 'from_airport' then perform app.fail('not_airport_pickup', 422); end if;
  if b.state not in ('needs_driver', 'held', 'confirmed') then perform app.fail('booking_not_active', 409); end if;
  if p_status not in ('landed', 'immigration', 'baggage', 'outside') then perform app.fail('invalid_arrival_status', 422); end if;
  if p_status = 'landed' and b.arrival_status in ('immigration', 'baggage', 'outside') then
    return jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door, 'replay', true);
  end if;
  if b.arrival_status = p_status and coalesce(b.arrival_door, '') = coalesce(v_door, b.arrival_door, '') then
    return jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door, 'replay', true);   -- double tap
  end if;

  update public.bookings set arrival_status = p_status, arrival_door = coalesce(v_door, arrival_door), arrival_updated_at = now(),
         landed_notified_at = coalesce(landed_notified_at, now())
   where id = b.id returning * into b;
  insert into public.trip_events (operator_id, booking_id, kind, to_value, actor_id, payload)
  values (b.operator_id, b.id, 'arrival.updated', p_status, p_actor, jsonb_build_object('door', b.arrival_door, 'by', p_actor_kind));

  select id into v_assign from public.assignments where booking_id = b.id and state = 'confirmed' limit 1;
  if v_assign is not null then
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (b.operator_id, 'notify.driver.arrival', 'arrival:' || b.id || ':' || p_status || ':' || coalesce(b.arrival_door, '') || ':' || floor(extract(epoch from now())),
            jsonb_build_object('booking_id', b.id, 'assignment_id', v_assign))
    on conflict do nothing;
    perform app.kick_whatsapp_outbox();
  end if;
  return jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door, 'replay', false);
end $$;
revoke all on function app.arrival_update(uuid, text, text, text, uuid) from public, anon, authenticated;

-- The passenger's trip "now": active, pickup between 3 h ago and 4 h ahead, closest to now.
create or replace function app.current_trip(p_operator uuid, p_phone text) returns public.bookings
language sql stable security definer set search_path = public, pg_temp as $$
  select bk.* from public.bookings bk join public.passengers p on p.id = bk.passenger_id
   where bk.operator_id = p_operator and p.phone_e164 = p_phone and bk.state in ('needs_driver', 'held', 'confirmed')
     and bk.agreed_pickup_at between now() - interval '3 hours' and now() + interval '4 hours'
   order by abs(extract(epoch from bk.agreed_pickup_at - now())) limit 1;
$$;
revoke all on function app.current_trip(uuid, text) from public, anon, authenticated;

create or replace function public.wa_current_trip(p_operator uuid, p_phone text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select case when b.id is null then null else jsonb_build_object(
    'bookingId', b.id, 'reference', b.reference, 'direction', b.direction, 'state', b.state, 'arrivalStatus', b.arrival_status,
    'driverName', (select split_part(d.full_name, ' ', 1) from public.assignments s join public.drivers d on d.id = s.driver_id
                    where s.booking_id = b.id and s.state = 'confirmed' limit 1)) end
    from app.current_trip(p_operator, p_phone) b;
$$;

-- Passenger position (GPS pin or a scanned pickup point) → stored on the booking and sent to the driver.
-- For airport pickups it also means "I'm outside", with the place as the door.
create or replace function app.passenger_pin(p_booking uuid, p_lat double precision, p_lng double precision, p_place text, p_via text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; v_place text := nullif(left(trim(coalesce(p_place, '')), 160), ''); v_assign uuid;
begin
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then perform app.fail('invalid_location', 422); end if;
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found', 404); end if;
  if b.state not in ('needs_driver', 'held', 'confirmed') then perform app.fail('booking_not_active', 409); end if;
  update public.bookings set passenger_lat = p_lat, passenger_lng = p_lng, passenger_place = v_place, passenger_pin_at = now(),
         arrival_status = case when direction = 'from_airport' then 'outside' else arrival_status end,
         arrival_door = case when direction = 'from_airport' then coalesce(left(v_place, 40), arrival_door) else arrival_door end,
         arrival_updated_at = case when direction = 'from_airport' then now() else arrival_updated_at end,
         landed_notified_at = case when direction = 'from_airport' then coalesce(landed_notified_at, now()) else landed_notified_at end
   where id = b.id returning * into b;
  insert into public.trip_events (operator_id, booking_id, kind, to_value, payload)
  values (b.operator_id, b.id, 'passenger.pin', coalesce(v_place, 'gps'), jsonb_build_object('lat', p_lat, 'lng', p_lng, 'via', p_via));
  select id into v_assign from public.assignments where booking_id = b.id and state = 'confirmed' limit 1;
  if v_assign is not null then
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (b.operator_id, 'notify.driver.passenger_pin', 'pin:' || b.id || ':' || floor(extract(epoch from now())),
            jsonb_build_object('booking_id', b.id, 'assignment_id', v_assign))
    on conflict do nothing;
    perform app.kick_whatsapp_outbox();
  end if;
  return jsonb_build_object('reference', b.reference, 'place', v_place, 'lat', p_lat, 'lng', p_lng, 'driverTold', v_assign is not null);
end $$;
revoke all on function app.passenger_pin(uuid, double precision, double precision, text, text) from public, anon, authenticated;

create or replace function public.wa_passenger_pin(p_operator uuid, p_phone text, p_booking uuid, p_lat double precision, p_lng double precision, p_place text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select bk.id into v_id from public.bookings bk join public.passengers p on p.id = bk.passenger_id
   where bk.operator_id = p_operator and bk.id = p_booking and p.phone_e164 = p_phone;
  if v_id is null then perform app.fail('booking_not_found', 404); end if;
  return app.passenger_pin(v_id, p_lat, p_lng, p_place, 'whatsapp');
end $$;

-- A QR code: a pickup point, or a hotel's booking QR (accounts.qr_code). Public fields only.
create or replace function app.point_by_code(p_code text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select jsonb_build_object('code', pp.code, 'kind', pp.kind, 'name', pp.name, 'detail', pp.detail, 'lat', pp.lat, 'lng', pp.lng,
              'zoneCode', z.code, 'airport', a.iata, 'operatorId', pp.operator_id)
       from public.pickup_points pp left join public.zones z on z.id = pp.zone_id left join public.airports a on a.id = pp.airport_id
      where pp.code = lower(p_code) and pp.active),
    (select jsonb_build_object('code', ac.qr_code, 'kind', 'hotel', 'name', ac.name, 'detail', ac.address, 'lat', ac.pickup_lat, 'lng', ac.pickup_lng,
              'zoneCode', z.code, 'airport', null, 'operatorId', ac.operator_id)
       from public.accounts ac left join public.zones z on z.id = ac.zone_id
      where ac.qr_code = lower(p_code) and ac.active))
  where p_code ~* '^[a-z0-9]{6,24}$';
$$;
revoke all on function app.point_by_code(text) from public, anon, authenticated;

create or replace function public.pickup_point_public(p_code text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select app.point_by_code(p_code) - 'operatorId';
$$;

-- "I'm here" from a scanned QR: with the booking's status link (web) or the passenger's phone (WhatsApp).
create or replace function app.at_point(p_booking uuid, p_code text, p_via text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare pt jsonb := app.point_by_code(p_code); v_op uuid;
begin
  select operator_id into v_op from public.bookings where id = p_booking;
  if pt is null or (pt ->> 'operatorId')::uuid is distinct from v_op then perform app.fail('point_not_found', 404); end if;
  if pt ->> 'lat' is null then perform app.fail('point_without_location', 422); end if;
  return app.passenger_pin(p_booking, (pt ->> 'lat')::float8, (pt ->> 'lng')::float8,
                           concat_ws(' · ', pt ->> 'name', nullif(pt ->> 'detail', '')), p_via);
end $$;
revoke all on function app.at_point(uuid, text, text) from public, anon, authenticated;

create or replace function public.passenger_at_point(p_reference text, p_token_hash text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.bookings where reference = upper(p_reference) and status_token_hash = p_token_hash and status_token_expires_at > now();
  if v_id is null then perform app.fail('booking_not_found', 404); end if;
  return app.at_point(v_id, p_code, 'qr');
end $$;

create or replace function public.wa_at_point(p_operator uuid, p_phone text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings := app.current_trip(p_operator, p_phone);
begin
  if b.id is null then perform app.fail('no_current_trip', 404); end if;
  return app.at_point(b.id, p_code, 'qr_whatsapp');
end $$;

revoke all on function public.wa_current_trip(uuid, text), public.wa_passenger_pin(uuid, text, uuid, double precision, double precision, text),
  public.pickup_point_public(text), public.passenger_at_point(text, text, text), public.wa_at_point(uuid, text, text) from public, anon, authenticated;
grant execute on function public.wa_current_trip(uuid, text), public.wa_passenger_pin(uuid, text, uuid, double precision, double precision, text),
  public.pickup_point_public(text), public.passenger_at_point(text, text, text), public.wa_at_point(uuid, text, text) to service_role;

-- Staff: list and save pickup points.
create or replace function public.pickup_points_list() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', pp.id, 'code', pp.code, 'kind', pp.kind, 'name', pp.name, 'detail', pp.detail,
            'airport', a.iata, 'zoneCode', z.code, 'lat', pp.lat, 'lng', pp.lng, 'active', pp.active,
            'scans30d', (select count(*) from public.trip_events e where e.operator_id = v_op and e.kind = 'passenger.pin'
                          and e.payload ->> 'via' in ('qr', 'qr_whatsapp') and e.to_value like pp.name || '%' and e.created_at > now() - interval '30 days'))
            order by pp.kind, pp.name)
     from public.pickup_points pp left join public.airports a on a.id = pp.airport_id left join public.zones z on z.id = pp.zone_id
    where pp.operator_id = v_op), '[]'::jsonb);
end $$;

-- p: {id?, kind, name, detail?, airport?, zoneCode?, lat, lng, active?}
create or replace function public.pickup_point_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_actor uuid; v_air uuid; v_zone uuid; r public.pickup_points;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  v_actor := auth.uid();
  if coalesce(p ->> 'kind', '') not in ('airport_bay', 'hotel', 'public') or length(trim(coalesce(p ->> 'name', ''))) < 2
     or (p ->> 'lat') is null or (p ->> 'lng') is null then perform app.fail('invalid_point', 422); end if;
  if p ->> 'airport' is not null then
    select id into v_air from public.airports where operator_id = v_op and iata = upper(p ->> 'airport');
    if v_air is null then perform app.fail('airport_not_found', 422); end if;
  end if;
  if p ->> 'zoneCode' is not null then
    select id into v_zone from public.zones where operator_id = v_op and code = p ->> 'zoneCode';
    if v_zone is null then perform app.fail('zone_not_found', 422); end if;
  end if;
  if p ->> 'id' is null then
    insert into public.pickup_points (operator_id, code, kind, name, detail, airport_id, zone_id, lat, lng)
    values (v_op, substr(md5(gen_random_uuid()::text), 1, 10), p ->> 'kind', left(trim(p ->> 'name'), 80), nullif(left(trim(coalesce(p ->> 'detail', '')), 160), ''),
            v_air, v_zone, (p ->> 'lat')::float8, (p ->> 'lng')::float8)
    returning * into r;
  else
    update public.pickup_points set kind = p ->> 'kind', name = left(trim(p ->> 'name'), 80), detail = nullif(left(trim(coalesce(p ->> 'detail', '')), 160), ''),
           airport_id = v_air, zone_id = v_zone, lat = (p ->> 'lat')::float8, lng = (p ->> 'lng')::float8,
           active = coalesce((p ->> 'active')::boolean, active), updated_at = now()
     where id = (p ->> 'id')::uuid and operator_id = v_op returning * into r;
    if r.id is null then perform app.fail('point_not_found', 404); end if;
  end if;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail)
  values (v_op, v_actor, 'user', 'pickup_point.saved', 'pickup_points', r.id, jsonb_build_object('name', r.name, 'active', r.active));
  return jsonb_build_object('id', r.id, 'code', r.code);
end $$;
revoke all on function public.pickup_points_list(), public.pickup_point_save(jsonb) from public, anon;
grant execute on function public.pickup_points_list(), public.pickup_point_save(jsonb) to authenticated;

-- Driver app / Despacho: + the passenger's pin.
create or replace function public.driver_arrivals() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(s.id, jsonb_build_object(
           'status', b.arrival_status, 'door', b.arrival_door, 'updatedAt', b.arrival_updated_at,
           'spot', b.driver_spot, 'flightStatus', b.flight_status, 'flightEta', b.flight_estimated_arrival_at,
           'meetingPoint', a.meeting_point_es,
           'pin', case when b.passenger_pin_at is not null then jsonb_build_object('lat', b.passenger_lat, 'lng', b.passenger_lng,
                    'place', b.passenger_place, 'at', b.passenger_pin_at) end)), '{}'::jsonb)
    from public.assignments s join public.bookings b on b.id = s.booking_id join public.airports a on a.id = b.airport_id
   where s.driver_id = (app.me_driver()).id and s.state = 'confirmed'
     and (b.direction = 'from_airport' or b.passenger_pin_at is not null)
     and s.trip_stage in ('scheduled', 'en_route', 'at_pickup') and b.agreed_pickup_at > now() - interval '6 hours';
$$;

create or replace function public.dispatch_arrivals() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  return coalesce((select jsonb_object_agg(b.id, jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door,
            'updatedAt', b.arrival_updated_at, 'spot', b.driver_spot,
            'pin', case when b.passenger_pin_at is not null then jsonb_build_object('lat', b.passenger_lat, 'lng', b.passenger_lng,
                     'place', b.passenger_place, 'at', b.passenger_pin_at) end))
     from public.bookings b where b.operator_id = v_op
      and (b.arrival_status is not null or b.driver_spot is not null or b.passenger_pin_at is not null)
      and b.agreed_pickup_at between now() - interval '12 hours' and now() + interval '36 hours'), '{}'::jsonb);
end $$;

-- WhatsApp notifications: + the pin.
create or replace function public.wa_notification_context(p_kind text, p_payload jsonb) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_booking uuid; r jsonb;
begin
  v_booking := coalesce((p_payload ->> 'booking_id')::uuid,
                        (select booking_id from public.assignments where id = (p_payload ->> 'assignment_id')::uuid));
  select jsonb_build_object(
    'bookingId', b.id, 'reference', b.reference, 'state', b.state, 'source', b.source, 'direction', b.direction,
    'airport', a.iata, 'zone', z.name, 'pickupAt', b.agreed_pickup_at, 'flight', b.flight_designator,
    'passengers', b.passengers, 'largeBags', b.large_bags, 'amountMinor', b.amount_minor, 'currency', b.currency,
    'paymentMode', b.payment_mode, 'idempotencyKey', b.idempotency_key, 'operatorId', b.operator_id,
    'passenger', jsonb_build_object('name', p.full_name, 'phone', p.phone_e164, 'locale', p.locale,
       'lastInboundAt', (select max(c.last_inbound_at) from public.wa_conversations c where c.operator_id = b.operator_id and c.phone_e164 = p.phone_e164)),
    'driver', (select jsonb_build_object('id', d.id, 'name', d.full_name, 'phone', d.whatsapp_e164, 'verified', d.whatsapp_verified_at is not null,
                 'plate', v.plate, 'vehicle', v.description,
                 'lastInboundAt', (select max(c.last_inbound_at) from public.wa_conversations c where c.operator_id = b.operator_id and c.phone_e164 = d.whatsapp_e164))
                 from public.assignments s join public.drivers d on d.id = s.driver_id join public.vehicles v on v.id = s.vehicle_id
                where s.id = coalesce((p_payload ->> 'assignment_id')::uuid,
                                      (select id from public.assignments where booking_id = b.id and state <> 'released' limit 1))),
    'offer', (select jsonb_build_object('id', o.id, 'status', o.status, 'expiresAt', o.expires_at, 'earningsMinor', o.earnings_minor,
                 'currency', o.earnings_currency, 'generation', o.generation,
                 'driver', jsonb_build_object('id', d.id, 'name', d.full_name, 'phone', d.whatsapp_e164, 'verified', d.whatsapp_verified_at is not null,
                   'lastInboundAt', (select max(c.last_inbound_at) from public.wa_conversations c where c.operator_id = b.operator_id and c.phone_e164 = d.whatsapp_e164)))
                from public.booking_offers o join public.drivers d on d.id = o.driver_id
               where o.booking_id = b.id and o.driver_id = (p_payload ->> 'driver_id')::uuid
                 and o.generation = coalesce((p_payload ->> 'generation')::int, b.offer_generation)
               limit 1),
    'arrival', jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door, 'driverSpot', b.driver_spot,
                 'meetingPoint', a.meeting_point_es, 'meetingPointEn', a.meeting_point_en,
                 'pin', case when b.passenger_pin_at is not null then jsonb_build_object('lat', b.passenger_lat, 'lng', b.passenger_lng, 'place', b.passenger_place) end)
  ) into r
  from public.bookings b
  join public.airports a on a.id = b.airport_id
  join public.passengers p on p.id = b.passenger_id
  left join public.zones z on z.id = b.zone_id
  where b.id = v_booking;
  return r;
end $$;
