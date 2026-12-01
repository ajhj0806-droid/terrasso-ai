-- Pedido do Airton (01/12/2026). Pode ser rodado mais de uma vez.
-- 1) Profissional: especialidades (mesmas opções das categorias de serviço) e quantos atendimentos faz ao mesmo tempo.
-- 2) Agenda: o mesmo profissional pode atender clientes diferentes em horários sobrepostos, até o limite dele.
--    A mesma cliente não pode ter dois horários sobrepostos com o mesmo profissional.
-- 3) PACOTE e CRÉDITO no agendamento: ao agendar, o sistema RESERVA 1 sessão do pacote (ou o valor do serviço no
--    crédito). O saldo disponível cai na hora. A baixa definitiva acontece quando o serviço entra na comanda.
--    Cancelado ou Faltou: a reserva volta para o saldo sozinha.
-- 4) Crédito antecipado ganha validade (expires_at). Crédito vencido sai do saldo com um movimento "Vencido".
-- 5) cancel_client_day: cancela a comanda e todos os agendamentos da cliente no dia.

-- ---------- 1) Profissional ----------
alter table public.professionals add column if not exists specialties text[] not null default '{}';
alter table public.professionals add column if not exists max_simultaneous smallint not null default 2;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'professionals_max_simultaneous_ck') then
    alter table public.professionals add constraint professionals_max_simultaneous_ck check (max_simultaneous between 1 and 10);
  end if;
end $$;
-- especialidade inicial = categorias dos serviços que o profissional já faz
update public.professionals p set specialties = coalesce((
  select array_agg(distinct s.category order by s.category)
    from public.professional_services x join public.services s on s.id = x.service_id
   where x.professional_id = p.id and s.category is not null and trim(s.category) <> ''), '{}')
 where p.specialties = '{}';

-- ---------- 2) Atendimentos ao mesmo tempo ----------
alter table public.appointments drop constraint if exists appointments_no_overlap;
create index if not exists appointments_prof_period on public.appointments using gist (professional_id, period);

create or replace function private.appointments_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_max integer; v_n integer;
begin
  if new.status in ('cancelled', 'no_show') then return new; end if;
  if tg_op = 'UPDATE' and old.status not in ('cancelled', 'no_show') and new.period = old.period
     and new.professional_id = old.professional_id and new.client_id = old.client_id then return new; end if;
  perform pg_advisory_xact_lock(hashtext('ag' || new.professional_id::text));
  if exists (select 1 from public.appointments a
              where a.professional_id = new.professional_id and a.client_id = new.client_id and a.id <> new.id
                and a.status not in ('cancelled', 'no_show') and a.period && new.period) then
    raise exception using errcode = '23P01', message = 'A cliente já tem horário com este profissional nesse período.';
  end if;
  select coalesce(max_simultaneous, 1) into v_max from public.professionals where id = new.professional_id;
  -- maior número de atendimentos do profissional ao mesmo tempo dentro do novo horário
  select coalesce(max((select count(*) from public.appointments b
                        where b.professional_id = new.professional_id and b.id <> new.id
                          and b.status not in ('cancelled', 'no_show') and b.period @> t.p)), 0) into v_n
    from (select lower(new.period) as p
          union
          select lower(a.period) from public.appointments a
           where a.professional_id = new.professional_id and a.id <> new.id and a.status not in ('cancelled', 'no_show')
             and a.period && new.period and lower(a.period) > lower(new.period)) t;
  if v_n >= v_max then
    raise exception using errcode = '23P01',
      message = format('O profissional já tem %s atendimento(s) nesse horário (limite: %s ao mesmo tempo).', v_n, v_max);
  end if;
  return new;
end $$;
drop trigger if exists appointments_capacity on public.appointments;
create trigger appointments_capacity before insert or update of period, professional_id, client_id, status
  on public.appointments for each row execute function private.appointments_capacity();

