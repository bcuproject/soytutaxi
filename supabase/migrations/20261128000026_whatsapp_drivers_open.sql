-- SoyTuTaxi · Testing: anyone who writes to the WhatsApp driver line works as a driver, no registration.
-- Policy key whatsapp_driver_open (default false). When on, an unknown number is created as an approved driver
-- (name from the WhatsApp profile, source 'whatsapp') with a standard vehicle so offers can reach them, and an
-- application still under review is approved. Suspended or rejected drivers stay blocked (a staff decision).

alter table public.drivers drop constraint if exists drivers_source_check;
alter table public.drivers add constraint drivers_source_check check (source in ('staff', 'signup', 'whatsapp'));

drop function if exists public.wa_driver_line(uuid, text, text, double precision, double precision);

create or replace function public.wa_driver_line(p_operator uuid, p_wa text, p_event text,
  p_lat double precision default null, p_lng double precision default null, p_name text default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.drivers; v_prev timestamptz; v_was boolean; v_open boolean; v_digits text; vc public.vehicle_classes;
        v_name text; v_created boolean := false;
begin
  if p_event not in ('location', 'end', 'message') then perform app.fail('invalid_event', 422); end if;
  v_open := coalesce((select (config ->> 'whatsapp_driver_open')::boolean from public.policies
                       where operator_id = p_operator order by created_at desc limit 1), false);
  select * into d from public.drivers
   where operator_id = p_operator and whatsapp_e164 = any(app.wa_phone_variants(p_wa))
   order by (approval_status = 'approved' and active) desc, created_at desc limit 1;

  if d.id is null then
    if not v_open then return jsonb_build_object('known', false); end if;
    v_digits := regexp_replace(coalesce(p_wa, ''), '\D', '', 'g');
    if length(v_digits) < 8 then return jsonb_build_object('known', false); end if;
    v_name := coalesce(nullif(left(btrim(regexp_replace(coalesce(p_name, ''), '[[:cntrl:]]', '', 'g')), 80), ''), 'Chofer …' || right(v_digits, 4));
    insert into public.drivers (operator_id, full_name, whatsapp_e164, approval_status, active, source, whatsapp_verified_at, reviewed_at, review_note)
    values (p_operator, v_name, '+' || v_digits, 'approved', true, 'whatsapp', now(), now(), 'Alta automática por WhatsApp (pruebas)')
    returning * into d;
    -- A standard vehicle so offers can reach them; dispatch can change it in Plantel.
    select * into vc from public.vehicle_classes where operator_id = p_operator and active order by sort_order limit 1;
    if vc.code is not null then
      begin
        perform app.assign_vehicle(p_operator, d.id, vc.code, 'WA' || right(v_digits, 7), 'Vehículo de prueba (WhatsApp)', vc.max_passengers, vc.max_large_bags);
      exception when others then null;   -- no vehicle: still a driver, dispatch can add one
      end;
    end if;
    insert into public.audit_log (operator_id, actor_kind, action, entity, entity_id, detail)
    values (p_operator, 'system', 'driver.whatsapp_autocreate', 'drivers', d.id, jsonb_build_object('name', v_name));
    v_created := true;
  elsif d.approval_status = 'pending' and d.active and v_open then
    update public.drivers set approval_status = 'approved', reviewed_at = now(), review_note = 'Aprobado automáticamente por WhatsApp (pruebas)'
     where id = d.id returning * into d;
  end if;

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
  return jsonb_build_object('known', true, 'allowed', true, 'driverId', d.id, 'name', d.full_name, 'created', v_created,
    'wasOnShift', v_was, 'onShift', case p_event when 'location' then true when 'end' then false else v_was end);
end $$;
revoke all on function public.wa_driver_line(uuid, text, text, double precision, double precision, text) from public, anon, authenticated;
grant execute on function public.wa_driver_line(uuid, text, text, double precision, double precision, text) to service_role;
