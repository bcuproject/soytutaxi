-- SoyTuTaxi · Driver timetables: weekly hours + time off, entered by the driver (app) or staff (Despacho),
-- and checked for the WHOLE trip, not just the pickup moment.
--
--  * Weekly hours: one or more ranges per weekday; a range that ends at or before it starts runs past midnight
--    (22:00–06:00). Days without hours are days off.
--  * Time off: date-time ranges when the driver can't work (holidays, doctor…); these always win.
--  * A trip needs the driver free from (pickup − time to get there) to (pickup + trip): for the eligibility check
--    that's pickup → end of trip; the morning allocator also asks for the drive to the pickup.
--  * A driver with no timetable at all still counts as available (testing), unless the policy key
--    require_timetable is true.

create or replace function app.driver_works_at(p_driver uuid, p_from timestamptz, p_to timestamptz, p_tz text)
returns boolean language sql stable set search_path = public, pg_temp as $$
  with req as (select tstzrange(p_from, greatest(p_to, p_from + interval '1 minute'), '[)') r),
  days as (select d::date as d from generate_series((p_from at time zone p_tz)::date - 1, (p_to at time zone p_tz)::date, interval '1 day') d),
  windows as (
    select tstzrange((days.d + a.start_local) at time zone p_tz,
                     (days.d + a.end_local + case when a.end_local <= a.start_local then interval '1 day' else interval '0' end) at time zone p_tz, '[)') w
      from public.driver_availability a join days on a.weekday = extract(dow from days.d)::int
     where a.driver_id = p_driver and a.kind = 'recurring_shift' and a.effective @> days.d
    union all
    select a.during from public.driver_availability a where a.driver_id = p_driver and a.kind = 'available'
  ),
  has_tt as (select exists (select 1 from public.driver_availability a where a.driver_id = p_driver and a.kind in ('available', 'recurring_shift')) v),
  need_tt as (select coalesce((select (p.config ->> 'require_timetable')::boolean from public.policies p
                                 join public.drivers dr on dr.operator_id = p.operator_id
                                where dr.id = p_driver order by p.created_at desc limit 1), false) v)
  select not exists (select 1 from public.driver_availability a, req
                      where a.driver_id = p_driver and a.kind = 'unavailable' and a.during && req.r)
     and case when not (select v from has_tt) then not (select v from need_tt)
              else coalesce((select range_agg(w) from windows) @> (select r from req), false) end;
$$;

-- The morning allocator: the driver must be on duty from when they leave for the pickup to the end of the trip.
create or replace function app.driver_free_for_trip(p_driver uuid, b public.bookings, p_drive_min int) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select app.driver_works_at(p_driver, b.agreed_pickup_at - make_interval(mins => coalesce(p_drive_min, 0)),
                             b.agreed_pickup_at + make_interval(mins => b.est_duration_min), app.tz_of(b));
$$;

-- Morning candidates (from 030): timetable checked for drive + trip once the drive time is known.
create or replace function app.morning_candidates(b public.bookings)
returns table (driver_id uuid, vehicle_id uuid, start_kind text, area text, drive_min int, ready_at timestamptz,
               slack_min int, feasible boolean, week_jobs int, rank int)
