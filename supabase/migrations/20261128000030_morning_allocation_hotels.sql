-- SoyTuTaxi · Early-morning allocation from where drivers start, driver emergency details, hotel QR booking.
--
--  1. Driver emergency details (home address, map point, next of kin): admins only. A driver sees and edits their
--     own; dispatchers only ever see the area (nearest zone) and drive times, never the address.
--  2. Morning allocation (policy morning_allocation, default off): pre-booked trips with a pickup between
--     morning_from and morning_to (local, default 04:00–08:00) are offered the evening before (morning_offer_at,
--     default 20:00) to ONE driver at a time, the best one by where they start that morning:
--       first job of the day → their home point; after another job → that job's drop-off when it frees up.
--     Drivers who can't make the pickup minus a margin are left out; the rest are ranked by empty drive (5-minute
--     steps), then fewest morning jobs this week (fair rotation), then exact drive. Hardest bookings (fewest
--     possible drivers) go first. Declined or unanswered → the next driver. Nobody left (or under 2 h to go) → the
--     usual nearest-on-shift rounds take over and dispatch is alerted.
--  3. Hotel QR codes: each hotel/agency account gets a link (/h/<code>). The booking page opens with the pickup
--     fixed at the hotel; the guest pays as usual and the booking is tagged to the hotel (referral, not billing).

-- ===========================================================================
-- 1. Driver emergency details
-- ===========================================================================
create table public.driver_private (
  driver_id       uuid primary key references public.drivers(id) on delete cascade,
  operator_id     uuid not null references public.operators(id) on delete cascade,
  home_address    text check (length(home_address) <= 200),
  home_lat        double precision check (home_lat between -90 and 90),
  home_lng        double precision check (home_lng between -180 and 180),
  home_area       text check (length(home_area) <= 80),          -- nearest zone: what dispatch may see
  kin_name        text check (length(kin_name) <= 120),
  kin_phone       text check (kin_phone ~ '^\+?[0-9 ()-]{6,24}$'),
  kin_relation    text check (length(kin_relation) <= 60),
  updated_by      uuid,
  updated_at      timestamptz not null default now()
);
alter table public.driver_private enable row level security;
alter table public.driver_private force row level security;
create policy driver_private_admin_read on public.driver_private for select to authenticated using (app.is_admin(operator_id));

create or replace function app.km(lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision)
returns double precision language sql immutable as $$
  select 6371 * 2 * asin(sqrt(power(sin(radians(lat2 - lat1) / 2), 2)
         + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)));
$$;

create or replace function app.zone_centre(p_zone uuid, out lat double precision, out lng double precision)
language sql stable set search_path = public, pg_temp as $$
  select avg((p ->> 1)::float8), avg((p ->> 0)::float8) from public.zones z, jsonb_array_elements(z.polygon -> 0) p where z.id = p_zone;
$$;

-- The zone whose centre is nearest a point (the driver's "area").
create or replace function app.area_of(p_operator uuid, p_lat double precision, p_lng double precision) returns text
language sql stable set search_path = public, pg_temp as $$
  select z.name from public.zones z, lateral app.zone_centre(z.id) c
   where z.operator_id = p_operator and z.active and c.lat is not null
   order by app.km(p_lat, p_lng, c.lat, c.lng) limit 1;
$$;

create or replace function app.save_driver_private(p_driver uuid, p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_lat double precision; v_lng double precision; r public.driver_private;
begin
  select operator_id into v_op from public.drivers where id = p_driver;
  if v_op is null then perform app.fail('driver_not_found', 404); end if;
  v_lat := nullif(p ->> 'homeLat', '')::float8; v_lng := nullif(p ->> 'homeLng', '')::float8;
  if (v_lat is null) <> (v_lng is null) then perform app.fail('invalid_point', 422); end if;
  insert into public.driver_private as dp (driver_id, operator_id, home_address, home_lat, home_lng, home_area,
                                           kin_name, kin_phone, kin_relation, updated_by, updated_at)
  values (p_driver, v_op, nullif(trim(p ->> 'homeAddress'), ''), v_lat, v_lng,
          case when v_lat is not null then app.area_of(v_op, v_lat, v_lng) end,
          nullif(trim(p ->> 'kinName'), ''), nullif(trim(p ->> 'kinPhone'), ''), nullif(trim(p ->> 'kinRelation'), ''), p_actor, now())
  on conflict (driver_id) do update set
    home_address = excluded.home_address, home_lat = excluded.home_lat, home_lng = excluded.home_lng, home_area = excluded.home_area,
    kin_name = excluded.kin_name, kin_phone = excluded.kin_phone, kin_relation = excluded.kin_relation,
    updated_by = excluded.updated_by, updated_at = now()
  returning * into r;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id)
  values (v_op, p_actor, 'user', 'driver.private_saved', 'drivers', p_driver);   -- what changed is never logged
  return jsonb_build_object('homeAddress', r.home_address, 'homeLat', r.home_lat, 'homeLng', r.home_lng, 'homeArea', r.home_area,
                            'kinName', r.kin_name, 'kinPhone', r.kin_phone, 'kinRelation', r.kin_relation, 'updatedAt', r.updated_at);
end $$;
revoke all on function app.save_driver_private(uuid, uuid, jsonb) from public, anon, authenticated;

create or replace function app.driver_private_json(p_driver uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select jsonb_build_object('homeAddress', home_address, 'homeLat', home_lat, 'homeLng', home_lng, 'homeArea', home_area,
                                             'kinName', kin_name, 'kinPhone', kin_phone, 'kinRelation', kin_relation, 'updatedAt', updated_at)
                     from public.driver_private where driver_id = p_driver), '{}'::jsonb);
