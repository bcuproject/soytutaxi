-- Call review (2 Dec): when the on-call WhatsApp answered a transfer, the call log never showed it was taken
-- (transfer_taken_at stayed empty: only the Central's "Atender" button set it). The voice server now reports the
-- moment a person's voice is heard on the transfer leg. Idempotent: the first answer wins, a later Central claim
-- keeps its own time.
create or replace function public.wa_call_transfer_answered(p_call_id text, p_by text default null) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.wa_calls
     set transfer_taken_at = now(),
         bot_note = case when coalesce(p_by, '') like 'desk-wa-%'
                         then left(concat_ws(' · ', bot_note, 'Transferencia atendida en el WhatsApp de guardia'), 1000)
                         else bot_note end
   where provider_call_id = p_call_id and transfer_requested_at is not null and transfer_taken_at is null;
$$;
revoke all on function public.wa_call_transfer_answered(text, text) from public, anon, authenticated;
grant execute on function public.wa_call_transfer_answered(text, text) to service_role;
