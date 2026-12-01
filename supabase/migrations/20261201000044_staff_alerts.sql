-- Staff alerts and stalled-chat nudges (review log, 1 Dec):
--  * desk_settings.alert_phones: WhatsApp numbers (E.164) of the team that get alerts. Set on the Central page.
--  * app.queue_staff_alerts(), every minute:
--      - every new CRITICAL exception (no driver available, morning allocation failed, nobody accepted, flight not
--        found…) → one WhatsApp alert per staff number;
--      - a booking still without a driver 3 h and 1 h before pickup → alert (once per threshold);
--      - a trip still "confirmed" 3 h after its pickup (never completed or closed) → alert once;
--      - a WhatsApp booking chat that stopped mid-way (bot asked, passenger silent 30 min – 6 h) → one friendly
--        nudge to the passenger (inside the 24 h window, so a normal message) and an alert to staff. Once a day
--        per chat at most.
--  * Jobs go through the existing outbox: kinds notify.staff.alert and notify.passenger.nudge, payload
--    {phone, text}. The whatsapp function sends them (template notify.staff.alert outside the 24 h window).
--  * wa_booking_for_change: a passenger's booking for the WhatsApp bot to change it (same path as Sofía: wa_passenger_change).
--  * Additive only: new column, new functions, one new cron job.

alter table public.desk_settings
  add column if not exists alert_phones text[] not null default '{}';

-- Staff: who gets the WhatsApp alerts. Numbers in E.164 (+54911…, +44…); max 5.
create or replace function public.desk_set_alert_phones(p_phones text[])
returns text[] language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid; v_actor uuid; v_clean text[];
begin
  select m.operator_id into v_op from public.memberships m
   where m.user_id = auth.uid() and m.active and m.role in ('admin', 'dispatcher') limit 1;
  if v_op is null then perform app.fail('forbidden', 403); end if;
  v_actor := app.require_role(v_op, array['admin','dispatcher']::public.member_role[]);
  select coalesce(array_agg(distinct '+' || regexp_replace(p, '\D', '', 'g')), '{}') into v_clean
    from unnest(coalesce(p_phones, '{}')) p where length(regexp_replace(p, '\D', '', 'g')) between 8 and 15;
  if cardinality(v_clean) > 5 then perform app.fail('too_many_phones', 422); end if;
  insert into public.desk_settings (operator_id, alert_phones, updated_by, updated_at)
  values (v_op, v_clean, v_actor, now())
  on conflict (operator_id) do update set alert_phones = excluded.alert_phones, updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail)
  values (v_op, v_actor, 'user', 'desk.alert_phones', 'desk_settings', v_op, jsonb_build_object('count', cardinality(v_clean)));
  return v_clean;
end $$;
revoke all on function public.desk_set_alert_phones(text[]) from public, anon;
grant execute on function public.desk_set_alert_phones(text[]) to authenticated, service_role;

-- When the team member last wrote to the passenger line (their 24 h window), for staff alerts.
create or replace function public.wa_last_inbound(p_operator uuid, p_wa text) returns timestamptz
language sql stable security definer set search_path = public, pg_temp as $$
  select max(last_inbound_at) from public.wa_conversations
   where operator_id = p_operator and regexp_replace(wa_id, '\D', '', 'g') = regexp_replace(p_wa, '\D', '', 'g');
$$;
revoke all on function public.wa_last_inbound(uuid, text) from public, anon, authenticated;
grant execute on function public.wa_last_inbound(uuid, text) to service_role;

create or replace function app.staff_alert(p_operator uuid, p_key text, p_text text) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_phones text[]; p text; n int := 0;
begin
  select alert_phones into v_phones from public.desk_settings where operator_id = p_operator;
  foreach p in array coalesce(v_phones, '{}') loop
    insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload)
    values (p_operator, 'notify.staff.alert', 'staff:' || p_key || ':' || p, jsonb_build_object('phone', p, 'text', left(p_text, 900)))
    on conflict do nothing;
    if found then n := n + 1; end if;
  end loop;
  return n;
end $$;