-- Profissional da vez num horário: aceita quem ainda tem vaga (abaixo do limite); quem está livre vem primeiro.
create or replace function public.take_turn_slot(p_tenant uuid, p_service uuid, p_ini timestamptz, p_fim timestamptz) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_tz text; v_li timestamp; v_lf timestamp; v_prof uuid;
begin
  if not private.is_desk(p_tenant) then raise exception 'Sem permissão.'; end if;
  select timezone into v_tz from public.tenants where id = p_tenant;
  v_li := p_ini at time zone coalesce(v_tz, 'America/Sao_Paulo');
  v_lf := p_fim at time zone coalesce(v_tz, 'America/Sao_Paulo');
  perform pg_advisory_xact_lock(hashtext('vez' || p_tenant::text));
  select p.id into v_prof
    from public.professionals p
   where p.tenant_id = p_tenant and p.active and p.in_turn_queue
     and (not exists (select 1 from public.professional_services x where x.service_id = p_service)
          or exists (select 1 from public.professional_services x where x.service_id = p_service and x.professional_id = p.id))
     and exists (select 1 from public.work_schedules w where w.professional_id = p.id
                  and w.weekday = extract(dow from v_li) and v_li::time >= w.start_time and v_lf::time <= w.end_time
                  and (w.valid_from is null or w.valid_from <= v_li::date)
                  and (w.valid_until is null or w.valid_until >= v_li::date))
     and (select count(*) from public.appointments a where a.professional_id = p.id
           and a.status not in ('cancelled', 'no_show') and a.period && tstzrange(p_ini, p_fim)) < coalesce(p.max_simultaneous, 1)
     and not exists (select 1 from public.blocks b where b.professional_id = p.id and b.period && tstzrange(p_ini, p_fim))
   order by (select count(*) from public.appointments a where a.professional_id = p.id
              and a.status not in ('cancelled', 'no_show') and a.period && tstzrange(p_ini, p_fim)) asc,
            p.last_turn_at asc nulls first, p.name
   limit 1;
  if v_prof is not null then update public.professionals set last_turn_at = now() where id = v_prof; end if;
  return v_prof;
end $$;
revoke execute on function public.take_turn_slot(uuid, uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.take_turn_slot(uuid, uuid, timestamptz, timestamptz) to authenticated;

-- ---------- 4) Crédito com validade ----------
alter table public.client_credits add column if not exists expires_at timestamptz;
alter table public.client_credits drop constraint if exists client_credits_kind_check;
alter table public.client_credits add constraint client_credits_kind_check check (kind in ('deposit', 'use', 'refund', 'adjust', 'expire'));

-- Tira do saldo o que venceu. Os usos consomem primeiro o crédito que vence antes. Devolve quanto venceu agora.
create or replace function private.expire_client_credits(p_client uuid) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_out bigint; d record; v_left bigint; v_tot bigint := 0; v_tz text;
begin
  select coalesce(-sum(amount_cents), 0) into v_out from public.client_credits where client_id = p_client and amount_cents < 0;
  for d in select c.id, c.tenant_id, c.amount_cents, c.expires_at from public.client_credits c
            where c.client_id = p_client and c.amount_cents > 0
            order by coalesce(c.expires_at, 'infinity'::timestamptz), c.created_at loop
    v_left := greatest(d.amount_cents - v_out, 0);
    v_out := greatest(v_out - d.amount_cents, 0);
    if v_left > 0 and d.expires_at is not null and d.expires_at <= now() then
      select timezone into v_tz from public.tenants where id = d.tenant_id;
      insert into public.client_credits (tenant_id, client_id, amount_cents, kind, notes)
        values (d.tenant_id, p_client, -v_left, 'expire',
                'Crédito vencido em ' || to_char((d.expires_at - interval '1 second') at time zone coalesce(v_tz, 'America/Sao_Paulo'), 'DD/MM/YYYY'));
      v_tot := v_tot + v_left;
    end if;
  end loop;
  return v_tot;
end $$;

-- Rodada pelo servidor a cada 30 min (só service_role)
create or replace function public.expire_credits_all() returns integer
language plpgsql security definer set search_path = '' as $$
declare r record; n integer := 0;
begin
  for r in select distinct client_id from public.client_credits where kind = 'deposit' and expires_at is not null and expires_at <= now() loop
    perform pg_advisory_xact_lock(hashtext(r.client_id::text));
    if private.expire_client_credits(r.client_id) > 0 then n := n + 1; end if;
  end loop;
  return n;
end $$;
revoke execute on function public.expire_credits_all() from public, anon, authenticated;

