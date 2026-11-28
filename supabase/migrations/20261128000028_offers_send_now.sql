-- SoyTuTaxi · WhatsApp offers go out the moment they're made (not at the next minute's outbox pass).
-- pg_net sends after the booking's transaction commits, so the outbox sees the new offers.
create or replace function app.dispatch_now() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if pg_trigger_depth() = 1 and app.instant_dispatch(new) then
    begin
      perform app.escalate_board();
      perform app.kick_whatsapp_outbox();
    exception when others then
      null;   -- the cron passes retry; a booking is never lost because an offer failed
    end;
  end if;
  return null;
end $$;

-- The every-minute escalation pass also sends what it offered straight away.
create or replace function app.escalate_and_send() returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  n := app.escalate_board();
  if n > 0 then perform app.kick_whatsapp_outbox(); end if;
  return n;
end $$;
revoke all on function app.escalate_and_send() from public, anon, authenticated;