$$;
revoke all on function app.driver_private_json(uuid) from public, anon, authenticated;

-- The signed-in driver's own details.
create or replace function public.driver_private_get() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid;
begin
  select id into v from app.current_driver_ids() id limit 1;
  if v is null then perform app.fail('not_a_driver', 403); end if;
  return app.driver_private_json(v);
end $$;
create or replace function public.driver_private_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v uuid;
begin
  select id into v from app.current_driver_ids() id limit 1;
  if v is null then perform app.fail('not_a_driver', 403); end if;
  return app.save_driver_private(v, auth.uid(), p);
end $$;
-- Admins: any driver of their operator.
create or replace function public.admin_driver_private_get(p_driver uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select operator_id into v_op from public.drivers where id = p_driver;
  if v_op is null then perform app.fail('driver_not_found', 404); end if;
  perform app.require_role(v_op, array['admin']::public.member_role[]);
  return app.driver_private_json(p_driver);
end $$;
create or replace function public.admin_driver_private_set(p_driver uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_actor uuid;
begin
  select operator_id into v_op from public.drivers where id = p_driver;
  if v_op is null then perform app.fail('driver_not_found', 404); end if;
  v_actor := app.require_role(v_op, array['admin']::public.member_role[]);
  return app.save_driver_private(p_driver, v_actor, p);
end $$;
revoke all on function public.driver_private_get(), public.driver_private_set(jsonb), public.admin_driver_private_get(uuid),
  public.admin_driver_private_set(uuid, jsonb) from public, anon;
grant execute on function public.driver_private_get(), public.driver_private_set(jsonb), public.admin_driver_private_get(uuid),
  public.admin_driver_private_set(uuid, jsonb) to authenticated;

-- ===========================================================================
-- 2. Morning allocation
-- ===========================================================================
alter table public.bookings
  add column morning_state text check (morning_state in ('offering', 'exhausted')),
  add column morning_rounds int not null default 0;

create or replace function app.tz_of(b public.bookings) returns text
language sql stable set search_path = public, pg_temp as $$
  select coalesce((select timezone from public.operators where id = b.operator_id), 'America/Argentina/Buenos_Aires');
$$;

create or replace function app.morning_cfg(b public.bookings) returns jsonb
language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'on',        coalesce((app.policy_for(b) ->> 'morning_allocation')::boolean, false),
    'from',      coalesce(app.policy_for(b) ->> 'morning_from', '04:00'),
    'to',        coalesce(app.policy_for(b) ->> 'morning_to', '08:00'),
    'offer_at',  coalesce(app.policy_for(b) ->> 'morning_offer_at', '20:00'),
    'accept',    coalesce((app.policy_for(b) ->> 'morning_accept_minutes')::int, 45),
    'margin',    coalesce((app.policy_for(b) ->> 'morning_margin_minutes')::int, 10),
    'speed',     coalesce((app.policy_for(b) ->> 'morning_speed_kmh')::numeric, 35),
    'handover',  coalesce((app.policy_for(b) ->> 'morning_handover_minutes')::int, 120));
$$;

-- Is this booking's pickup in the morning window (local time)?
create or replace function app.is_morning(b public.bookings) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select (b.agreed_pickup_at at time zone app.tz_of(b))::time >= (app.morning_cfg(b) ->> 'from')::time
     and (b.agreed_pickup_at at time zone app.tz_of(b))::time <  (app.morning_cfg(b) ->> 'to')::time;
$$;

-- Handled by the morning allocator (not by the nearest-on-shift rounds) right now?
create or replace function app.morning_managed(b public.bookings) returns boolean
language sql stable set search_path = public, pg_temp as $$
  select (app.morning_cfg(b) ->> 'on')::boolean and app.is_morning(b) and b.morning_state is distinct from 'exhausted'
     and b.agreed_pickup_at > now() + make_interval(mins => (app.morning_cfg(b) ->> 'handover')::int);
$$;

-- When the evening offers open for this booking: the day before, at morning_offer_at (local).
create or replace function app.morning_opens_at(b public.bookings) returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select (((b.agreed_pickup_at at time zone app.tz_of(b))::date - 1) + (app.morning_cfg(b) ->> 'offer_at')::time) at time zone app.tz_of(b);
$$;

-- Where a booking starts and ends (lat/lng).
create or replace function app.booking_points(b public.bookings,
  out pick_lat double precision, out pick_lng double precision, out drop_lat double precision, out drop_lng double precision)
language plpgsql stable set search_path = public, pg_temp as $$
declare a record; z record;
begin
  select lat, lng into a from public.airports where id = b.airport_id;
  select * into z from app.zone_centre(b.zone_id);
  if b.direction = 'to_airport' then
    pick_lat := coalesce(nullif(b.pickup_place ->> 'lat', '')::float8, z.lat);
    pick_lng := coalesce(nullif(b.pickup_place ->> 'lng', '')::float8, z.lng);
    drop_lat := a.lat; drop_lng := a.lng;
  else
    pick_lat := a.lat; pick_lng := a.lng;
    drop_lat := coalesce(nullif(b.dropoff_place ->> 'lat', '')::float8, z.lat);
    drop_lng := coalesce(nullif(b.dropoff_place ->> 'lng', '')::float8, z.lng);
  end if;
end $$;

-- Ranked drivers for a morning booking. drive_min = straight line × 1.35 at the morning speed, + 5 min allowance.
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
       and app.driver_works_at(d.id, b.agreed_pickup_at, b.agreed_pickup_at + interval '1 minute', app.tz_of(b))
       and not exists (select 1 from public.assignments s, span where s.driver_id = d.id and s.state <> 'released' and s.occupied && span.r)
       -- an open offer for another booking at the same time keeps the driver for that one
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
  )
  select j.id, j.vehicle_id, j.start_kind, j.home_area, j.drive_min, j.free_at, j.slack_min,
         (j.slack_min is null or j.slack_min >= 0) as feasible, j.week_jobs,
         (row_number() over (order by (j.slack_min is null or j.slack_min >= 0) desc, (j.drive_min is null),
                                      round(coalesce(j.drive_min, 999) / 5.0), j.week_jobs, j.drive_min, j.id))::int as rank
    from judged j
   order by rank;
