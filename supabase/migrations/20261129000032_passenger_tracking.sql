-- SoyTuTaxi · Passenger tracking link.
--
--  * When the driver taps "Salgo para buscar" (trip stage en_route) the passenger gets a WhatsApp message with
--    their status link; the status page then shows the car moving on a map with an approximate arrival time.
--    When the driver taps "Llegué al punto" (at_pickup) the passenger gets a second message.
--  * The driver's position is only shown while they are on the way or waiting at the pickup, only through the
--    passenger's own status link (secret token), and only if it is fresh (last 15 minutes).
--  * ETA: straight line × 1.35 at the city speed (policy key tracking_speed_kmh, default 28 km/h), at least 1 min.

create or replace function app.passenger_trip(b public.bookings) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'stage',       s.trip_stage,
    'driverName',  split_part(d.full_name, ' ', 1),
    'vehicle',     coalesce(nullif(v.description, ''), vc.label_es, v.vehicle_class),
    'plate',       v.plate,
    'pickupPoint', case when p.pick_lat is null then null else jsonb_build_object('lat', p.pick_lat, 'lng', p.pick_lng) end,
    'startedAt',   (select max(e.created_at) from public.trip_events e
                     where e.assignment_id = s.id and e.kind = 'trip.stage_changed' and e.to_value = 'en_route'),
    'driver',      case when live.ok then jsonb_build_object('lat', l.lat, 'lng', l.lng, 'heading', l.heading, 'at', l.recorded_at) end,
    'etaMin',      case when live.ok and s.trip_stage = 'en_route' and p.pick_lat is not null then
                     greatest(1, ceil(app.km(l.lat, l.lng, p.pick_lat, p.pick_lng) * 1.35
                       / greatest(5, coalesce((app.policy_for(b) ->> 'tracking_speed_kmh')::numeric, 28)) * 60))::int end)
    from public.assignments s
    join public.drivers d on d.id = s.driver_id
    join public.vehicles v on v.id = s.vehicle_id
    left join public.vehicle_classes vc on vc.operator_id = v.operator_id and vc.code = v.vehicle_class
    left join public.driver_locations l on l.driver_id = s.driver_id
    cross join lateral app.booking_points(b) p
    cross join lateral (select s.trip_stage in ('en_route', 'at_pickup') and l.recorded_at > now() - interval '15 minutes' as ok) live
   where s.booking_id = b.id and s.state = 'confirmed'
   limit 1;
$$;
revoke all on function app.passenger_trip(public.bookings) from public, anon, authenticated;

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
    'trip',             case when b.state = 'confirmed' then app.passenger_trip(b) end
  )
  from public.bookings b
  join public.airports a on a.id = b.airport_id
  where b.reference = upper(p_reference)
    and b.status_token_hash = p_status_token_hash
    and b.status_token_expires_at > now();
$$;

-- Trip progress (from 003) + the passenger messages.
create or replace function public.driver_trip_progress(p_assignment uuid, p_stage public.trip_stage, p_expected_version int)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.drivers := app.me_driver(); s public.assignments; b public.bookings; v_ok boolean;
begin
  select * into s from public.assignments where id = p_assignment;
  if s.id is null or s.driver_id <> d.id then perform app.fail('job_not_found', 404); end if;
  b := app.lock_booking(s.booking_id, null);
  select * into s from public.assignments where id = p_assignment for update;
  if s.state = 'released' then perform app.fail('job_released', 409, 'This job is no longer yours.'); end if;
  if s.state <> 'confirmed' then perform app.fail('job_not_confirmed', 409); end if;
  if s.trip_stage = p_stage then  -- retried tap / reconnect replay
    return jsonb_build_object('trip_stage', s.trip_stage, 'version', s.version, 'replay', true);
  end if;
  if s.version <> p_expected_version then
    perform app.fail('stale_version', 409, 'This job changed. Refresh to see the latest.');
  end if;
  v_ok := (s.trip_stage, p_stage) in (
    ('scheduled','en_route'), ('scheduled','at_pickup'), ('en_route','at_pickup'),
    ('at_pickup','onboard'), ('at_pickup','no_show'), ('onboard','complete'));
  if not v_ok then perform app.fail('invalid_transition', 422, s.trip_stage || ' → ' || p_stage || ' is not allowed'); end if;

  update public.assignments set trip_stage = p_stage, version = version + 1 where id = s.id returning * into s;
  insert into public.trip_events (operator_id, booking_id, assignment_id, kind, to_value, actor_id, payload)
  values (b.operator_id, b.id, s.id, 'trip.stage_changed', p_stage::text, d.auth_user_id, '{}');

  if p_stage in ('en_route', 'at_pickup') then
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (b.operator_id, case when p_stage = 'en_route' then 'notify.passenger.on_the_way' else 'notify.passenger.arrived' end,
            'trip-' || p_stage || ':' || s.id, jsonb_build_object('booking_id', b.id, 'assignment_id', s.id))
    on conflict do nothing;
    perform app.kick_whatsapp_outbox();
  end if;

  if p_stage = 'complete' then
    update public.bookings set state = 'closed', version = version + 1,
      collection_state = case when payment_mode in ('pay_on_pickup_cash','pay_on_pickup_card') then 'collected' else collection_state end
     where id = b.id;
    insert into public.earnings_entries (operator_id, driver_id, assignment_id, booking_id, kind, amount_minor, currency)
    values (b.operator_id, d.id, s.id, b.id, 'trip', coalesce(s.earnings_minor, app.driver_share_minor(b)), coalesce(s.earnings_currency, b.currency, 'USD'))
    on conflict do nothing;
    if b.payment_mode = 'pay_on_pickup_cash' then
      insert into public.cash_entries (operator_id, driver_id, assignment_id, booking_id, amount_minor, currency)
      values (b.operator_id, d.id, s.id, b.id, coalesce(b.amount_minor, 0), coalesce(b.currency, 'USD'))
      on conflict do nothing;
    end if;
  elsif p_stage = 'no_show' then
    insert into public.exceptions (operator_id, booking_id, kind, severity, summary)
    values (b.operator_id, b.id, 'no_show_review', 'warning', 'Driver reported no-show on ' || b.reference);
  end if;
  return jsonb_build_object('trip_stage', s.trip_stage, 'version', s.version, 'replay', false);
end $$;