language sql stable security definer set search_path = public, pg_temp as $$
  with cfg as (select app.morning_cfg(b) c),
  pts as (select * from app.booking_points(b)),
  span as (select tstzrange(b.agreed_pickup_at,
                  b.agreed_pickup_at + make_interval(mins => b.est_duration_min + coalesce((app.policy_for(b) ->> 'turnaround_minutes')::int, 20)), '[)') r),
  base as (
    select d.id, app.driver_vehicle_at(d.id, b.agreed_pickup_at) as vehicle_id, dp.home_lat, dp.home_lng, dp.home_area,
           prev.drop_lat, prev.drop_lng, prev.free_at
      from public.drivers d
      left join public.driver_private dp on dp.driver_id = d.id
      left join lateral (
        select p.drop_lat, p.drop_lng, upper(s.occupied) as free_at
          from public.assignments s join public.bookings pb on pb.id = s.booking_id, lateral app.booking_points(pb) p
         where s.driver_id = d.id and s.state <> 'released' and upper(s.occupied) <= b.agreed_pickup_at
           and upper(s.occupied) > b.agreed_pickup_at - interval '5 hours'
         order by upper(s.occupied) desc limit 1) prev on true
     where d.operator_id = b.operator_id and d.active and d.approval_status = 'approved'
       and not exists (select 1 from public.assignments s, span where s.driver_id = d.id and s.state <> 'released' and s.occupied && span.r)
       and not exists (select 1 from public.booking_offers o join public.bookings ob on ob.id = o.booking_id, span
                        where o.driver_id = d.id and o.status = 'open' and o.booking_id <> b.id
                          and tstzrange(ob.agreed_pickup_at, ob.agreed_pickup_at + make_interval(mins => ob.est_duration_min + 20), '[)') && span.r)
       and not exists (select 1 from public.booking_offers o where o.booking_id = b.id and o.driver_id = d.id and o.status in ('declined', 'expired'))
  ),
  scored as (
    select x.id, x.vehicle_id,
           case when x.free_at is not null then 'previous_job' when x.home_lat is not null then 'home' else 'unknown' end as start_kind,
           x.home_area,
           case when x.free_at is not null then ceil(app.km(x.drop_lat, x.drop_lng, pts.pick_lat, pts.pick_lng) * 1.35 / (cfg.c ->> 'speed')::numeric * 60) + 5
                when x.home_lat is not null then ceil(app.km(x.home_lat, x.home_lng, pts.pick_lat, pts.pick_lng) * 1.35 / (cfg.c ->> 'speed')::numeric * 60) + 5
           end::int as drive_min,
           x.free_at
      from base x, pts, cfg
     where x.vehicle_id is not null and app.ineligible_reason(b, x.id, x.vehicle_id) is null
  ),
  judged as (
    select s.*,
           case when s.free_at is null then null
                else floor(extract(epoch from (b.agreed_pickup_at - make_interval(mins => (cfg.c ->> 'margin')::int)
                                               - (s.free_at + make_interval(mins => s.drive_min)))) / 60)::int end as slack_min,
           (select count(*) from public.assignments a2 join public.bookings b2 on b2.id = a2.booking_id
             where a2.driver_id = s.id and a2.state <> 'released' and b2.morning_rounds > 0
               and b2.agreed_pickup_at > now() - interval '7 days')::int as week_jobs
      from scored s, cfg
     where app.driver_free_for_trip(s.id, b, case when s.free_at is null then s.drive_min else 0 end)
  )
  select j.id, j.vehicle_id, j.start_kind, j.home_area, j.drive_min, j.free_at, j.slack_min,
         (j.slack_min is null or j.slack_min >= 0) as feasible, j.week_jobs,
         (row_number() over (order by (j.slack_min is null or j.slack_min >= 0) desc, (j.drive_min is null),
                                      round(coalesce(j.drive_min, 999) / 5.0), j.week_jobs, j.drive_min, j.id))::int as rank
    from judged j
   order by rank;
$$;
revoke all on function app.morning_candidates(public.bookings) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Reading and saving a timetable
-- ---------------------------------------------------------------------------
create or replace function app.timetable_json(p_driver uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'shifts', coalesce((select jsonb_agg(jsonb_build_object('weekday', weekday, 'start', to_char(start_local, 'HH24:MI'), 'end', to_char(end_local, 'HH24:MI'))
                                         order by weekday, start_local)
                          from public.driver_availability where driver_id = p_driver and kind = 'recurring_shift'
                           and (upper(effective) is null or upper(effective) > current_date)), '[]'::jsonb),
    'timeOff', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'from', lower(during), 'to', upper(during), 'note', note) order by lower(during))
                           from public.driver_availability where driver_id = p_driver and kind = 'unavailable' and upper(during) > now()), '[]'::jsonb),
    'requireTimetable', coalesce((select (p.config ->> 'require_timetable')::boolean from public.policies p join public.drivers d on d.operator_id = p.operator_id
                                  where d.id = p_driver order by p.created_at desc limit 1), false));
$$;
revoke all on function app.timetable_json(uuid) from public, anon, authenticated;

-- Who may see / change this driver's timetable: the driver themself, or staff (admin/dispatcher) of the operator.
create or replace function app.timetable_driver(p_driver uuid, p_write boolean) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_self uuid;
begin
  select id into v_self from app.current_driver_ids() id limit 1;
  if p_driver is null then
    if v_self is null then perform app.fail('not_a_driver', 403); end if;
    return v_self;
  end if;
  if p_driver = v_self then return v_self; end if;
  select operator_id into v_op from public.drivers where id = p_driver;
  if v_op is null then perform app.fail('driver_not_found', 404); end if;
  perform app.require_role(v_op, case when p_write then array['admin','dispatcher'] else array['admin','dispatcher','agent'] end::public.member_role[]);
  return p_driver;
end $$;
revoke all on function app.timetable_driver(uuid, boolean) from public, anon, authenticated;

