-- SoyTuTaxi · Driver WhatsApp line (testing mode: the driver is recognised by their WhatsApp number).
-- A driver sends their GPS location on the driver line → on shift and on the map, gets offers;
-- "END"/"FIN" → off shift. Offers then go out from the driver line while its 24 h window is open.

alter table public.drivers add column if not exists wa_line_seen_at timestamptz;

-- Same person, both ways Argentine mobiles are written (+54 9 11… and +54 11…).
create or replace function app.wa_phone_variants(p text) returns text[] language sql immutable as $$
  select array_remove(array[
    '+' || d,
    case when d like '549%' then '+54' || substr(d, 4) when d like '54%' then '+549' || substr(d, 3) end
  ], null)
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as d) x;
$$;

-- Service role only (the whatsapp function). p_event: 'location' | 'end' | 'message'.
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
    insert into public.driver_locations (driver_id, operator_id, lat, lng, accuracy_m, heading, speed_mps, recorded_at, received_at)
    values (d.id, d.operator_id, p_lat, p_lng, null, null, null, now(), now())
    on conflict (driver_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = null, heading = null,
      speed_mps = null, recorded_at = excluded.recorded_at, received_at = now();
    if v_prev is null or now() - v_prev >= interval '30 seconds' then
      insert into public.driver_location_trail (operator_id, driver_id, lat, lng, recorded_at) values (d.operator_id, d.id, p_lat, p_lng, now());
    end if;
  end if;
  return jsonb_build_object('known', true, 'allowed', true, 'driverId', d.id, 'name', d.full_name,
    'wasOnShift', v_was, 'onShift', case p_event when 'location' then true when 'end' then false else v_was end);
end $$;

-- When the driver last wrote on the driver line (decides which number sends their offers).
create or replace function public.wa_driver_line_seen(p_operator uuid, p_wa text) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select max(wa_line_seen_at) from public.drivers where operator_id = p_operator and whatsapp_e164 = any(app.wa_phone_variants(p_wa));
$$;

revoke all on function public.wa_driver_line(uuid, text, text, double precision, double precision) from public, anon, authenticated;
revoke all on function public.wa_driver_line_seen(uuid, text) from public, anon, authenticated;
grant execute on function public.wa_driver_line(uuid, text, text, double precision, double precision) to service_role;
grant execute on function public.wa_driver_line_seen(uuid, text) to service_role;
