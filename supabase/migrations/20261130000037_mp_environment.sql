-- SoyTuTaxi · Explicit Mercado Pago environment: "live" (real charges) or "test" (Mercado Pago test credentials and
-- test checkout). Mercado Pago's test access tokens now start with APP_USR- like live ones, so the token prefix can't
-- tell them apart any more. Default: live. The simulated test mode (payments_test_mode) still wins when it's on.

create or replace function public.pay_mp_environment() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case when (select config ->> 'mp_environment' from public.policies
                     where operator_id = (select id from public.operators order by created_at limit 1)
                     order by created_at desc limit 1) = 'test' then 'test' else 'live' end;
$$;
revoke all on function public.pay_mp_environment() from public, anon, authenticated;
grant execute on function public.pay_mp_environment() to service_role;

create or replace function public.payments_test_mode_get() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid := (select id from public.operators order by created_at limit 1);
begin
  perform app.require_role(v_op, array['admin', 'finance', 'dispatcher']::public.member_role[]);
  return jsonb_build_object('testMode', public.pay_test_mode(), 'mpEnvironment', public.pay_mp_environment(),
    'mercadoPagoReady', exists (select 1 from vault.decrypted_secrets d join vault.secrets s on s.id = d.id
                                 where s.name = 'stt.MP_ACCESS_TOKEN' and coalesce(d.decrypted_secret, '') <> ''));
end $$;

create or replace function public.payments_mp_environment_set(p_env text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid := (select id from public.operators order by created_at limit 1); v_actor uuid; v_pol uuid;
begin
  v_actor := app.require_role(v_op, array['admin', 'finance']::public.member_role[]);
  if p_env not in ('live', 'test') then raise exception 'invalid_environment' using errcode = '22023'; end if;
  select id into v_pol from public.policies where operator_id = v_op order by created_at desc limit 1;
  update public.policies set config = config || jsonb_build_object('mp_environment', p_env) where id = v_pol;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail)
  values (v_op, v_actor, 'user', 'payments.mp_environment', 'policies', v_pol, jsonb_build_object('environment', p_env));
  return public.payments_test_mode_get();
end $$;

revoke all on function public.payments_test_mode_get(), public.payments_mp_environment_set(text) from public, anon;
grant execute on function public.payments_test_mode_get(), public.payments_mp_environment_set(text) to authenticated;
