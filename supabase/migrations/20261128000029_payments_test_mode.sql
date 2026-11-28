-- Mercado Pago test mode: without MP credentials, prepaid trips run the full payment flow against
-- SoyTuTaxi's own test checkout (/pago-prueba). No money moves. A real MP_ACCESS_TOKEN always wins.

-- Is test mode on for the live policy? (payments function, service role only)
create or replace function public.pay_test_mode() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select (config ->> 'payments_test_mode')::boolean from public.policies
                     where operator_id = (select id from public.operators order by created_at limit 1)
                     order by created_at desc limit 1), false);
$$;
revoke all on function public.pay_test_mode() from public, anon, authenticated;
grant execute on function public.pay_test_mode() to service_role;

-- Turn on prepaid payments in test mode on the newest policy.
update public.policies
   set config = config || jsonb_build_object('payments_enabled', true, 'payments_test_mode', true)
 where id = (select id from public.policies
              where operator_id = (select id from public.operators order by created_at limit 1)
              order by created_at desc limit 1);

-- Charge in pesos with a test USD rate, unless a rate was already set in Despacho → Cobros.
insert into public.payment_settings (operator_id, charge_currency, fx_rates)
select id, 'ARS', '{"USD": 1450}'::jsonb from public.operators order by created_at limit 1
on conflict (operator_id) do update
  set fx_rates = case when public.payment_settings.fx_rates ? 'USD' then public.payment_settings.fx_rates
                      else public.payment_settings.fx_rates || '{"USD": 1450}'::jsonb end;
