-- SoyTuTaxi · Jobs go straight out to drivers.
--  1. Policy key instant_dispatch (default false): every booking that reaches dispatch (needs a driver, not held at
--     the desk or by dispatch) is offered at once to the nearest drivers, in rounds, instead of waiting on the board.
--  2. Automatic nearest-first offers go only to drivers who are on shift (GPS on the driver line / the app);
--     "END" really means no more offers. Picking specific drivers by hand is unchanged.
--  3. A driver with no schedule at all counts as available (small fleets don't keep rosters); "unavailable" still wins.

create or replace function app.instant_dispatch(b public.bookings) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select coalesce((app.policy_for(b) ->> 'instant_dispatch')::boolean, false);
$$;

create or replace function app.board_cutoff_hours(b public.bookings) returns int
language sql stable set search_path = public, pg_temp as $$
  select case when app.instant_dispatch(b) then 876000      -- nothing waits on the board: everything is offered
              else greatest(app.setting_int(b, 'board_min_lead_hours', 6), app.setting_int(b, 'board_escalate_hours_before', 12)) end;
$$;

create or replace function app.driver_works_at(p_driver uuid, p_from timestamptz, p_to timestamptz, p_tz text)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select not exists (
           select 1 from public.driver_availability a
            where a.driver_id = p_driver and a.kind = 'unavailable' and a.during && tstzrange(p_from, p_to, '[)'))
     and (
       not exists (select 1 from public.driver_availability a where a.driver_id = p_driver and a.kind in ('available', 'recurring_shift'))
       or exists (select 1 from public.driver_availability a
                   where a.driver_id = p_driver and a.kind = 'available' and a.during @> p_from)
       or exists (
         select 1 from public.driver_availability a
          where a.driver_id = p_driver and a.kind = 'recurring_shift'
            and a.weekday = extract(dow from (p_from at time zone p_tz))::int
            and a.effective @> (p_from at time zone p_tz)::date
            and (p_from at time zone p_tz)::time >= a.start_local
            and (p_from at time zone p_tz)::time <  a.end_local)
     );
$$;

create or replace function app.offer_core(b public.bookings, p_actor uuid, p_driver_ids uuid[], p_group_size integer, p_fresh_only boolean)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  pol jsonb := app.policy_for(b); v_gen int; v_expires timestamptz; v_n int := 0; v_size int; r record;
  v_lat double precision; v_lng double precision; v_vehicle uuid;
begin
  if b.state <> 'needs_driver' then perform app.fail('booking_not_open', 409, 'Only bookings without a driver can be offered.'); end if;
  v_size := least(greatest(coalesce(p_group_size, (pol ->> 'auto_offer_group_size')::int, 3), 1), 20);
  v_gen := b.offer_generation + 1;
  v_expires := now() + make_interval(mins => coalesce((pol ->> 'offer_expiry_minutes')::int, 10));

  if b.direction = 'from_airport' then
    select lat, lng into v_lat, v_lng from public.airports where id = b.airport_id;
  else
    select avg((p ->> 1)::float8), avg((p ->> 0)::float8) into v_lat, v_lng
      from public.zones z, jsonb_array_elements(z.polygon -> 0) p where z.id = b.zone_id;
  end if;

  update public.booking_offers set status = 'superseded', responded_at = now()
   where booking_id = b.id and status = 'open';

  for r in
    select d.id, app.driver_vehicle_at(d.id, b.agreed_pickup_at) as vehicle_id
      from public.drivers d
      left join public.driver_locations l on l.driver_id = d.id and l.recorded_at > now() - interval '10 minutes'
     where d.operator_id = b.operator_id and d.active and d.approval_status = 'approved'
       and (p_driver_ids is null or d.id = any (p_driver_ids))
       -- Nearest-first rounds only reach drivers who are working right now; hand-picked drivers always.
       and (p_driver_ids is not null or d.on_shift or not app.instant_dispatch(b))
       and (not p_fresh_only or not exists (
             select 1 from public.booking_offers o
              where o.booking_id = b.id and o.driver_id = d.id and o.status in ('declined', 'expired')))
     order by d.on_shift desc,
              case when l.lat is null then 1e9
                   else (l.lat - v_lat) ^ 2 + ((l.lng - v_lng) * cos(radians(coalesce(v_lat, 0)))) ^ 2 end,
              d.id
  loop
    exit when p_driver_ids is null and v_n >= v_size;
    v_vehicle := r.vehicle_id;
    if app.ineligible_reason(b, r.id, v_vehicle) is not null then continue; end if;
    if exists (select 1 from public.assignments s
                where s.driver_id = r.id and s.state <> 'released'
                  and s.occupied && tstzrange(b.agreed_pickup_at,
                        b.agreed_pickup_at + make_interval(mins => b.est_duration_min + coalesce((pol ->> 'turnaround_minutes')::int, 20)), '[)')) then
      continue;
    end if;
    insert into public.booking_offers (operator_id, booking_id, driver_id, vehicle_id, generation, earnings_minor, earnings_currency, expires_at, created_by)
    values (b.operator_id, b.id, r.id, v_vehicle, v_gen, app.driver_share_minor(b), coalesce(b.currency, 'USD'), v_expires, p_actor);
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (b.operator_id, 'notify.driver.offer', 'offer:' || b.id || ':' || v_gen || ':' || r.id,
            jsonb_build_object('booking_id', b.id, 'driver_id', r.id, 'generation', v_gen));
    v_n := v_n + 1;
  end loop;

  if v_n = 0 then perform app.fail('no_eligible_drivers', 422, 'No eligible driver is free for this trip.'); end if;
  update public.bookings set offer_generation = v_gen, version = version + 1, board_closed_at = coalesce(board_closed_at, now())
   where id = b.id;
  insert into public.trip_events (operator_id, booking_id, kind, to_value, actor_id, payload)
  values (b.operator_id, b.id, 'booking.offered', 'needs_driver', p_actor,
          jsonb_build_object('generation', v_gen, 'drivers', v_n, 'automatic', p_actor is null));
  return jsonb_build_object('generation', v_gen, 'expires_at', v_expires, 'offered', v_n, 'version', b.version + 1);
end $$;
revoke all on function app.offer_core(public.bookings, uuid, uuid[], int, boolean) from public, anon, authenticated;

-- The moment a booking reaches dispatch (created, released from the desk, or back to "needs driver"), run the
-- offer rounds right away instead of waiting for the next cron pass. Never blocks the booking itself.
create or replace function app.dispatch_now() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() = 1 and app.instant_dispatch(new) then
    begin
      perform app.escalate_board();
    exception when others then
      null;   -- the cron pass retries; a booking is never lost because an offer failed
    end;
  end if;
  return null;
end $$;

drop trigger if exists bookings_dispatch_now on public.bookings;
create trigger bookings_dispatch_now after insert or update of state, desk_hold, board_hold on public.bookings
  for each row when (new.state = 'needs_driver' and not new.desk_hold and not new.board_hold)
  execute function app.dispatch_now();