$$;
revoke all on function app.morning_candidates(public.bookings) from public, anon, authenticated;

-- One pass: hardest bookings first, each offered to its best driver (one at a time).
create or replace function app.morning_allocate() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; best record; n int := 0; v_mins int; cfg jsonb;
begin
  for b in
    select bk.* from public.bookings bk
     where bk.state = 'needs_driver' and not bk.desk_hold and not bk.board_hold
       and bk.agreed_pickup_at > now() and app.morning_managed(bk)
       and now() >= app.morning_opens_at(bk)
       and not exists (select 1 from public.booking_offers o where o.booking_id = bk.id and o.status = 'open')
     order by (select count(*) from app.morning_candidates(bk) c where c.feasible), bk.agreed_pickup_at
     for update skip locked
  loop
    cfg := app.morning_cfg(b);
    select * into best from app.morning_candidates(b) c where c.feasible order by c.rank limit 1;
    if best.driver_id is null then
      update public.bookings set morning_state = 'exhausted' where id = b.id;
      perform app.raise_exception_once(b, 'morning_no_driver', 'critical',
        'Sin chofer de madrugada para ' || b.reference || ': pasa a los choferes conectados más cercanos');
      continue;
    end if;
    begin
      perform app.offer_core(b, null, array[best.driver_id], 1, true);
    exception when others then
      if sqlerrm = 'no_eligible_drivers' then
        update public.bookings set morning_state = 'exhausted' where id = b.id;
        continue;
      end if;
      raise;
    end;
    -- longer to answer than an instant offer, but never past a quarter of the time left
    v_mins := least((cfg ->> 'accept')::int, greatest(10, (extract(epoch from (b.agreed_pickup_at - now())) / 60 / 4)::int));
    update public.booking_offers set expires_at = now() + make_interval(mins => v_mins)
     where booking_id = b.id and status = 'open';
    update public.bookings set morning_state = 'offering', morning_rounds = morning_rounds + 1, auto_dispatch = true where id = b.id;
    insert into public.trip_events (operator_id, booking_id, kind, payload)
    values (b.operator_id, b.id, 'booking.morning_offer',
            jsonb_build_object('driver', best.driver_id, 'start', best.start_kind, 'drive_min', best.drive_min, 'rank_round', b.morning_rounds + 1));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function app.morning_allocate() from public, anon, authenticated;

