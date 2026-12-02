-- Arrivals without a flight number (2 Dec, from the team: "if the passenger doesn't know his flight number, the system
-- moves forward"). Until now WhatsApp asked twice and handed over to a person, and Sofía only left a note.
--  * create_booking_from_quote: an airport pickup without a flight is booked with flight_exception_reason
--    'flight_pending' (no staff needed): pickup = the landing time the passenger gave + the airport's usual wait. A
--    written reason (charter…) is still a staff exception. The passenger can send the number later (WhatsApp "Vuelo").
--  * airport_pickup_needs_flight: 'flight_pending' needs no staff member (flight_exception_by stays null).
alter table public.bookings drop constraint if exists airport_pickup_needs_flight;
alter table public.bookings add constraint airport_pickup_needs_flight check (
  direction <> 'from_airport'
  or (flight_designator is not null and flight_local_arrival_date is not null)
  or (flight_exception_reason is not null and (flight_exception_by is not null or flight_exception_reason = 'flight_pending'))
) not valid;
alter table public.bookings validate constraint airport_pickup_needs_flight;

create or replace function public.create_booking_from_quote(
  p_operator_id        uuid,
  p_quote_id           uuid,
  p_session_hash       text,
  p_idempotency_key    text,
  p_request_hash       text,
  p_contact            jsonb,       -- {name, phone, email, locale}
  p_payment_mode       public.payment_mode,
  p_notes              text,
  p_status_token_hash  text,
  p_actor_id           uuid default null,
  p_flight_exception_reason text default null,
  p_request_id         text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  q            public.quotes%rowtype;
  pol          public.policies%rowtype;
  existing     public.bookings%rowtype;
  v_passenger  uuid;
  v_booking    uuid;
  v_reference  text;
  v_locale     text;
  v_journey    jsonb;
  v_lead       int;
  v_attempt    int := 0;
  v_is_staff   boolean := false;
  v_flight_reason text;
begin
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then
    perform app.fail('idempotency_key_required', 400);
  end if;

  -- Lock the quote first so concurrent requests for it serialize here.
  select * into q from public.quotes
   where id = p_quote_id and operator_id = p_operator_id
   for update;

  -- Idempotent replay check happens *after* the lock, so a racing duplicate sees the winner's row.
  select * into existing from public.bookings
   where operator_id = p_operator_id and idempotency_key = p_idempotency_key;
  if found then
    if existing.request_hash <> p_request_hash then
      perform app.fail('idempotency_conflict', 409, 'This idempotency key was used with a different request.');
    end if;
    return jsonb_build_object('booking_id', existing.id, 'reference', existing.reference,
                              'state', existing.state, 'replay', true);
  end if;

  if q.id is null then
    perform app.fail('quote_not_found', 404);
  end if;
  if q.session_hash <> p_session_hash then
    perform app.fail('quote_not_found', 404);            -- concealed: not this requester's quote
  end if;
  if q.kind <> 'priced' then
    perform app.fail('manual_quote_required', 422, 'This journey needs a manual quote from staff.');
  end if;
  if q.consumed_booking_id is not null then
    perform app.fail('quote_already_used', 409);
  end if;
  if q.expires_at <= now() then
    perform app.fail('quote_expired', 422, 'The quote has expired. Request a new quote.');
  end if;

  select * into pol from public.policies where id = q.policy_id;
  if not (pol.config -> 'allowed_payment_modes') ? p_payment_mode::text then
    perform app.fail('payment_mode_not_allowed', 422);
  end if;

  v_lead := (pol.config ->> 'lead_time_minutes')::int;
  if q.pickup_at < now() + make_interval(mins => v_lead) then
    perform app.fail('pickup_too_soon', 422, 'Pickup is inside the minimum booking lead time.');
  end if;

  if coalesce(nullif(trim(p_contact ->> 'name'), ''), null) is null then
    perform app.fail('contact_name_required', 422);
  end if;
  if nullif(p_contact ->> 'phone', '') is null and nullif(p_contact ->> 'email', '') is null then
    perform app.fail('contact_unreachable', 422, 'A phone number or email is required.');
  end if;

  v_journey := q.journey;

  -- Airport pickups without a flight number (2 Dec): the passenger didn't know it, so the booking goes ahead on the
  -- landing time they gave, marked 'flight_pending' (the number can follow). Any other written reason is a staff
  -- exception (admin/dispatcher only), as before.
  if q.direction = 'from_airport' and (v_journey -> 'flight' ->> 'designator') is null then
    v_flight_reason := coalesce(nullif(trim(p_flight_exception_reason), ''), 'flight_pending');
    if v_flight_reason <> 'flight_pending' then
      select exists (select 1 from public.memberships m
                     where m.operator_id = p_operator_id and m.user_id = p_actor_id and m.active
                       and m.role in ('admin','dispatcher')) into v_is_staff;
      if not v_is_staff then
        perform app.fail('flight_exception_not_permitted', 403);
      end if;
    end if;
  end if;

  v_locale := coalesce(nullif(p_contact ->> 'locale', ''), 'es-AR');
  if v_locale not in ('es-AR', 'en') then v_locale := 'es-AR'; end if;

  insert into public.passengers (operator_id, full_name, phone_e164, email, locale)
  values (p_operator_id, trim(p_contact ->> 'name'), nullif(p_contact ->> 'phone', ''),
          nullif(lower(p_contact ->> 'email'), ''), v_locale)
  returning id into v_passenger;

  loop
    v_attempt := v_attempt + 1;
    v_reference := app.new_reference();
    begin
      insert into public.bookings (
        operator_id, reference, source, quote_id, passenger_id, direction, airport_id, zone_id,
        pickup_place, dropoff_place, passengers, large_bags, carry_on, vehicle_class,
        flight_designator, flight_local_arrival_date, flight_scheduled_arrival_at,
        flight_exception_reason, flight_exception_by,
        agreed_pickup_at, est_duration_min, state, payment_mode, collection_state,
        amount_minor, currency, policy_id, locale, notes,
        status_token_hash, status_token_expires_at, idempotency_key, request_hash, created_by)
      values (
        p_operator_id, v_reference, q.source, q.id, v_passenger, q.direction, q.airport_id, q.zone_id,
        v_journey -> 'pickup', v_journey -> 'dropoff', q.passengers, q.large_bags, q.carry_on, q.vehicle_class,
        v_journey -> 'flight' ->> 'designator',
        (v_journey -> 'flight' ->> 'localArrivalDate')::date,
        (v_journey -> 'flight' ->> 'scheduledArrivalAt')::timestamptz,
        v_flight_reason, case when v_flight_reason is not null and v_flight_reason <> 'flight_pending' then p_actor_id end,
        q.pickup_at, (q.fare ->> 'estDurationMin')::int, 'needs_driver', p_payment_mode,
        case when p_payment_mode = 'prepaid' then 'awaiting_payment' else 'pending_collection' end::public.collection_state,
        q.amount_minor, q.currency, q.policy_id, v_locale, nullif(trim(p_notes), ''),
        p_status_token_hash, q.pickup_at + interval '30 days', p_idempotency_key, p_request_hash, p_actor_id)
      returning id into v_booking;
      exit;
    exception when unique_violation then
      -- Same key raced on a *different* quote: the other request won.
      if sqlerrm like '%idempotency_key%' then
        perform app.fail('idempotency_conflict', 409, 'This idempotency key was used with a different request.');
      end if;
      -- Retry only reference collisions; anything else re-raises.
      if v_attempt >= 5 or sqlerrm not like '%bookings_reference_key%' then
        raise;
      end if;
    end;
  end loop;

  update public.quotes set consumed_booking_id = v_booking, consumed_at = now() where id = q.id;

  insert into public.trip_events (operator_id, booking_id, kind, from_value, to_value, source, actor_id, payload)
  values (p_operator_id, v_booking, 'booking.created', null, 'needs_driver', q.source, p_actor_id,
          jsonb_build_object('quote_id', q.id, 'payment_mode', p_payment_mode, 'policy_version', pol.version));

  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail, request_id)
  values (p_operator_id, p_actor_id, case when p_actor_id is null then 'passenger' else 'user' end,
          'booking.create', 'bookings', v_booking,
          jsonb_build_object('reference', v_reference, 'source', q.source,
                             'flight_exception', v_flight_reason is not null and v_flight_reason <> 'flight_pending',
                             'flight_pending', v_flight_reason = 'flight_pending'),
          p_request_id);

  -- Side effects are queued in the same transaction (transactional outbox).
  insert into public.outbox_jobs (operator_id, kind, dedupe_key, payload) values
    (p_operator_id, 'notify.passenger.booking_received', 'booking:' || v_booking || ':received',
     jsonb_build_object('booking_id', v_booking, 'locale', v_locale)),
    (p_operator_id, 'dispatch.needs_driver', 'booking:' || v_booking || ':needs_driver:v1',
     jsonb_build_object('booking_id', v_booking));

  return jsonb_build_object('booking_id', v_booking, 'reference', v_reference,
                            'state', 'needs_driver', 'replay', false);
end $$;

revoke all on function public.create_booking_from_quote(uuid, uuid, text, text, text, jsonb, public.payment_mode, text, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.create_booking_from_quote(uuid, uuid, text, text, text, jsonb, public.payment_mode, text, text, uuid, text, text) to service_role;
