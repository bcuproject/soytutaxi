-- Callback requests reach the team (2 Dec: Nicolás asked Sofía for a Córdoba trip without a flight number; she left
-- a note "the team will contact you by WhatsApp" and nobody was told).
--  * app.queue_callback_alerts(), every minute: a call where Sofía asked for a callback (wants_callback), with no
--    booking and not yet called back, gets ONE WhatsApp alert to the team's alert numbers (desk_settings.alert_phones)
--    with the caller and Sofía's note, once the call is over (or 20 min after it started, if its end never arrived).
--    Only calls of the last few hours, so older requests don't all alert at once.
--  * Same outbox path as the other staff alerts (notify.staff.alert, dedupe per call). Additive only.
create or replace function app.queue_callback_alerts(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int := 0; r record;
begin
  for r in
    select c.id, c.operator_id, c.caller_name, c.phone_e164, c.channel, c.bot_note, c.started_at, o.timezone
      from public.wa_calls c join public.operators o on o.id = c.operator_id
     where c.wants_callback and c.callback_done_at is null and c.booking_id is null
       and ((c.ended_at is not null and c.ended_at between p_now - interval '3 hours' and p_now)
            or (c.ended_at is null and c.started_at between p_now - interval '3 hours' and p_now - interval '20 minutes'))
  loop
    n := n + app.staff_alert(r.operator_id, 'callback:' || r.id,
      '📞 Pedido para devolver (llamada con Sofía ' || to_char(r.started_at at time zone r.timezone, 'DD/MM HH24:MI') || '): '
      || coalesce(nullif(r.caller_name, ''), 'sin nombre') || ' ' || coalesce(r.phone_e164, '')
      || case when r.channel = 'web' then ' (llamada web: número sin verificar)' else '' end
      || coalesce(E'\n' || nullif(trim(r.bot_note), ''), '')
      || E'\nRespondele desde la Central (Llamadas o WhatsApp).');
  end loop;
  if n > 0 then perform app.kick_whatsapp_outbox(); end if;
  return n;
end $$;
revoke all on function app.queue_callback_alerts(timestamptz) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('soytutaxi-callback-alerts', '* * * * *', 'select app.queue_callback_alerts()');
  end if;
end $$;
