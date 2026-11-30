-- SoyTuTaxi · Testing switch: let one driver hold jobs at the same time (policy config allow_overlap_testing).
-- Off (default): a driver can't be offered or given two jobs whose times overlap.
-- On: overlap checks are skipped, and assignments made while it's on never block other jobs (overlap_ok).
-- Turning it off again restores the rule for new jobs; jobs taken during testing stay as they are.

create or replace function app.overlap_testing() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select (config ->> 'allow_overlap_testing')::boolean from public.policies
                     where operator_id = (select id from public.operators order by created_at limit 1)
                     order by created_at desc limit 1), false);
$$;

alter table public.assignments add column if not exists overlap_ok boolean not null default false;

create or replace function app.assignment_overlap_flag() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then new.overlap_ok := app.overlap_testing(); end if;
  return new;
end $$;
drop trigger if exists assignment_overlap_flag on public.assignments;
create trigger assignment_overlap_flag before insert on public.assignments for each row execute function app.assignment_overlap_flag();

alter table public.assignments drop constraint if exists assignment_driver_no_overlap;
alter table public.assignments drop constraint if exists assignment_vehicle_no_overlap;
alter table public.assignments add constraint assignment_driver_no_overlap
  exclude using gist (driver_id with =, occupied with &&) where (state <> 'released' and not overlap_ok);
alter table public.assignments add constraint assignment_vehicle_no_overlap
  exclude using gist (vehicle_id with =, occupied with &&) where (state <> 'released' and not overlap_ok);

-- The overlap pre-checks in offers, the driver job board and morning allocation skip while testing.
do $$
declare f record; d text; nd text;
begin
  for f in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'app') and p.prokind = 'f' and pg_get_functiondef(p.oid) like '%occupied &&%'
              and pg_get_functiondef(p.oid) not like '%overlap_testing()%' loop
    d := pg_get_functiondef(f.oid);
    nd := regexp_replace(d, 's\.state <> ''released''(\s+and s\.occupied &&)', 's.state <> ''released'' and not app.overlap_testing()\1', 'g');
    if nd = d then raise exception 'overlap check not found in %', f.oid::regprocedure; end if;
    execute nd;
  end loop;
end $$;
