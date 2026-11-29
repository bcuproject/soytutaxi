-- SoyTuTaxi · Arrival updates between passenger and driver (airport pickups).
--
--  * When the flight lands (flight tracking says "landed", or the estimated / scheduled landing time has passed)
--    the passenger gets a WhatsApp message with three buttons: "Pasé migraciones", "Retirando equipaje",
--    "Ya salí · puerta…". The same buttons are on their status page.
--  * Every tap goes straight to the driver (WhatsApp + driver app) and shows to the staff in Despacho.
--    Staff can also enter it for the passenger (e.g. after a phone call).
--  * The driver can send where they are waiting (door, bay, parking level); the passenger gets it on WhatsApp
--    and sees it on their status page.

alter table public.bookings
  add column if not exists arrival_status     text check (arrival_status in ('landed', 'immigration', 'baggage', 'outside')),
  add column if not exists arrival_door       text check (arrival_door is null or length(arrival_door) <= 40),
  add column if not exists arrival_updated_at timestamptz,
  add column if not exists landed_notified_at timestamptz,
  add column if not exists driver_spot        text check (driver_spot is null or length(driver_spot) <= 80),
  add column if not exists driver_spot_at     timestamptz;

-- Core: record a passenger update and tell the driver.
create or replace function app.arrival_update(p_booking uuid, p_status text, p_door text, p_actor_kind text, p_actor uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; v_door text := nullif(left(trim(coalesce(p_door, '')), 40), ''); v_assign uuid;
begin
  select * into b from public.bookings where id = p_booking for update;
  if b.id is null then perform app.fail('booking_not_found', 404); end if;
  if b.direction <> 'from_airport' then perform app.fail('not_airport_pickup', 422); end if;
  if b.state not in ('needs_driver', 'held', 'confirmed') then perform app.fail('booking_not_active', 409); end if;
  if p_status not in ('immigration', 'baggage', 'outside') then perform app.fail('invalid_arrival_status', 422); end if;
  if b.arrival_status = p_status and coalesce(b.arrival_door, '') = coalesce(v_door, b.arrival_door, '') then
    return jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door, 'replay', true);   -- double tap
  end if;

  update public.bookings set arrival_status = p_status, arrival_door = coalesce(v_door, arrival_door), arrival_updated_at = now()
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