create or replace function public.driver_timetable_get(p_driver uuid default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  return app.timetable_json(app.timetable_driver(p_driver, false));
end $$;

-- p: {"shifts": [{"weekday": 1, "start": "05:00", "end": "14:00"}, …], "timeOff": [{"from": iso, "to": iso, "note": "…"}, …]}
-- Replaces the weekly hours and the future time off.
create or replace function public.driver_timetable_set(p jsonb, p_driver uuid default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_driver uuid; v_op uuid; s jsonb; t jsonb; v_from timestamptz; v_to timestamptz; v_start time; v_end time; n int := 0;
begin
  v_driver := app.timetable_driver(p_driver, true);
  select operator_id into v_op from public.drivers where id = v_driver;
  if jsonb_typeof(p -> 'shifts') is distinct from 'array' or jsonb_array_length(p -> 'shifts') > 28 then perform app.fail('invalid_timetable', 422); end if;
  if p ? 'timeOff' and (jsonb_typeof(p -> 'timeOff') <> 'array' or jsonb_array_length(p -> 'timeOff') > 30) then perform app.fail('invalid_timetable', 422); end if;
  -- weekly hours
  delete from public.driver_availability where driver_id = v_driver and kind = 'recurring_shift';
  for s in select * from jsonb_array_elements(p -> 'shifts') loop
    begin
      v_start := (s ->> 'start')::time; v_end := (s ->> 'end')::time;
    exception when others then perform app.fail('invalid_timetable', 422);
    end;
    if (s ->> 'weekday')::int not between 0 and 6 or v_start = v_end then perform app.fail('invalid_timetable', 422); end if;
    insert into public.driver_availability (operator_id, driver_id, kind, weekday, start_local, end_local)
    values (v_op, v_driver, 'recurring_shift', (s ->> 'weekday')::int, v_start, v_end);
    n := n + 1;
  end loop;
  -- time off (future and current ones are replaced; past ones stay as history)
  if p ? 'timeOff' then
    delete from public.driver_availability where driver_id = v_driver and kind = 'unavailable' and upper(during) > now();
    for t in select * from jsonb_array_elements(p -> 'timeOff') loop
      begin
        v_from := (t ->> 'from')::timestamptz; v_to := (t ->> 'to')::timestamptz;
      exception when others then perform app.fail('invalid_timetable', 422);
      end;
      if v_to <= v_from or v_to <= now() or v_to - v_from > interval '120 days' then perform app.fail('invalid_time_off', 422); end if;
      insert into public.driver_availability (operator_id, driver_id, kind, during, note)
      values (v_op, v_driver, 'unavailable', tstzrange(v_from, v_to, '[)'), left(nullif(trim(t ->> 'note'), ''), 120));
    end loop;
  end if;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail)
  values (v_op, auth.uid(), case when p_driver is null then 'driver' else 'user' end, 'driver.timetable_saved', 'drivers', v_driver,
          jsonb_build_object('shifts', n));
  return app.timetable_json(v_driver);
end $$;

revoke all on function public.driver_timetable_get(uuid), public.driver_timetable_set(jsonb, uuid) from public, anon;
grant execute on function public.driver_timetable_get(uuid), public.driver_timetable_set(jsonb, uuid) to authenticated;

-- Despacho: every driver's timetable in one go (for the Drivers list and the "who works at…" check).
create or replace function public.dispatch_timetables() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  return coalesce((select jsonb_object_agg(d.id, app.timetable_json(d.id)) from public.drivers d where d.operator_id = v_op and d.active), '{}'::jsonb);
end $$;
revoke all on function public.dispatch_timetables() from public, anon;
grant execute on function public.dispatch_timetables() to authenticated;

-- Despacho: which drivers work at a given time (and for how long a trip), with the reason for the others.
create or replace function public.dispatch_who_works(p_at timestamptz, p_minutes int default 60) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_tz text;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  select timezone into v_tz from public.operators where id = v_op;
  return coalesce((select jsonb_agg(jsonb_build_object('driverId', d.id, 'name', d.full_name,
            'works', app.driver_works_at(d.id, p_at, p_at + make_interval(mins => greatest(1, least(p_minutes, 600))), v_tz),
            'hasTimetable', exists (select 1 from public.driver_availability a where a.driver_id = d.id and a.kind in ('recurring_shift', 'available')),
            'timeOff', exists (select 1 from public.driver_availability a where a.driver_id = d.id and a.kind = 'unavailable'
                                and a.during && tstzrange(p_at, p_at + make_interval(mins => greatest(1, least(p_minutes, 600))), '[)')))
            order by d.full_name)
     from public.drivers d where d.operator_id = v_op and d.active and d.approval_status = 'approved'), '[]'::jsonb);
end $$;
revoke all on function public.dispatch_who_works(timestamptz, int) from public, anon;
grant execute on function public.dispatch_who_works(timestamptz, int) to authenticated;