-- Receber crédito: agora com validade (p_valid_until = último dia em que vale; null = sem validade)
drop function if exists public.receive_credit(uuid, integer, public.payment_method, smallint, text);
drop function if exists public.receive_credit(uuid, integer, public.payment_method, smallint, text, date);
create function public.receive_credit(p_client uuid, p_amount integer, p_method public.payment_method,
                                      p_installments smallint default 1, p_notes text default null, p_valid_until date default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tenant uuid; v_tz text; v_comanda uuid; v_pay uuid;
begin
  select c.tenant_id, t.timezone into v_tenant, v_tz from public.clients c join public.tenants t on t.id = c.tenant_id where c.id = p_client;
  if v_tenant is null or not private.is_desk(v_tenant) then raise exception 'Sem permissão.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Informe o valor.'; end if;
  if p_method::text in ('prepaid', 'package') then raise exception 'Escolha como a cliente pagou.'; end if;
  insert into public.comandas (tenant_id, client_id, status, opened_by, closed_at, closed_by)
    values (v_tenant, p_client, 'closed', auth.uid(), now(), auth.uid()) returning id into v_comanda;
  insert into public.comanda_items (tenant_id, comanda_id, description, quantity, unit_price_cents)
    values (v_tenant, v_comanda, 'Crédito antecipado', 1, p_amount);
  insert into public.payments (tenant_id, comanda_id, method, amount_cents, installments, received_by)
    values (v_tenant, v_comanda, p_method, p_amount, coalesce(p_installments, 1), auth.uid()) returning id into v_pay;
  insert into public.client_credits (tenant_id, client_id, amount_cents, kind, comanda_id, notes, created_by, expires_at)
    values (v_tenant, p_client, p_amount, 'deposit', v_comanda, p_notes, auth.uid(),
            case when p_valid_until is null then null else (p_valid_until + 1)::timestamp at time zone coalesce(v_tz, 'America/Sao_Paulo') end);
  return v_comanda;
end $$;
revoke execute on function public.receive_credit(uuid, integer, public.payment_method, smallint, text, date) from public, anon;
grant execute on function public.receive_credit(uuid, integer, public.payment_method, smallint, text, date) to authenticated;

-- ---------- 3) Reserva de pacote e crédito no agendamento ----------
alter table public.appointments add column if not exists client_package_item_id uuid references public.client_package_items(id) on delete set null;
alter table public.appointments add column if not exists credit_cents integer not null default 0;
alter table public.appointments add column if not exists use_balance boolean not null default true;

-- Sessões de um item de pacote reservadas por agendamentos que ainda não entraram na comanda
create or replace function private.pkg_reserved(p_item uuid, p_except uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.appointments a
   where a.client_package_item_id = p_item and a.id is distinct from p_except
     and a.status not in ('cancelled', 'no_show')
     and not exists (select 1 from public.comanda_items i join public.comandas k on k.id = i.comanda_id
                      where i.appointment_id = a.id and i.client_package_item_id is not null and k.status <> 'cancelled');
$$;
-- Crédito reservado por agendamentos da cliente que ainda não foram pagos com o saldo na comanda
create or replace function private.credit_reserved(p_client uuid, p_except uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(a.credit_cents), 0)::bigint from public.appointments a
   where a.client_id = p_client and a.id is distinct from p_except and a.credit_cents > 0
     and a.status not in ('cancelled', 'no_show')
     and not exists (select 1 from public.payments g join public.comanda_items i on i.id = g.comanda_item_id
                      join public.comandas k on k.id = i.comanda_id
                      where i.appointment_id = a.id and g.method::text = 'prepaid' and k.status <> 'cancelled');
$$;

create or replace function private.appointments_reserve() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_item uuid; v_ok boolean; v_saldo bigint; v_net integer;
begin
  -- cancelado, faltou ou "não usar saldo": a reserva volta para o saldo
  if new.status in ('cancelled', 'no_show') or not new.use_balance then
    new.client_package_item_id := null; new.credit_cents := 0; return new;
  end if;
  -- já entrou na comanda: a baixa já aconteceu lá, não mexe
  if tg_op = 'UPDATE' and exists (select 1 from public.comanda_items i join public.comandas k on k.id = i.comanda_id
                                   where i.appointment_id = new.id and k.status <> 'cancelled') then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext(new.client_id::text));

  -- PACOTE: mantém a reserva se continua valendo; senão procura o pacote que vence primeiro com saldo
  v_item := new.client_package_item_id; v_ok := false;
  if v_item is not null then
    select true into v_ok from public.client_package_items i join public.client_packages p on p.id = i.client_package_id
     where i.id = v_item and i.service_id = new.service_id and p.client_id = new.client_id and p.status = 'active'
       and p.expires_at > lower(new.period)
       and i.quantity_total - i.quantity_used - private.pkg_reserved(i.id, new.id) > 0;
  end if;
  if not coalesce(v_ok, false) then
    select i.id into v_item from public.client_package_items i join public.client_packages p on p.id = i.client_package_id
     where p.client_id = new.client_id and p.status = 'active' and p.expires_at > lower(new.period) and i.service_id = new.service_id
       and i.quantity_total - i.quantity_used - private.pkg_reserved(i.id, new.id) > 0
     order by p.expires_at, p.bought_at limit 1;
  end if;
  new.client_package_item_id := v_item;
  if v_item is not null then new.credit_cents := 0; return new; end if;

  -- CRÉDITO: reserva o valor do serviço (ou o que houver de saldo)
  perform private.expire_client_credits(new.client_id);
  select coalesce(sum(amount_cents), 0) into v_saldo from public.client_credits where client_id = new.client_id;
  v_saldo := v_saldo - private.credit_reserved(new.client_id, new.id);
  v_net := greatest(new.price_cents - coalesce(new.discount_cents, 0), 0);
  new.credit_cents := greatest(least(v_net::bigint, v_saldo), 0)::integer;
  return new;
