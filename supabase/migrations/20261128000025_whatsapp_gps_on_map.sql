-- SoyTuTaxi · A GPS location sent on the WhatsApp driver line plots on the dispatch map as a working pin.
-- The app sends a live fix every ~15 s (stale after 2 min); WhatsApp sends one point, so it stays current for 3 h.

alter table public.driver_locations add column if not exists source text not null default 'app'
  check (source in ('app', 'whatsapp'));

-- App fixes mark the point as 'app' again (same behaviour as before otherwise).
create or replace function public.driver_report_location(
  p_lat double precision, p_lng double precision, p_accuracy real default null,
  p_heading real default null, p_speed real default null, p_recorded_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.drivers := app.me_driver(); v_at timestamptz := least(coalesce(p_recorded_at, now()), now() + interval '1 minute');
        v_prev timestamptz;
begin
  if not d.on_shift then perform app.fail('off_shift', 409, 'Start your shift to share location.'); end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    perform app.fail('invalid_location', 422);
  end if;
  if v_at < now() - interval '10 minutes' then return jsonb_build_object('stored', false, 'reason', 'too_old'); end if;
  select recorded_at into v_prev from public.driver_locations where driver_id = d.id;
  if v_prev is not null and v_at <= v_prev then
    return jsonb_build_object('stored', false, 'reason', 'stale');
  end if;
  insert into public.driver_locations (driver_id, operator_id, lat, lng, accuracy_m, heading, speed_mps, recorded_at, received_at, source)
  values (d.id, d.operator_id, p_lat, p_lng, p_accuracy,
          case when p_heading >= 0 and p_heading < 360 then p_heading end,
          case when p_speed >= 0 then p_speed end, v_at, now(), 'app')
  on conflict (driver_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m,
    heading = excluded.heading, speed_mps = excluded.speed_mps, recorded_at = excluded.recorded_at, received_at = now(), source = 'app';
  if v_prev is null or v_at - v_prev >= interval '30 seconds' then
    insert into public.driver_location_trail (operator_id, driver_id, lat, lng, recorded_at) values (d.operator_id, d.id, p_lat, p_lng, v_at);
  end if;
  return jsonb_build_object('stored', true);
end $$;

create or replace function public.wa_driver_line(p_operator uuid, p_wa text, p_event text,
  p_lat double precision default null, p_lng double precision default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.drivers; v_prev timestamptz; v_was boolean;
begin
  if p_event not in ('location', 'end', 'message') then perform app.fail('invalid_event', 422); end if;
  select * into d from public.drivers
   where operator_id = p_operator and whatsapp_e164 = any(app.wa_phone_variants(p_wa))
   order by (approval_status = 'approved' and active) desc, created_at desc limit 1;
  if d.id is null then return jsonb_build_object('known', false); end if;
  if d.approval_status <> 'approved' or not d.active then
    return jsonb_build_object('known', true, 'allowed', false, 'status', d.approval_status, 'name', d.full_name);
  end if;
  v_was := d.on_shift;
  update public.drivers set wa_line_seen_at = now(), whatsapp_verified_at = coalesce(whatsapp_verified_at, now()),
         on_shift = case p_event when 'location' then true when 'end' then false else on_shift end,
         shift_changed_at = case when (p_event = 'location' and not on_shift) or (p_event = 'end' and on_shift) then now() else shift_changed_at end,
         updated_at = now()
   where id = d.id;
  if p_event = 'location' and p_lat between -90 and 90 and p_lng between -180 and 180 then
    select recorded_at into v_prev from public.driver_locations where driver_id = d.id;
    insert into public.driver_locations (driver_id, operator_id, lat, lng, accuracy_m, heading, speed_mps, recorded_at, received_at, source)
    values (d.id, d.operator_id, p_lat, p_lng, null, null, null, now(), now(), 'whatsapp')
    on conflict (driver_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = null, heading = null,
      speed_mps = null, recorded_at = excluded.recorded_at, received_at = now(), source = 'whatsapp';
    if v_prev is null or now() - v_prev >= interval '30 seconds' then
      insert into public.driver_location_trail (operator_id, driver_id, lat, lng, recorded_at) values (d.operator_id, d.id, p_lat, p_lng, now());
    end if;
  end if;
  return jsonb_build_object('known', true, 'allowed', true, 'driverId', d.id, 'name', d.full_name,
    'wasOnShift', v_was, 'onShift', case p_event when 'location' then true when 'end' then false else v_was end);
end $$;
revoke all on function public.wa_driver_line(uuid, text, text, double precision, double precision) from public, anon, authenticated;
grant execute on function public.wa_driver_line(uuid, text, text, double precision, double precision) to service_role;

-- Map: WhatsApp pins count as current for 3 h; location_source tells the map how to label them (column appended).
create or replace view public.dispatch_driver_board with (security_invoker = true) as
select d.id as driver_id, d.operator_id, d.full_name, d.on_shift, d.approval_status,
       case when d.on_shift then l.lat end as lat, case when d.on_shift then l.lng end as lng,
       case when d.on_shift then l.heading end as heading, case when d.on_shift then l.speed_mps end as speed_mps,
       case when d.on_shift then l.accuracy_m end as accuracy_m, case when d.on_shift then l.recorded_at end as recorded_at,
       v.id as vehicle_id, v.plate as vehicle_plate, v.vehicle_class,
       cur.reference as current_reference, cur.booking_id as current_booking_id, cur.trip_stage as current_stage,
       cur.agreed_pickup_at as current_pickup_at,
       case
         when not d.on_shift then 'off'
         when l.recorded_at is null
           or l.recorded_at < now() - case when l.source = 'whatsapp' then interval '3 hours' else interval '2 minutes' end then 'stale'
         when cur.trip_stage = 'onboard' then 'onboard'
         when cur.trip_stage in ('en_route', 'at_pickup') then 'to_pickup'
         else 'free'
       end as map_status,
       case when d.on_shift then l.source end as location_source
from public.drivers d
left join public.driver_locations l on l.driver_id = d.id
left join public.vehicles v on v.id = app.driver_vehicle_at(d.id, now())
left join lateral (
  select b.reference, b.id as booking_id, s.trip_stage, b.agreed_pickup_at
    from public.assignments s join public.bookings b on b.id = s.booking_id
   where s.driver_id = d.id and s.state = 'confirmed' and s.trip_stage in ('en_route', 'at_pickup', 'onboard')
   order by b.agreed_pickup_at limit 1
) cur on true
where d.active;
grant select on public.dispatch_driver_board to authenticated;
