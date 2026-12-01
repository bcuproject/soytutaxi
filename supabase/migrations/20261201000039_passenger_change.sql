-- ===========================================================================
-- Passenger changes a booking by phone (Sofía) or WhatsApp, keeping the same reference.
--
-- The new trip is priced first with the normal quote (same fare engine, same session as the call), then
-- applied here: date/time, address/zone, passengers, bags, flight, vehicle and price all come from that quote.
-- Allowed until a driver is on the way (same rule as cancelling). A driver who had already accepted the old trip
-- is released and the booking goes back to "needs driver", so the new details are offered again.
-- A booking already paid online can't change its price here (refund/top-up is for staff).
-- p_confirm = false: only check and return old vs new, so Sofía can read it back before applying.
-- ===========================================================================
create or replace function public.wa_passenger_change(
  p_operator uuid, p_phone text, p_reference text, p_quote uuid, p_session_hash text, p_confirm boolean, p_via text default 'voice'
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  b public.bookings; q public.quotes; s public.assignments; pol jsonb; v_paid bigint; v_reason text;
  v_via text := case when p_via = 'whatsapp' then 'whatsapp' else 'voice' end; v_prev jsonb; v_out jsonb;
begin
  select bk.* into b from public.bookings bk join public.passengers p on p.id = bk.passenger_id
   where bk.operator_id = p_operator and bk.reference = upper(p_reference) and p.phone_e164 = p_phone
   for update of bk;
  if b.id is null then perform app.fail('booking_not_found', 404); end if;

  select * into s from public.assignments where booking_id = b.id and state <> 'released' order by created_at desc limit 1;
  v_reason := case
    when b.state in ('cancelled', 'closed') then 'already_' || b.state::text
    when b.agreed_pickup_at <= now() then 'trip_started'
    when s.id is not null and s.trip_stage <> 'scheduled' then 'driver_on_the_way'
    else null end;
  if v_reason is not null then perform app.fail(v_reason, 409); end if;

  select * into q from public.quotes where id = p_quote and operator_id = p_operator for update;
  if q.id is null or q.session_hash <> p_session_hash then perform app.fail('quote_not_found', 404); end if;
  if q.kind <> 'priced' then perform app.fail('manual_quote_required', 422); end if;
  if q.consumed_booking_id is not null then perform app.fail('quote_already_used', 409); end if;
  if q.expires_at <= now() then perform app.fail('quote_expired', 422); end if;

  pol := app.policy_for(b);
  if q.pickup_at < now() + make_interval(mins => coalesce((pol ->> 'lead_time_minutes')::int, 0)) then
    perform app.fail('pickup_too_soon', 422);
  end if;
  if q.direction = 'from_airport' and (q.journey -> 'flight' ->> 'designator') is null and b.flight_exception_reason is null then
    perform app.fail('flight_required', 422);
  end if;

  select coalesce(sum(amount_minor), 0) into v_paid from public.payments where booking_id = b.id and is_fare_payment and status = 'approved';
  if v_paid > 0 and q.amount_minor is distinct from b.amount_minor then
    perform app.fail('paid_price_change', 409, 'Paid online: a price change needs staff.');
  end if;

  v_out := jsonb_build_object(
    'reference', b.reference,
    'old', jsonb_build_object('pickupAt', b.agreed_pickup_at, 'amountMinor', b.amount_minor, 'currency', b.currency),
    'new', jsonb_build_object('pickupAt', q.pickup_at, 'amountMinor', q.amount_minor, 'currency', q.currency),
    'driverAssigned', s.id is not null, 'paid', v_paid > 0);
  if not p_confirm then return v_out || jsonb_build_object('allowed', true); end if;

  v_prev := jsonb_build_object('pickupAt', b.agreed_pickup_at, 'pickup', b.pickup_place, 'dropoff', b.dropoff_place,
    'passengers', b.passengers, 'largeBags', b.large_bags, 'carryOn', b.carry_on, 'vehicleClass', b.vehicle_class,
    'flight', b.flight_designator, 'amountMinor', b.amount_minor, 'quoteId', b.quote_id);

  -- The driver accepted the old trip: release them; the booking is offered again with the new details.
  perform app.release_active(b, null, 'passenger_changed');
  update public.booking_offers set status = 'superseded', responded_at = now() where booking_id = b.id and status = 'open';

  update public.bookings set
    quote_id = q.id, direction = q.direction, airport_id = q.airport_id, zone_id = q.zone_id,
    pickup_place = q.journey -> 'pickup', dropoff_place = q.journey -> 'dropoff',
    passengers = q.passengers, large_bags = q.large_bags, carry_on = q.carry_on, vehicle_class = q.vehicle_class,
    flight_designator = q.journey -> 'flight' ->> 'designator',
    flight_local_arrival_date = (q.journey -> 'flight' ->> 'localArrivalDate')::date,
    flight_scheduled_arrival_at = (q.journey -> 'flight' ->> 'scheduledArrivalAt')::timestamptz,
    agreed_pickup_at = q.pickup_at, est_duration_min = (q.fare ->> 'estDurationMin')::int,
    amount_minor = q.amount_minor, currency = q.currency,
    state = case when b.state in ('held', 'confirmed') then 'needs_driver'::public.booking_state else b.state end,
    status_token_expires_at = greatest(b.status_token_expires_at, q.pickup_at + interval '30 days'),
    version = version + 1
   where id = b.id returning * into b;
  update public.quotes set consumed_booking_id = b.id, consumed_at = now() where id = q.id;

  insert into public.trip_events (operator_id, booking_id, kind, from_value, to_value, payload)
  values (b.operator_id, b.id, 'booking.changed', v_prev ->> 'pickupAt', b.agreed_pickup_at::text,
          jsonb_build_object('by', 'passenger', 'via', v_via, 'before', v_prev));
  insert into public.exceptions (operator_id, booking_id, kind, severity, summary)
  values (b.operator_id, b.id, 'passenger_changed', 'info',
          b.reference || ' modificada por el pasajero (' || case when v_via = 'voice' then 'llamada' else 'WhatsApp' end || ')'
          || case when s.id is not null then ': el chofer fue liberado y se vuelve a ofrecer' else '' end);
  insert into public.audit_log (operator_id, actor_kind, action, entity, entity_id, detail)
  values (b.operator_id, 'passenger', 'booking.changed_by_passenger', 'bookings', b.id, v_out || jsonb_build_object('via', v_via, 'before', v_prev));
  return v_out || jsonb_build_object('changed', true, 'bookingId', b.id);
end $$;

revoke all on function public.wa_passenger_change(uuid, text, text, uuid, text, boolean, text) from public, anon, authenticated;
grant execute on function public.wa_passenger_change(uuid, text, text, uuid, text, boolean, text) to service_role;