end $$;
drop trigger if exists appointments_reserve on public.appointments;
create trigger appointments_reserve before insert or update of status, service_id, client_id, period, price_cents, discount_cents, use_balance
  on public.appointments for each row execute function private.appointments_reserve();

-- Comanda: usar sessão de pacote respeita as sessões reservadas por OUTROS agendamentos
create or replace function private.comanda_items_package() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_ok boolean;
begin
  if tg_op in ('UPDATE', 'DELETE') and old.client_package_item_id is not null then
    update public.client_package_items set quantity_used = greatest(quantity_used - old.quantity::integer, 0)
     where id = old.client_package_item_id;
  end if;
  if tg_op = 'DELETE' and old.sold_package_id is not null then
    if exists (select 1 from public.client_package_items where client_package_id = old.sold_package_id and quantity_used > 0) then
      raise exception 'Este pacote já tem sessões usadas e não pode ser desfeito.';
    end if;
    update public.client_packages set status = 'cancelled' where id = old.sold_package_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.client_package_item_id is not null then
    select true into v_ok
      from public.client_package_items i
      join public.client_packages p on p.id = i.client_package_id
      join public.comandas c on c.id = new.comanda_id
     where i.id = new.client_package_item_id and p.status = 'active' and p.expires_at > now()
       and p.client_id = c.client_id
       and i.quantity_used + new.quantity::integer + private.pkg_reserved(i.id, new.appointment_id) <= i.quantity_total
       for update of i;
    if v_ok is null then raise exception 'Pacote vencido, de outra cliente ou sem saldo para este serviço (sessões reservadas na agenda contam).'; end if;
    update public.client_package_items set quantity_used = quantity_used + new.quantity::integer
     where id = new.client_package_item_id;
  end if;
  return coalesce(new, old);
end $$;

-- Para o painel: reservas pendentes por item de pacote e por cliente
create or replace view public.package_item_reservations with (security_invoker = true) as
  select a.tenant_id, a.client_package_item_id, count(*)::integer as reserved
    from public.appointments a
   where a.client_package_item_id is not null and a.status not in ('cancelled', 'no_show')
     and not exists (select 1 from public.comanda_items i join public.comandas k on k.id = i.comanda_id
                      where i.appointment_id = a.id and i.client_package_item_id is not null and k.status <> 'cancelled')
   group by a.tenant_id, a.client_package_item_id;
create or replace view public.client_credit_reservations with (security_invoker = true) as
  select a.tenant_id, a.client_id, sum(a.credit_cents)::bigint as reserved_cents
    from public.appointments a
   where a.credit_cents > 0 and a.status not in ('cancelled', 'no_show')
     and not exists (select 1 from public.payments g join public.comanda_items i on i.id = g.comanda_item_id
                      join public.comandas k on k.id = i.comanda_id
                      where i.appointment_id = a.id and g.method::text = 'prepaid' and k.status <> 'cancelled')
   group by a.tenant_id, a.client_id;
grant select on public.package_item_reservations, public.client_credit_reservations to authenticated;
revoke all on public.package_item_reservations, public.client_credit_reservations from anon;

