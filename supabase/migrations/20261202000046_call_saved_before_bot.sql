-- The voice bot asked for its call before the call was saved (2 Dec 11:41 and 15:18: "call_not_found", so Sofía
-- stopped and the caller heard silence). The call is now saved first (wa_call_bot_started), then handed to LiveKit,
-- like the "Central first, Sofía back-up" path already did. If LiveKit can't take it, the saved call goes back to the
-- Central as a normal ringing call, with the caller's offer so staff can still answer.
create or replace function public.wa_call_bot_fallback(p_call_id text, p_sdp text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.wa_calls
     set status = 'ringing', handled_by = 'desk', bot_room = null, connected_at = null, offer_sdp = p_sdp
   where provider_call_id = p_call_id and handled_by = 'bot' and status = 'active';
  update public.wa_messages set preview = '📞 Llamada de WhatsApp'
   where provider_message_id = 'call:' || p_call_id;
$$;
revoke all on function public.wa_call_bot_fallback(text, text) from public, anon, authenticated;
grant execute on function public.wa_call_bot_fallback(text, text) to service_role;
