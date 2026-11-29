-- SoyTuTaxi · Payments test mode as a switch in Despacho → Cobros.
-- On: every online payment uses SoyTuTaxi's test checkout (a dummy payment runs the whole flow: payment →
-- trip confirmed → WhatsApp), even with Mercado Pago keys loaded. Off: real charges through Mercado Pago.

create or replace function public.payments_test_mode_get() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_op uuid := (select id from public.operators order by created_at limit 1);
begin
  perform app.require_role(v_op, array['admin', 'finance', 'dispatcher']::public.member_role[]);
  return jsonb_build_object('testMode', public.pay_test_mode(),
    'mercadoPagoReady', exists (select 1 from vault.decrypted_secrets d join vault.secrets s on s.id = d.id
                                 where s.name = 'stt.MP_ACCESS_TOKEN' and coalesce(d.decrypted_secret, '') <> ''));
end $$;

create or replace function public.payments_test_mode_set(p_on boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_op uuid := (select id from public.operators order by created_at limit 1); v_actor uuid; v_pol uuid;
begin
  v_actor := app.require_role(v_op, array['admin', 'finance']::public.member_role[]);
  select id into v_pol from public.policies where operator_id = v_op order by created_at desc limit 1;
  update public.policies set config = config || jsonb_build_object('payments_test_mode', coalesce(p_on, true)) where id = v_pol;
  insert into public.audit_log (operator_id, actor_id, actor_kind, action, entity, entity_id, detail)
  values (v_op, v_actor, 'user', 'payments.test_mode', 'policies', v_pol, jsonb_build_object('on', coalesce(p_on, true)));
  return public.payments_test_mode_get();
end $$;

revoke all on function public.payments_test_mode_get(), public.payments_test_mode_set(boolean) from public, anon;
grant execute on function public.payments_test_mode_get(), public.payments_test_mode_set(boolean) to authenticated;
