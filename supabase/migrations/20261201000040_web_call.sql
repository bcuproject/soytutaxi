-- Website call button: a visitor talks to Sofía from the browser (LiveKit room, same voice agent as WhatsApp calls).
-- The visitor types their WhatsApp number (for the confirmation); it isn't verified, so a web call can only make
-- new bookings (no reading, changing or cancelling the bookings of that number).

alter table public.wa_calls
  add column if not exists channel text not null default 'whatsapp' check (channel in ('whatsapp', 'web')),
  add column if not exists ip_hash text;
create index if not exists wa_calls_web_ip_idx on public.wa_calls (ip_hash, started_at desc) where channel = 'web';

-- Returns the call id, or null when a limit is hit: 6 web calls an hour per visitor IP, 40 an hour in all.
create or replace function public.wa_web_call_start(p_operator uuid, p_call_id text, p_phone text, p_room text, p_ip_hash text)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare v_wa text := regexp_replace(p_phone, '\D', '', 'g'); v_conv uuid; v_id uuid;
begin
  if v_wa !~ '^[0-9]{10,15}$' then raise exception 'invalid_phone' using errcode = '22023'; end if;
  if p_call_id !~ '^web-[0-9a-f-]{36}$' then raise exception 'invalid_call' using errcode = '22023'; end if;
  if p_ip_hash is not null and (select count(*) from public.wa_calls
       where channel = 'web' and ip_hash = p_ip_hash and started_at > now() - interval '1 hour') >= 6 then
    return null;
  end if;
  if (select count(*) from public.wa_calls
       where operator_id = p_operator and channel = 'web' and started_at > now() - interval '1 hour') >= 40 then
    return null;
  end if;
  -- The number's conversation (for the Central and the confirmation), without opening WhatsApp's 24 h window.
  v_conv := public.wa_open_conversation_for_notify(p_operator, v_wa);
  insert into public.wa_calls (operator_id, conversation_id, provider_call_id, wa_id, phone_e164, status, handled_by,
                               bot_room, connected_at, channel, ip_hash)
  values (p_operator, v_conv, p_call_id, v_wa, '+' || v_wa, 'active', 'bot', p_room, now(), 'web', p_ip_hash)
  returning id into v_id;
  insert into public.wa_messages (operator_id, conversation_id, direction, provider_message_id, kind, preview, status)
  values (p_operator, v_conv, 'in', 'call:' || p_call_id, 'call', '🌐 Llamada desde la web (atiende el bot)', 'received')
  on conflict (provider_message_id) do nothing;
  return v_id;
end $$;

revoke all on function public.wa_web_call_start(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.wa_web_call_start(uuid, text, text, text, text) to service_role;

-- The agent saves the transcript when the call ends: that also closes a web call (no WhatsApp "terminate" event).
create or replace function public.wa_call_transcript(p_call_id text, p_transcript text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.wa_calls
     set transcript = left(nullif(trim(p_transcript), ''), 8000),
         status = case when channel = 'web' and status = 'active' then 'ended' else status end,
         ended_at = case when channel = 'web' then coalesce(ended_at, now()) else ended_at end,
         duration_s = case when channel = 'web' then coalesce(duration_s, extract(epoch from now() - coalesce(connected_at, started_at))::int) else duration_s end
   where provider_call_id = p_call_id and handled_by = 'bot';
$$;