-- escalate_board (from 20261127000007) + the morning pass first; morning-managed bookings are skipped by the rounds.
create or replace function app.escalate_board() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; n int := 0; v_max int; v_first boolean;
begin
  perform app.expire_stale();
  begin
    n := n + app.morning_allocate();
  exception when others then
    raise warning 'morning allocation failed: %', sqlerrm;   -- never stops the normal rounds
  end;
  for b in
    select * from public.bookings bk
     where bk.state = 'needs_driver' and not bk.board_hold and not bk.desk_hold and bk.agreed_pickup_at > now()
       and not app.morning_managed(bk)
       and (
         (bk.board_closed_at is null and bk.agreed_pickup_at <= now() + make_interval(hours => app.board_cutoff_hours(bk)))
         or (bk.auto_dispatch and not exists (select 1 from public.booking_offers o where o.booking_id = bk.id and o.status = 'open'))
       )
     order by bk.agreed_pickup_at
     for update skip locked
  loop
    v_max := app.setting_int(b, 'auto_dispatch_max_rounds', 5);
    v_first := not b.auto_dispatch or b.morning_rounds > 0 and b.auto_rounds = 0;
    if b.auto_rounds >= v_max then
      perform app.raise_exception_once(b, 'auto_dispatch_exhausted', 'critical',
        'Nadie aceptó ' || b.reference || ' tras ' || b.auto_rounds || ' rondas automáticas');
      continue;
    end if;
    update public.bookings set auto_dispatch = true, board_closed_at = coalesce(board_closed_at, now()) where id = b.id
      returning * into b;
    if v_first then
      perform app.raise_exception_once(b, 'auto_dispatch_started', 'warning',
        b.reference || ' sin chofer: se ofrece automáticamente a los más cercanos');
    end if;
    begin
      perform app.offer_core(b, null, null, null, true);
      update public.bookings set auto_rounds = auto_rounds + 1 where id = b.id;
      n := n + 1;
    exception when others then
      if sqlerrm = 'no_eligible_drivers' then
        perform app.raise_exception_once(b, 'no_driver_available', 'critical',
          'No hay choferes libres y habilitados para ' || b.reference);
      else
        raise;
      end if;
    end;
  end loop;
  return n;
end $$;