create or replace function app.trip_line(b public.bookings) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select b.reference || ' · ' || to_char(b.agreed_pickup_at at time zone o.timezone, 'DD/MM HH24:MI') || ' · '
      || case b.direction when 'from_airport' then coalesce(a.iata, '') || coalesce(' (' || b.flight_designator || ')', '') || ' → ' || coalesce(b.dropoff_place ->> 'label', '')
                          when 'to_airport' then coalesce(b.pickup_place ->> 'label', '') || ' → ' || coalesce(a.iata, '')
                          else coalesce(b.pickup_place ->> 'label', '') || ' → ' || coalesce(b.dropoff_place ->> 'label', '') end
      || ' · ' || b.passengers || ' pax · ' || coalesce(p.full_name, '') || coalesce(' ' || p.phone_e164, '')
    from public.operators o
    left join public.airports a on a.id = b.airport_id
    left join public.passengers p on p.id = b.passenger_id
   where o.id = b.operator_id;
$$;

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

  if n > 0 then perform app.kick_whatsapp_outbox(); end if;
  return n;
end $$;
revoke all on function app.queue_staff_alerts(timestamptz) from public, anon, authenticated;

-- Flight tracking: the provider has no such flight for that day (e.g. "AR131", a number cut short).
create or replace function public.flight_tracking_not_found(p_booking uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings;
begin
  select * into b from public.bookings where id = p_booking;
  if b.id is null then return; end if;
  update public.bookings set flight_checked_at = now() where id = b.id;
  perform app.raise_exception_once(b, 'flight_not_found', 'warning',
    'El vuelo ' || b.flight_designator || ' no figura para el ' || to_char(b.flight_local_arrival_date, 'DD/MM')
    || ' en ' || coalesce((select iata from public.airports where id = b.airport_id), 'el aeropuerto')
    || ': revisá el número con el pasajero');
end $$;
revoke all on function public.flight_tracking_not_found(uuid) from public, anon, authenticated;
grant execute on function public.flight_tracking_not_found(uuid) to service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('soytutaxi-staff-alerts', '* * * * *', 'select app.queue_staff_alerts()');
  end if;
end $$;

-- WhatsApp: a passenger's booking as the bot needs it to change it ("somos 2", "cambiá la dirección"…). Only bookings
-- of that phone number, not cancelled/closed. The change itself goes through wa_passenger_change (p_via 'whatsapp').
create or replace function public.wa_booking_for_change(p_operator uuid, p_phone text, p_reference text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'reference', b.reference, 'state', b.state, 'direction', b.direction, 'airport', a.iata, 'zoneCode', z.code,
    'pickup', b.pickup_place, 'dropoff', b.dropoff_place,
    'date', coalesce(b.flight_local_arrival_date::text, to_char(b.agreed_pickup_at at time zone o.timezone, 'YYYY-MM-DD')),
    'time', case when b.direction = 'from_airport' and b.flight_scheduled_arrival_at is not null
                 then to_char(b.flight_scheduled_arrival_at at time zone o.timezone, 'HH24:MI')
                 else to_char(b.agreed_pickup_at at time zone o.timezone, 'HH24:MI') end,
    'pickupAt', b.agreed_pickup_at, 'flight', b.flight_designator,
    'passengers', b.passengers, 'largeBags', b.large_bags, 'carryOn', b.carry_on, 'vehicleClass', b.vehicle_class,
    'paymentMode', b.payment_mode, 'amountMinor', b.amount_minor, 'currency', b.currency, 'name', p.full_name)
    from public.bookings b
    join public.passengers p on p.id = b.passenger_id
    join public.operators o on o.id = b.operator_id
    left join public.airports a on a.id = b.airport_id
    left join public.zones z on z.id = b.zone_id
   where b.operator_id = p_operator and b.reference = upper(p_reference) and p.phone_e164 = p_phone
     and b.state not in ('cancelled', 'closed');
$$;
revoke all on function public.wa_booking_for_change(uuid, text, text) from public, anon, authenticated;
grant execute on function public.wa_booking_for_change(uuid, text, text) to service_role;
