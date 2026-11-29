-- SoyTuTaxi · Return trips booked together with the outbound trip (web form "Add return trip").
-- They stay two bookings (own driver, reminders, tracking, payment, rating); the return one points at the
-- outbound one, and both get a trip event so Despacho sees the pair.

alter table public.bookings add column if not exists return_of uuid references public.bookings(id);

-- Called by the API right after the return booking is created, with the outbound booking's status token.
create or replace function public.booking_link_return(p_booking uuid, p_outbound_ref text, p_outbound_token_hash text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare r public.bookings; o public.bookings;
begin
  select * into r from public.bookings where id = p_booking and created_at > now() - interval '10 minutes';
  select * into o from public.bookings where reference = upper(p_outbound_ref) and status_token_hash = p_outbound_token_hash;
  if r.id is null or o.id is null or o.id = r.id or o.operator_id <> r.operator_id then return false; end if;
  -- Same passenger: the same person record, or the same phone / e-mail (each booking may store its own record).
  if o.passenger_id <> r.passenger_id and not exists (
       select 1 from public.passengers po, public.passengers pr
        where po.id = o.passenger_id and pr.id = r.passenger_id
          and ((po.phone_e164 is not null and po.phone_e164 = pr.phone_e164) or (po.email is not null and lower(po.email) = lower(pr.email)))) then
    return false;
  end if;
  if r.return_of is not null then return r.return_of = o.id; end if;
  update public.bookings set return_of = o.id where id = r.id;
  insert into public.trip_events (operator_id, booking_id, kind, to_value, payload) values
    (r.operator_id, r.id, 'booking.return_linked', o.reference, jsonb_build_object('role', 'return', 'other', o.reference)),
    (o.operator_id, o.id, 'booking.return_linked', r.reference, jsonb_build_object('role', 'outbound', 'other', r.reference));
  return true;
end $$;
revoke all on function public.booking_link_return(uuid, text, text) from public, anon, authenticated;
grant execute on function public.booking_link_return(uuid, text, text) to service_role;