-- Passenger, from the status page (status-link token; called by the API with the service role).
create or replace function public.passenger_arrival(p_reference text, p_token_hash text, p_status text, p_door text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select id into v_id from public.bookings where reference = upper(p_reference) and status_token_hash = p_token_hash and status_token_expires_at > now();
  if v_id is null then perform app.fail('booking_not_found', 404); end if;
  return app.arrival_update(v_id, p_status, p_door, 'passenger', null);
end $$;

-- Passenger, from the WhatsApp buttons (the phone must be the booking's passenger).
create or replace function public.wa_arrival(p_operator uuid, p_phone text, p_booking uuid, p_status text, p_door text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select bk.id into v_id from public.bookings bk join public.passengers p on p.id = bk.passenger_id
   where bk.operator_id = p_operator and bk.id = p_booking and p.phone_e164 = p_phone;
  if v_id is null then perform app.fail('booking_not_found', 404); end if;
  return app.arrival_update(v_id, p_status, p_door, 'passenger', null);
end $$;

revoke all on function public.passenger_arrival(text, text, text, text), public.wa_arrival(uuid, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.passenger_arrival(text, text, text, text), public.wa_arrival(uuid, text, uuid, text, text) to service_role;

-- Staff (Despacho), e.g. after the passenger phoned.
create or replace function public.dispatch_arrival(p_booking uuid, p_status text, p_door text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select operator_id into v_op from public.bookings where id = p_booking;
  if v_op is null then perform app.fail('booking_not_found', 404); end if;
  perform app.require_role(v_op, array['admin', 'dispatcher', 'agent']::public.member_role[]);
  return app.arrival_update(p_booking, p_status, p_door, 'user', auth.uid());
end $$;
revoke all on function public.dispatch_arrival(uuid, text, text) from public, anon;
grant execute on function public.dispatch_arrival(uuid, text, text) to authenticated;

-- Driver: where I'm waiting (door, bay, parking level). Sent to the passenger.
create or replace function public.driver_set_spot(p_assignment uuid, p_spot text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.drivers := app.me_driver(); s public.assignments; b public.bookings; v_spot text := nullif(left(trim(coalesce(p_spot, '')), 80), '');
begin
  select * into s from public.assignments where id = p_assignment;
  if s.id is null or s.driver_id <> d.id then perform app.fail('job_not_found', 404); end if;
  if s.state <> 'confirmed' then perform app.fail('job_not_confirmed', 409); end if;
  if v_spot is null then perform app.fail('invalid_spot', 422); end if;
  update public.bookings set driver_spot = v_spot, driver_spot_at = now() where id = s.booking_id and coalesce(driver_spot, '') <> v_spot returning * into b;
  if b.id is null then return jsonb_build_object('spot', v_spot, 'replay', true); end if;
  insert into public.trip_events (operator_id, booking_id, assignment_id, kind, to_value, actor_id, payload)
  values (b.operator_id, b.id, s.id, 'driver.spot', v_spot, d.auth_user_id, '{}');
  insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
  values (b.operator_id, 'notify.passenger.driver_spot', 'spot:' || b.id || ':' || floor(extract(epoch from now())), jsonb_build_object('booking_id', b.id, 'assignment_id', s.id))
  on conflict do nothing;
  perform app.kick_whatsapp_outbox();
  return jsonb_build_object('spot', v_spot, 'replay', false);
end $$;
revoke all on function public.driver_set_spot(uuid, text) from public, anon;
grant execute on function public.driver_set_spot(uuid, text) to authenticated;

-- Driver app: arrival news for my current jobs.
create or replace function public.driver_arrivals() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(jsonb_object_agg(s.id, jsonb_build_object(
           'status', b.arrival_status, 'door', b.arrival_door, 'updatedAt', b.arrival_updated_at,
           'spot', b.driver_spot, 'flightStatus', b.flight_status, 'flightEta', b.flight_estimated_arrival_at,
           'meetingPoint', a.meeting_point_es)), '{}'::jsonb)
    from public.assignments s join public.bookings b on b.id = s.booking_id join public.airports a on a.id = b.airport_id
   where s.driver_id = (app.me_driver()).id and s.state = 'confirmed' and b.direction = 'from_airport'
     and s.trip_stage in ('scheduled', 'en_route', 'at_pickup') and b.agreed_pickup_at > now() - interval '6 hours';
$$;
revoke all on function public.driver_arrivals() from public, anon;
grant execute on function public.driver_arrivals() to authenticated;

-- Despacho: arrival news for today's airport pickups.
create or replace function public.dispatch_arrivals() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  return coalesce((select jsonb_object_agg(b.id, jsonb_build_object('status', b.arrival_status, 'door', b.arrival_door,
            'updatedAt', b.arrival_updated_at, 'spot', b.driver_spot))
     from public.bookings b where b.operator_id = v_op and b.direction = 'from_airport'
      and (b.arrival_status is not null or b.driver_spot is not null)
      and b.agreed_pickup_at between now() - interval '12 hours' and now() + interval '36 hours'), '{}'::jsonb);
end $$;
revoke all on function public.dispatch_arrivals() from public, anon;
grant execute on function public.dispatch_arrivals() to authenticated;

-- Landing: message the passenger with the buttons once the flight has landed (flight tracking) or, without
-- tracking, once the expected landing time (pickup − arrival buffer) has passed. Runs every minute.
create or replace function app.queue_landed(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int := 0; r record;
begin
  for r in
    select b.id, b.operator_id from public.bookings b join public.airports a on a.id = b.airport_id
     where b.state = 'confirmed' and b.direction = 'from_airport' and b.landed_notified_at is null and b.arrival_status is null
       and b.agreed_pickup_at > p_now - interval '2 hours'
       and (b.flight_status = 'landed'
            or coalesce(b.flight_estimated_arrival_at,
                        b.agreed_pickup_at - make_interval(mins => coalesce((app.policy_for(b) -> 'arrival_buffer_minutes' ->> a.iata)::int, 45))) <= p_now)
     for update of b skip locked
  loop
    update public.bookings set landed_notified_at = p_now, arrival_status = 'landed', arrival_updated_at = p_now where id = r.id;
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (r.operator_id, 'notify.passenger.landed', 'landed:' || r.id, jsonb_build_object('booking_id', r.id)) on conflict do nothing;
    n := n + 1;
  end loop;
  if n > 0 then perform app.kick_whatsapp_outbox(); end if;
  return n;
end $$;
revoke all on function app.queue_landed(timestamptz) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('soytutaxi-landed', '* * * * *', 'select app.queue_landed()');
  end if;
end $$;

-- Status page: arrival state + the driver's spot.
create or replace function public.get_booking_status(p_reference text, p_status_token_hash text)
returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'reference',        b.reference,
    'bookingState',     b.state,
    'direction',        b.direction,
    'airport',          a.iata,
    'airportName',      a.name,
    'meetingPoint',     jsonb_build_object('es', a.meeting_point_es, 'en', a.meeting_point_en),
    'pickup',           b.pickup_place,
    'dropoff',          b.dropoff_place,
    'agreedPickupAt',   b.agreed_pickup_at,
    'proposedPickupAt', b.proposed_pickup_at,
    'passengers',       b.passengers,
    'largeBags',        b.large_bags,
    'carryOn',          b.carry_on,
    'vehicleClass',     b.vehicle_class,
    'flight',           case when b.flight_designator is null then null else
                          jsonb_build_object('designator', b.flight_designator,
                                             'localArrivalDate', b.flight_local_arrival_date) end,
    'amountMinor',      b.amount_minor,
    'currency',         b.currency,
    'paymentMode',      b.payment_mode,
    'collectionState',  b.collection_state,
    'locale',           b.locale,
    'driverAssigned',   exists (select 1 from public.assignments s where s.booking_id = b.id and s.state = 'confirmed'),
    'allowedActions',   app.passenger_actions(b),
    'rating',           (select r.score from public.ratings r where r.booking_id = b.id),
    'createdAt',        b.created_at,
    'trip',             case when b.state = 'confirmed' then app.passenger_trip(b) end,
    'arrival',          case when b.direction = 'from_airport' then jsonb_build_object(
                          'status', b.arrival_status, 'door', b.arrival_door, 'updatedAt', b.arrival_updated_at,
                          'driverSpot', b.driver_spot, 'flightStatus', b.flight_status, 'flightEta', b.flight_estimated_arrival_at) end
  )
  from public.bookings b
  join public.airports a on a.id = b.airport_id
  where b.reference = upper(p_reference)
    and b.status_token_hash = p_status_token_hash
    and b.status_token_expires_at > now();
$$;

-- WhatsApp notifications: + arrival info (from 005).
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
                 'meetingPoint', a.meeting_point_es, 'meetingPointEn', a.meeting_point_en)
  ) into r
  from public.bookings b
  join public.airports a on a.id = b.airport_id
  join public.passengers p on p.id = b.passenger_id
  left join public.zones z on z.id = b.zone_id
  where b.id = v_booking;
  return r;
end $$;
