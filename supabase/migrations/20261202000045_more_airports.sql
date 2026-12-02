-- More airports (2 Dec): every airport is configured here, not in code.
--  * airports gets its settings: the city it serves, a short name for WhatsApp buttons, the words passengers use
--    for it (aliases), how long after landing the driver meets them (arrival_buffer_minutes, used when the policy
--    has no value for that IATA), how long before a departing flight we pick up (departure_lead_minutes), whether
--    its flights are mostly international (check-in time), and the order it is offered in.
--  * zones gets the city it is in: an airport only offers and prices the zones of its own city.
--  * app.ensure_regional_airports(operator) adds Bariloche (BRC), Mendoza (MDZ) and Córdoba (COR) with SAMPLE
--    zones and DEMO prices (is_demo). Idempotent. Real prices and zones replace these before going live.
-- To add another airport: insert an airports row with these columns, its zones (city = the airport's city) and
-- fare_rules per zone, vehicle and direction — see docs/AIRPORTS.md.

alter table public.airports
  add column if not exists city                    text not null default 'Buenos Aires',
  add column if not exists short_name              text check (short_name is null or char_length(short_name) between 2 and 20),
  add column if not exists aliases                 text[] not null default '{}',
  add column if not exists arrival_buffer_minutes  int check (arrival_buffer_minutes is null or arrival_buffer_minutes between 0 and 240),
  add column if not exists departure_lead_minutes  int check (departure_lead_minutes is null or departure_lead_minutes between 30 and 360),
  add column if not exists mostly_international    boolean not null default false,
  add column if not exists sort_order              int not null default 100;

alter table public.zones
  add column if not exists city text not null default 'Buenos Aires';

-- The two Buenos Aires airports keep exactly what the code assumed until now.
update public.airports set short_name = 'Ezeiza (EZE)', aliases = array['eze', 'ezeiza', 'ministro pistarini'],
       departure_lead_minutes = 180, mostly_international = true, sort_order = 10
 where iata = 'EZE' and short_name is null;
update public.airports set short_name = 'Aeroparque (AEP)', aliases = array['aep', 'aeroparque', 'jorge newbery'],
       departure_lead_minutes = 120, mostly_international = false, sort_order = 20
 where iata = 'AEP' and short_name is null;
update public.airports set sort_order = 900 where iata = 'CIU';

create or replace function app.ensure_regional_airports(p_operator uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a record; z record; v record; v_airport uuid; v_zone uuid;
begin
  for a in select * from (values
      ('BRC', 'Aeropuerto Internacional Teniente Luis Candelaria', 'Bariloche', 'Bariloche (BRC)', -41.1512, -71.1578, 30, 120, 30,
       array['brc', 'bariloche', 'san carlos de bariloche', 'teniente candelaria', 'luis candelaria']),
      ('MDZ', 'Aeropuerto Internacional El Plumerillo', 'Mendoza', 'Mendoza (MDZ)', -32.8317, -68.7929, 30, 120, 40,
       array['mdz', 'el plumerillo', 'plumerillo', 'aeropuerto de mendoza', 'aeropuerto mendoza', 'mendoza airport', 'francisco gabrielli']),
      ('COR', 'Aeropuerto Internacional Ingeniero Ambrosio Taravella', 'Córdoba', 'Córdoba (COR)', -31.3236, -64.2080, 30, 120, 50,
       array['aeropuerto de cordoba', 'aeropuerto cordoba', 'cordoba airport', 'pajas blancas', 'taravella', 'ambrosio taravella'])
    ) as x(iata, name, city, short_name, lat, lng, buffer, lead, sort, aliases) loop
    insert into public.airports (operator_id, iata, name, meeting_point_es, meeting_point_en, lat, lng, active, city, short_name,
                                 aliases, arrival_buffer_minutes, departure_lead_minutes, mostly_international, sort_order)
    values (p_operator, a.iata, a.name, 'Hall de arribos, en la salida, con un cartel con tu nombre.',
            'Arrivals hall, at the exit, holding a sign with your name.', a.lat, a.lng, true, a.city, a.short_name,
            a.aliases, a.buffer, a.lead, false, a.sort)
    on conflict (operator_id, iata) do nothing;
  end loop;

  -- Sample zones (rough rectangles, [[[lng,lat],…]]) and demo prices in USD per vehicle: sedan, minivan, TaxiBus.
  for z in select * from (values
      ('BRC', 'bariloche_centro',   'Bariloche Centro',           -71.330, -41.145, -71.280, -41.125, 2500, 3800,  9000, 25),
      ('BRC', 'bariloche_bustillo', 'Av. Bustillo (km 1 a 8)',    -71.400, -41.140, -71.330, -41.090, 3200, 4600, 10000, 35),
      ('BRC', 'cerro_catedral',     'Cerro Catedral',             -71.470, -41.190, -71.410, -41.150, 4000, 5500, 12000, 40),
      ('MDZ', 'mendoza_centro',     'Mendoza Centro',             -68.860, -32.900, -68.820, -32.870, 2000, 3000,  8000, 20),
      ('MDZ', 'godoy_cruz',         'Godoy Cruz',                 -68.870, -32.940, -68.820, -32.900, 2400, 3400,  8500, 25),
      ('MDZ', 'chacras_de_coria',   'Chacras de Coria / Luján',   -68.910, -33.010, -68.850, -32.960, 3200, 4500, 10000, 35),
      ('COR', 'cordoba_centro',     'Córdoba Centro / Nueva Córdoba', -64.200, -31.430, -64.170, -31.400, 2200, 3200, 8500, 30),
      ('COR', 'cerro_de_las_rosas', 'Cerro de las Rosas / Urca',  -64.250, -31.390, -64.200, -31.360, 1800, 2800,  8000, 20),
      ('COR', 'villa_carlos_paz',   'Villa Carlos Paz',           -64.520, -31.440, -64.470, -31.400, 5500, 7500, 15000, 50)
    ) as x(iata, code, name, w, s, e, n, sedan, minivan, taxibus, minutes) loop
    select id into v_airport from public.airports where operator_id = p_operator and iata = z.iata;
    insert into public.zones (operator_id, code, name, polygon, city)
    values (p_operator, z.code, z.name,
            jsonb_build_array(jsonb_build_array(jsonb_build_array(z.w, z.s), jsonb_build_array(z.e, z.s),
              jsonb_build_array(z.e, z.n), jsonb_build_array(z.w, z.n), jsonb_build_array(z.w, z.s))),
            (select city from public.airports where id = v_airport))
    on conflict (operator_id, code) do nothing;
    select id into v_zone from public.zones where operator_id = p_operator and code = z.code;
    for v in select * from (values ('sedan_premium', z.sedan), ('minivan', z.minivan), ('taxibus', z.taxibus)) as y(code, amount)
              where exists (select 1 from public.vehicle_classes c where c.operator_id = p_operator and c.code = y.code) loop
      insert into public.fare_rules (operator_id, direction, airport_id, zone_id, vehicle_class, rank, amount_minor, taxes_minor,
                                     currency, est_duration_min, effective, is_demo)
      select p_operator, d.dir::public.journey_direction, v_airport, v_zone, v.code, 100, v.amount, 0, 'USD', z.minutes,
             daterange('2026-01-01', null, '[)'), true
        from (values ('from_airport'), ('to_airport')) as d(dir)
       where not exists (select 1 from public.fare_rules f where f.operator_id = p_operator and f.airport_id = v_airport
                           and f.zone_id = v_zone and f.vehicle_class = v.code and f.direction = d.dir::public.journey_direction and f.active);
    end loop;
  end loop;
end $$;
revoke all on function app.ensure_regional_airports(uuid) from public;

select app.ensure_regional_airports(id) from public.operators;