-- Reserva para os agendamentos futuros que já existem (dispara o gatilho acima)
update public.appointments set use_balance = use_balance
 where status not in ('cancelled', 'no_show', 'done') and lower(period) >= now() - interval '12 hours';

-- ---------- 5) Cancelar o dia da cliente ----------
create or replace function public.cancel_client_day(p_client uuid, p_day date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_tenant uuid; v_tz text; v_d0 timestamptz; v_d1 timestamptz; v_cmds uuid[]; v_pago bigint; v_num integer;
        v_nag integer; v_nome text;
begin
  select c.tenant_id, t.timezone into v_tenant, v_tz from public.clients c join public.tenants t on t.id = c.tenant_id where c.id = p_client;
  if v_tenant is null or not private.is_desk(v_tenant) then raise exception 'Sem permissão.'; end if;
  v_d0 := p_day::timestamp at time zone coalesce(v_tz, 'America/Sao_Paulo');
  v_d1 := (p_day + 1)::timestamp at time zone coalesce(v_tz, 'America/Sao_Paulo');
  perform pg_advisory_xact_lock(hashtext(p_client::text));

  -- comanda fechada com serviço deste dia: precisa reabrir antes (tem dinheiro e estoque envolvidos)
  select k.number into v_num from public.comandas k
   where k.client_id = p_client and k.status = 'closed'
     and exists (select 1 from public.comanda_items i join public.appointments a on a.id = i.appointment_id
                  where i.comanda_id = k.id and a.period && tstzrange(v_d0, v_d1) and lower(a.period) >= v_d0)
   limit 1;
  if found then raise exception 'A comanda nº % deste dia já foi fechada. Reabra a comanda antes de cancelar o dia.', coalesce(v_num::text, '(sem número)'); end if;

  -- comandas abertas da cliente neste dia (abertas no dia ou com serviço do dia)
  select coalesce(array_agg(k.id), '{}') into v_cmds from public.comandas k
   where k.client_id = p_client and k.status = 'open'
     and ((k.opened_at >= v_d0 and k.opened_at < v_d1)
          or exists (select 1 from public.comanda_items i join public.appointments a on a.id = i.appointment_id
                      where i.comanda_id = k.id and lower(a.period) >= v_d0 and lower(a.period) < v_d1));

  select coalesce(sum(g.amount_cents), 0) into v_pago from public.payments g where g.comanda_id = any(v_cmds) and g.comanda_item_id is null;
  if v_pago > 0 then
    raise exception 'A comanda tem R$ % em pagamentos. Remova os pagamentos (ou devolva o valor) antes de cancelar o dia.', to_char(v_pago / 100.0, 'FM999G990D00');
  end if;

  -- devolve crédito antecipado usado pelos agendamentos, sessões de pacote e desfaz pacote vendido; solta os agendamentos
  delete from public.payments where comanda_id = any(v_cmds) and comanda_item_id is not null and method::text = 'prepaid';
  delete from public.comanda_items where comanda_id = any(v_cmds) and (client_package_item_id is not null or sold_package_id is not null);
  update public.comanda_items set appointment_id = null where comanda_id = any(v_cmds) and appointment_id is not null;
  select full_name into v_nome from public.staff_members where user_id = auth.uid() and tenant_id = v_tenant limit 1;
  update public.comandas set status = 'cancelled', closed_at = now(), closed_by = auth.uid(),
         notes = concat_ws(E'\n', nullif(notes, ''), 'Cancelada junto com o dia da cliente em '
           || to_char(now() at time zone coalesce(v_tz, 'America/Sao_Paulo'), 'DD/MM/YYYY HH24:MI') || ' por ' || coalesce(v_nome, 'usuário') || '.')
   where id = any(v_cmds);

  -- todos os agendamentos do dia (o gatilho devolve pacote e crédito reservados)
  update public.appointments set status = 'cancelled', updated_at = now()
   where client_id = p_client and lower(period) >= v_d0 and lower(period) < v_d1 and status not in ('cancelled', 'no_show');
  get diagnostics v_nag = row_count;
  return jsonb_build_object('agendamentos', v_nag, 'comandas', coalesce(array_length(v_cmds, 1), 0));
end $$;
revoke execute on function public.cancel_client_day(uuid, date) from public, anon;
grant execute on function public.cancel_client_day(uuid, date) to authenticated;
