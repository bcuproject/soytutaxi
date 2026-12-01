-- Places learned from completed trips (1 Dec; the idea comes from BlackCabUnite's "auto POI learning").
-- When a driver marks a trip complete, each end the passenger named WITHOUT a house number ("Plaza Serrano",
-- "la plaza de los bares", "Hotel Madero") and that was confirmed on the map is saved with its exact point. The next
-- passenger who types that name gets that point straight away, before Google is asked. Addresses with numbers are
-- not learned (Google places those), nor airports. Staff can add or fix rows by hand (source = 'staff').

create table if not exists public.known_places (
  id          uuid primary key default gen_random_uuid(),
  operator_id uuid references public.operators(id) on delete cascade,
  key         text not null,                 -- app.place_key(what the passenger typed)
  label       text not null,                 -- what the summary shows (Google's address or the chosen place)
  lat         double precision not null,
  lng         double precision not null,
  uses        integer not null default 1,
  source      text not null default 'completed_trip' check (source in ('completed_trip', 'staff')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (operator_id, key)
);
alter table public.known_places enable row level security;   -- read by the Edge Functions (service role) only

-- The same words in any form: lower case, no accents, no leading article, no ", Buenos Aires"-style ending.
create or replace function app.place_key(p_text text) returns text
language sql immutable as $$
  select nullif(trim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    lower(translate(coalesce(p_text, ''), 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunaeiouun')),
    ',\s*(ciudad autonoma de buenos aires|cdad\. autonoma de buenos aires|buenos aires|caba|capital federal|argentina)\y.*$', ''),
    '^\s*(el|la|los|las|al|a la)\s+', ''),
    '[^a-z0-9 ]+', ' ', 'g'),
    '\s+', ' ', 'g')), '')
$$;

-- Learn on "trip complete" (driver app).
create or replace function app.learn_places_from_trip() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare b public.bookings; p jsonb; k text;
begin
  if new.trip_stage <> 'complete' or old.trip_stage = 'complete' then return new; end if;
  begin
    select * into b from public.bookings where id = new.booking_id;
    foreach p in array array[b.pickup_place, b.dropoff_place] loop
      k := app.place_key(p ->> 'originalText');
      if k is null or length(k) < 3 or k ~ '\d' or coalesce(p ->> 'kind', '') = 'airport'
         or nullif(p ->> 'lat', '') is null or nullif(p ->> 'lng', '') is null
         or coalesce((p ->> 'verified')::boolean, false) = false then
        continue;
      end if;
      insert into public.known_places (operator_id, key, label, lat, lng)
      values (b.operator_id, k, coalesce(nullif(p ->> 'label', ''), p ->> 'originalText'), (p ->> 'lat')::float8, (p ->> 'lng')::float8)
      on conflict (operator_id, key) do update
        set uses = known_places.uses + 1, updated_at = now(),
            -- staff rows are never overwritten; learned ones follow the latest completed trip
            label = case when known_places.source = 'staff' then known_places.label else excluded.label end,
            lat   = case when known_places.source = 'staff' then known_places.lat   else excluded.lat end,
            lng   = case when known_places.source = 'staff' then known_places.lng   else excluded.lng end;
    end loop;
  exception when others then
    raise warning 'known_places: % (%)', sqlerrm, new.booking_id;   -- learning never blocks the driver
  end;
  return new;
end $$;

drop trigger if exists learn_places_from_trip on public.assignments;
create trigger learn_places_from_trip after update of trip_stage on public.assignments
  for each row execute function app.learn_places_from_trip();

-- Lookup for the Edge Functions: the place for a typed name, if one was learned (any operator when p_operator is null).
create or replace function public.known_place_find(p_operator uuid, p_text text)
returns table (label text, lat double precision, lng double precision)
language sql stable security definer set search_path = public, pg_temp as $$
  select kp.label, kp.lat, kp.lng from public.known_places kp
   where kp.key = app.place_key(p_text) and app.place_key(p_text) !~ '\d'
     and (p_operator is null or kp.operator_id = p_operator)
   order by (kp.source = 'staff') desc, kp.uses desc limit 1
$$;
revoke all on function public.known_place_find(uuid, text) from public, anon, authenticated;
grant execute on function public.known_place_find(uuid, text) to service_role;