-- Dispatch: who the allocator would pick for a booking, with areas and drive times only (never addresses).
create or replace function public.dispatch_morning_candidates(p_booking uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking;
  if b.id is null then perform app.fail('booking_not_found', 404); end if;
  perform app.require_role(b.operator_id, array['admin','dispatcher','agent']::public.member_role[]);
  return jsonb_build_object(
    'morning', app.is_morning(b), 'enabled', (app.morning_cfg(b) ->> 'on')::boolean, 'managed', app.morning_managed(b),
    'opensAt', app.morning_opens_at(b), 'state', b.morning_state, 'rounds', b.morning_rounds,
    'candidates', coalesce((select jsonb_agg(jsonb_build_object(
        'driverId', c.driver_id, 'name', d.full_name, 'start', c.start_kind, 'area', c.area, 'driveMin', c.drive_min,
        'readyAt', c.ready_at, 'slackMin', c.slack_min, 'feasible', c.feasible, 'weekJobs', c.week_jobs, 'rank', c.rank,
        'offered', exists (select 1 from public.booking_offers o where o.booking_id = b.id and o.driver_id = c.driver_id and o.status = 'open'))
        order by c.rank)
      from (select * from app.morning_candidates(b) limit 8) c join public.drivers d on d.id = c.driver_id), '[]'::jsonb));
end $$;
revoke all on function public.dispatch_morning_candidates(uuid) from public, anon;
grant execute on function public.dispatch_morning_candidates(uuid) to authenticated;

-- ===========================================================================
-- 3. Hotel QR codes
-- ===========================================================================
alter table public.accounts
  add column qr_code   text unique check (qr_code ~ '^[a-z0-9]{6,24}$'),
  add column pickup_lat double precision check (pickup_lat between -90 and 90),
  add column pickup_lng double precision check (pickup_lng between -180 and 180),
  add column zone_id   uuid references public.zones(id);
alter table public.bookings
  add column referral_account_id uuid references public.accounts(id);
create index bookings_referral_idx on public.bookings (referral_account_id, agreed_pickup_at) where referral_account_id is not null;

-- Staff: make (or replace) an account's QR code and set where guests are picked up.
create or replace function public.account_qr_set(p_account uuid, p_zone_code text, p_lat double precision, p_lng double precision, p_new boolean default false)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare a public.accounts; v_actor uuid; v_zone uuid;
begin
  select * into a from public.accounts where id = p_account for update;
  if a.id is null then perform app.fail('account_not_found', 404); end if;
  v_actor := app.require_role(a.operator_id, array['admin','dispatcher']::public.member_role[]);
  if p_zone_code is not null then
    select id into v_zone from public.zones where operator_id = a.operator_id and code = p_zone_code and active;
    if v_zone is null then perform app.fail('zone_not_found', 422); end if;
  end if;
  if (p_lat is null) <> (p_lng is null) then perform app.fail('invalid_point', 422); end if;
  update public.accounts
     set qr_code = case when p_new or qr_code is null then substr(md5(gen_random_uuid()::text), 1, 10) else qr_code end,
         zone_id = coalesce(v_zone, zone_id), pickup_lat = coalesce(p_lat, pickup_lat), pickup_lng = coalesce(p_lng, pickup_lng)
   where id = a.id returning * into a;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id)
  values (a.operator_id, v_actor, 'user', 'account.qr_set', 'accounts', a.id);
  return jsonb_build_object('qrCode', a.qr_code, 'zoneId', a.zone_id, 'lat', a.pickup_lat, 'lng', a.pickup_lng);
end $$;
revoke all on function public.account_qr_set(uuid, text, double precision, double precision, boolean) from public, anon;
grant execute on function public.account_qr_set(uuid, text, double precision, double precision, boolean) to authenticated;

-- Public (via the API): what the booking page needs for a hotel's QR code. Nothing private.
create or replace function public.hotel_by_code(p_code text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('code', a.qr_code, 'name', a.name, 'kind', a.kind, 'address', a.address,
                            'zoneCode', z.code, 'lat', a.pickup_lat, 'lng', a.pickup_lng)
    from public.accounts a left join public.zones z on z.id = a.zone_id
   where a.qr_code = lower(p_code) and a.active and p_code ~* '^[a-z0-9]{6,24}$';
$$;
revoke all on function public.hotel_by_code(text) from public, anon, authenticated;
grant execute on function public.hotel_by_code(text) to service_role;

-- Tag a new booking with the hotel whose QR code it came from (the guest still pays; not billed to the hotel).
create or replace function public.booking_set_referral(p_booking uuid, p_code text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_acc uuid; v_op uuid;
begin
  select operator_id into v_op from public.bookings where id = p_booking and created_at > now() - interval '10 minutes';
  if v_op is null then return false; end if;
  select id into v_acc from public.accounts where operator_id = v_op and qr_code = lower(p_code) and active;
  if v_acc is null then return false; end if;
  update public.bookings set referral_account_id = v_acc where id = p_booking and referral_account_id is null;
  insert into public.trip_events (operator_id, booking_id, kind, payload)
  values (v_op, p_booking, 'booking.referral', jsonb_build_object('account', v_acc));
  return true;
end $$;
revoke all on function public.booking_set_referral(uuid, text) from public, anon, authenticated;
grant execute on function public.booking_set_referral(uuid, text) to service_role;

-- Accounts list for staff: QR code, pickup point and referral counts added.
create or replace function public.account_qr_list() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid;
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher', 'agent') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'qrCode', a.qr_code, 'zoneCode', z.code,
            'lat', a.pickup_lat, 'lng', a.pickup_lng, 'address', a.address,
            'referrals30d', (select count(*) from public.bookings b where b.referral_account_id = a.id and b.created_at > now() - interval '30 days'),
            'referralsTotal', (select count(*) from public.bookings b where b.referral_account_id = a.id)) order by a.name)
     from public.accounts a left join public.zones z on z.id = a.zone_id where a.operator_id = v_op and a.active), '[]'::jsonb);
end $$;
revoke all on function public.account_qr_list() from public, anon;
grant execute on function public.account_qr_list() to authenticated;
