-- Driver rota (3 Dec): the team is told on WhatsApp (desk_settings.alert_phones) when
--  * a driver changes their own weekly hours or time off in the driver app (what they look like now), and
--  * the next 48 hours have hours with no driver on their timetable ("huecos"), checked once an hour.
-- Functions only: driver_timetable_set and app.queue_staff_alerts are redefined unchanged apart from these alerts.

create or replace function app.rota_day(p_weekday int) returns text
language sql immutable as $$ select (array['dom','lun','mar','mié','jue','vie','sáb'])[p_weekday + 1] $$;

-- "📅 Juan Pérez cambió su horario: lun 05:00–14:00, mar 05:00–14:00 · Ausente: 05/12 08:00 → 07/12 20:00 (vacaciones)"
create or replace function app.timetable_change_text(p_driver uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select '📅 ' || d.full_name || ' cambió su horario en la app:' || E'\n'
      || coalesce((select string_agg(app.rota_day(a.weekday) || ' ' || to_char(a.start_local, 'HH24:MI') || '–' || to_char(a.end_local, 'HH24:MI'), ', '
                                     order by (a.weekday + 6) % 7, a.start_local)
                     from public.driver_availability a where a.driver_id = d.id and a.kind = 'recurring_shift'), 'sin horas cargadas (no trabaja ningún día)')
      || coalesce(E'\nAusente: ' || (select string_agg(to_char(lower(a.during) at time zone o.timezone, 'DD/MM HH24:MI') || ' → '
                                                     || to_char(upper(a.during) at time zone o.timezone, 'DD/MM HH24:MI') || coalesce(' (' || a.note || ')', ''), ', '
                                                     order by lower(a.during))
                                      from public.driver_availability a where a.driver_id = d.id and a.kind = 'unavailable' and upper(a.during) > now()), '')
      || E'\nTurnos: Despacho → Choferes → Turnos.'
    from public.drivers d join public.operators o on o.id = d.operator_id where d.id = p_driver;
$$;
revoke all on function app.timetable_change_text(uuid) from public, anon, authenticated;

-- Hours with no driver working in the next 48 h (from 2 h ahead), one alert per gap. Runs at minute 7 of each hour.
-- Drivers without any timetable count as available (same rule as dispatch), so gaps only show once hours are loaded.
create or replace function app.queue_rota_gaps(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare o record; v_from timestamptz; v_to timestamptz; v_slot timestamptz; v_start timestamptz; v_works boolean; v_prev boolean; n int := 0;
  v_end timestamptz; v_text text;
begin
  if extract(minute from p_now)::int <> 7 then return 0; end if;
  v_from := date_trunc('hour', p_now) + interval '2 hours';
  v_to := v_from + interval '46 hours';
  for o in select op.id, op.timezone from public.operators op
            where exists (select 1 from public.drivers d where d.operator_id = op.id and d.active and d.approval_status = 'approved')
              and exists (select 1 from public.desk_settings s where s.operator_id = op.id and cardinality(s.alert_phones) > 0)
  loop
    -- A gap already running at the start of the window was announced before (or is too close to act on).
    v_prev := not exists (select 1 from public.drivers d where d.operator_id = o.id and d.active and d.approval_status = 'approved'
                            and app.driver_works_at(d.id, v_from - interval '1 hour', v_from, o.timezone));
    v_start := null;
    for v_slot in select g from generate_series(v_from, v_to - interval '1 hour', interval '1 hour') g loop
      v_works := exists (select 1 from public.drivers d where d.operator_id = o.id and d.active and d.approval_status = 'approved'
                          and app.driver_works_at(d.id, v_slot, v_slot + interval '1 hour', o.timezone));
      if not v_works and v_start is null then v_start := v_slot; end if;
      if v_start is not null and (v_works or v_slot = v_to - interval '1 hour') then
        v_end := case when v_works then v_slot else v_slot + interval '1 hour' end;
        if not (v_start = v_from and v_prev) then
          v_text := '🕳️ Sin choferes en horario: ' || app.rota_day(extract(dow from v_start at time zone o.timezone)::int) || ' '
            || to_char(v_start at time zone o.timezone, 'DD/MM HH24:MI') || ' – '
            || case when (v_end at time zone o.timezone)::date = (v_start at time zone o.timezone)::date then to_char(v_end at time zone o.timezone, 'HH24:MI')
                    else app.rota_day(extract(dow from v_end at time zone o.timezone)::int) || ' ' || to_char(v_end at time zone o.timezone, 'DD/MM HH24:MI') end
            || case when not v_works then ' (o más)' else '' end
            || E'\nNingún chofer tiene esas horas cargadas (o está ausente). Despacho → Choferes → Turnos.';
          n := n + app.staff_alert(o.id, 'gap:' || to_char(v_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24'), v_text);
        end if;
        v_start := null;
      end if;
    end loop;
  end loop;
  return n;
end $$;
revoke all on function app.queue_rota_gaps(timestamptz) from public, anon, authenticated;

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
  -- 3 Dec: the team hears when a driver changes their own hours or time off (once per 10 minutes of edits).
  if p_driver is null then
    perform app.staff_alert(v_op, 'tt:' || v_driver || ':' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24') || ':' || (extract(minute from now())::int / 10),
      app.timetable_change_text(v_driver));
    perform app.kick_whatsapp_outbox();
  end if;
  return app.timetable_json(v_driver);
end $$;

revoke all on function public.driver_timetable_set(jsonb, uuid) from public, anon;
grant execute on function public.driver_timetable_set(jsonb, uuid) to authenticated;

create or replace function app.queue_staff_alerts(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int := 0; r record; b public.bookings; v_h int; v_text text;
begin
  -- 1. New critical exceptions.
  for r in
    select e.id, e.operator_id, e.kind, e.summary, e.booking_id from public.exceptions e
     where (e.severity = 'critical' or e.kind in ('pickup_change_proposed', 'flight_not_found'))
       and e.state <> 'resolved' and e.created_at > p_now - interval '15 minutes'
  loop
    select * into b from public.bookings where id = r.booking_id;
    n := n + app.staff_alert(r.operator_id, 'exc:' || r.id,
      '⚠️ ' || r.summary || case when b.id is not null then E'\n' || app.trip_line(b) else '' end);
  end loop;

  -- 2. Still no driver 3 h / 1 h before pickup.
  for b in
    select * from public.bookings bk
     where bk.state = 'needs_driver' and not bk.desk_hold
       and bk.agreed_pickup_at > p_now and bk.agreed_pickup_at <= p_now + interval '3 hours'
  loop
    v_h := case when b.agreed_pickup_at <= p_now + interval '1 hour' then 1 else 3 end;
    n := n + app.staff_alert(b.operator_id, 'nodriver:' || v_h || ':' || b.id,
      '🚨 Sin chofer y la búsqueda es en menos de ' || v_h || ' h' || E'\n' || app.trip_line(b));
  end loop;

  -- 3. Trip still "confirmed" 3 h after pickup (never completed or closed). Only the last day, so old tests stay quiet.
  for b in
    select bk.* from public.bookings bk
     where bk.state = 'confirmed'
       and bk.agreed_pickup_at between p_now - interval '24 hours' and p_now - interval '3 hours'
       and not exists (select 1 from public.assignments s where s.booking_id = bk.id and s.trip_stage in ('complete', 'no_show'))
  loop
    n := n + app.staff_alert(b.operator_id, 'unclosed:' || b.id,
      '❓ El viaje sigue "confirmado" 3 h después de la búsqueda: ¿se hizo? Cerralo o marcá no-show.' || E'\n' || app.trip_line(b));
  end loop;

  -- 4. Arrivals whose flight we couldn't check (provider down or never answered) 4 h before pickup.
  for b in
    select bk.* from public.bookings bk
     where bk.direction = 'from_airport' and bk.flight_designator is not null
       and bk.state in ('needs_driver', 'held', 'confirmed') and not bk.desk_hold
       and bk.agreed_pickup_at between p_now and p_now + interval '4 hours'
       and (bk.flight_checked_at is null or bk.flight_checked_at < p_now - interval '2 hours')
  loop
    n := n + app.staff_alert(b.operator_id, 'flightunchecked:' || b.id,
      '✈️ No pudimos verificar el vuelo ' || b.flight_designator || ' (el servicio de vuelos no responde o no lo encuentra). Confirmá el aterrizaje con el pasajero.'
      || E'\n' || app.trip_line(b));
  end loop;

  -- 5. Booking chats that stopped mid-way: one nudge to the passenger, one alert to staff (once a day per chat).
  for r in
    select c.id, c.operator_id, c.wa_id, c.phone_e164, c.profile_name, c.step, c.locale, c.last_inbound_at, c.draft
      from public.wa_conversations c
     where c.step in ('direction','airport','zone','address','dropoff','pick','date','date_pick','time','flight',
                      'passengers','bags','carry','review','change','vehicle','name','payment')
       and not c.needs_staff
       and c.last_inbound_at between p_now - interval '6 hours' and p_now - interval '30 minutes'
       and exists (select 1 from public.wa_messages m where m.conversation_id = c.id and m.direction = 'out' and m.created_at >= c.last_inbound_at)
       and not exists (select 1 from public.outbox_jobs j where j.operator_id = c.operator_id
                        and j.dedupe_key = 'nudge:' || c.id || ':' || to_char(p_now at time zone 'UTC', 'YYYY-MM-DD'))
  loop
    v_text := case when coalesce(r.locale, 'es') like 'en%'
      then '👋 Shall we finish your booking? Just answer the last question here when you can, or type *staff* and a person will help.'
      else '👋 ¿Seguimos con tu reserva? Quedó a mitad de camino: respondé la última pregunta por acá cuando puedas, o escribí *staff* y te ayuda una persona.' end;
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (r.operator_id, 'notify.passenger.nudge', 'nudge:' || r.id || ':' || to_char(p_now at time zone 'UTC', 'YYYY-MM-DD'),
            jsonb_build_object('phone', coalesce(r.phone_e164, '+' || r.wa_id), 'text', v_text, 'conversation_id', r.id))
    on conflict do nothing;
    n := n + 1 + app.staff_alert(r.operator_id, 'stalled:' || r.id || ':' || to_char(p_now at time zone 'UTC', 'YYYY-MM-DD'),
      '💬 Chat de reserva sin terminar: ' || coalesce(r.profile_name, '') || ' ' || coalesce(r.phone_e164, '+' || r.wa_id)
      || ' quedó en "' || r.step || '" hace ' || round(extract(epoch from p_now - r.last_inbound_at) / 60) || ' min'
      || coalesce(' · ' || nullif(concat_ws(' → ', r.draft ->> 'airport', r.draft ->> 'placeText'), ''), '')
      || E'\nYa le mandamos un recordatorio. Respondele desde la Central si hace falta.');
  end loop;

  -- 6. Hours in the next 48 h with no driver on their timetable (3 Dec, driver rota). Once an hour.
  n := n + app.queue_rota_gaps(p_now);

  if n > 0 then perform app.kick_whatsapp_outbox(); end if;
  return n;
end $$;
revoke all on function app.queue_staff_alerts(timestamptz) from public, anon, authenticated;
