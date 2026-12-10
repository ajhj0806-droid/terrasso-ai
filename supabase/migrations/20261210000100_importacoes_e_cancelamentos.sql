-- Importações (produtos, clientes, agendamentos) e motivo de cancelamento/remarcação.
-- Pode rodar mais de uma vez (idempotente).
--
-- 1) Cancelamento e remarcação: quem pediu (cliente, profissional ou salão) e o motivo.
--    A tela grava appointments.change_by / change_reason junto com a mudança; o gatilho registra tudo em
--    appointment_history (também o que a Kiara faz) e limpa os dois campos. O último cancelamento fica em
--    appointments.cancel_by / cancel_reason. Cancelamento pedido pelo profissional ou pelo salão não tira
--    ponto da classificação da cliente.
-- 2) Produtos: custo médio ponderado, linha, código de barras, código interno (código do produto) e local de estoque.
-- 3) Clientes: última visita, valor total gasto e número de visitas do sistema anterior.
-- 4) Agendamentos importados: chave da importação (não duplica ao importar de novo), número e data da comanda
--    no sistema anterior e quem cadastrou. Importação não passa pelo limite de atendimentos ao mesmo tempo.

-- ---------- 1) Cancelamento / remarcação ----------
alter table public.appointments add column if not exists change_by text;
alter table public.appointments add column if not exists change_reason text;
alter table public.appointments add column if not exists cancel_by text;
alter table public.appointments add column if not exists cancel_reason text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'appointments_change_by_ck') then
    alter table public.appointments add constraint appointments_change_by_ck check (change_by is null or change_by in ('cliente', 'profissional', 'salao'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'appointments_cancel_by_ck') then
    alter table public.appointments add constraint appointments_cancel_by_ck check (cancel_by is null or cancel_by in ('cliente', 'profissional', 'salao'));
  end if;
end $$;

create table if not exists public.appointment_history (
  id                   bigint generated always as identity primary key,
  tenant_id            uuid not null references public.tenants(id) on delete cascade,
  appointment_id       uuid not null references public.appointments(id) on delete cascade,
  client_id            uuid references public.clients(id) on delete cascade,
  event                text not null,        -- cancelado, remarcado, restaurado, falta
  old_status           text,
  new_status           text,
  old_period           tstzrange,
  new_period           tstzrange,
  old_professional_id  uuid,
  new_professional_id  uuid,
  by_party             text,                 -- cliente, profissional, salao
  reason               text,
  actor_id             uuid,
  actor_name           text,
  created_at           timestamptz not null default now()
);
create index if not exists appointment_history_appt on public.appointment_history (appointment_id, created_at);
create index if not exists appointment_history_client on public.appointment_history (client_id, created_at);
alter table public.appointment_history enable row level security;
drop policy if exists appointment_history_read on public.appointment_history;
create policy appointment_history_read on public.appointment_history for select to authenticated
  using (tenant_id in (select private.my_tenant_ids()));
grant select on public.appointment_history to authenticated;

create or replace function private.appointments_history() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_ev text; v_nome text;
begin
  if new.status = 'cancelled' and old.status <> 'cancelled' then
    v_ev := 'cancelado'; new.cancel_by := new.change_by; new.cancel_reason := new.change_reason;
  elsif old.status = 'cancelled' and new.status <> 'cancelled' then
    v_ev := 'restaurado'; new.cancel_by := null; new.cancel_reason := null;
  elsif new.status = 'no_show' and old.status <> 'no_show' then
    v_ev := 'falta';
  elsif new.status not in ('cancelled', 'no_show')
        and (lower(new.period) is distinct from lower(old.period) or new.professional_id is distinct from old.professional_id) then
    v_ev := 'remarcado';
  end if;
  if v_ev is not null then
    if auth.uid() is null then v_nome := 'Kiara (WhatsApp)';
    else select full_name into v_nome from public.staff_members where user_id = auth.uid() and tenant_id = new.tenant_id limit 1;
    end if;
    insert into public.appointment_history (tenant_id, appointment_id, client_id, event, old_status, new_status, old_period, new_period,
                                            old_professional_id, new_professional_id, by_party, reason, actor_id, actor_name)
    values (new.tenant_id, new.id, new.client_id, v_ev, old.status::text, new.status::text, old.period, new.period,
            old.professional_id, new.professional_id, new.change_by, nullif(trim(new.change_reason), ''), auth.uid(), v_nome);
  end if;
  new.change_by := null; new.change_reason := null;
  return new;
end $$;
drop trigger if exists appointments_history on public.appointments;
create trigger appointments_history before update of status, period, professional_id, change_by, change_reason
  on public.appointments for each row execute function private.appointments_history();

-- Classificação: cancelamento pedido pelo profissional ou pelo salão não conta contra a cliente;
-- atendimento importado como pago conta como visita (um por dia).
drop view if exists public.client_stats;
create view public.client_stats with (security_invoker = true) as
select c.tenant_id,
       c.id as client_id,
       coalesce(k.visits, 0) + coalesce(a.visits_imp, 0) as visits_12m,
       coalesce(a.cancelled, 0) as cancels_12m,
       coalesce(a.no_show, 0)   as no_shows_12m,
       coalesce(k.spent, 0)     as spent_12m_cents,
       greatest(k.last_visit, a.last_imp) as last_visit,
       coalesce(k.visits, 0) + coalesce(a.visits_imp, 0) - coalesce(a.cancelled, 0) - 2 * coalesce(a.no_show, 0) as points
  from public.clients c
  left join lateral (
    select count(*) filter (where status = 'cancelled' and coalesce(cancel_by, 'cliente') = 'cliente') as cancelled,
           count(*) filter (where status = 'no_show') as no_show,
           count(distinct (lower(period) at time zone 'America/Sao_Paulo')::date) filter (where status = 'done' and source = 'import') as visits_imp,
           max(lower(period)) filter (where status = 'done' and source = 'import') as last_imp
      from public.appointments ap
     where ap.client_id = c.id and lower(ap.period) > now() - interval '12 months'
  ) a on true
  left join lateral (
    select count(distinct co.id) as visits, max(co.closed_at) as last_visit,
           sum(round(i.quantity * i.unit_price_cents) - i.discount_cents)::bigint as spent
      from public.comandas co left join public.comanda_items i on i.comanda_id = co.id
     where co.client_id = c.id and co.status = 'closed' and co.closed_at > now() - interval '12 months'
  ) k on true;
grant select on public.client_stats to authenticated;
revoke all on public.client_stats from anon;

-- ---------- 2) Produtos ----------
alter table public.products add column if not exists avg_cost_cents integer check (avg_cost_cents is null or avg_cost_cents >= 0);
alter table public.products add column if not exists product_line text;
alter table public.products add column if not exists barcode text;
alter table public.products add column if not exists internal_code text;
alter table public.products add column if not exists stock_location text;
create unique index if not exists products_internal_code on public.products (tenant_id, internal_code) where internal_code is not null and internal_code <> '';
comment on column public.products.avg_cost_cents is 'Custo médio ponderado por embalagem';
comment on column public.products.internal_code is 'Código interno (código do produto)';

-- ---------- 3) Clientes ----------
alter table public.clients add column if not exists legacy_last_visit date;
alter table public.clients add column if not exists legacy_total_spent_cents bigint;
alter table public.clients add column if not exists legacy_visits integer;
alter table public.clients add column if not exists imported_at timestamptz;

-- ---------- 4) Agendamentos importados ----------
alter table public.appointments add column if not exists import_key text;
alter table public.appointments add column if not exists legacy_comanda_number text;
alter table public.appointments add column if not exists legacy_comanda_date date;
alter table public.appointments add column if not exists created_by_name text;
create unique index if not exists appointments_import_key on public.appointments (tenant_id, import_key) where import_key is not null;

-- Limite de atendimentos ao mesmo tempo: não vale para o histórico importado (inserção com source = 'import').
create or replace function private.appointments_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_max integer; v_n integer;
begin
  if new.status in ('cancelled', 'no_show') then return new; end if;
  if tg_op = 'INSERT' and new.source = 'import' then return new; end if;
  if tg_op = 'UPDATE' and old.status not in ('cancelled', 'no_show') and new.period = old.period
     and new.professional_id = old.professional_id and new.client_id = old.client_id then return new; end if;
  perform pg_advisory_xact_lock(hashtext('ag' || new.professional_id::text));
  if exists (select 1 from public.appointments a
              where a.professional_id = new.professional_id and a.client_id = new.client_id and a.id <> new.id
                and a.status not in ('cancelled', 'no_show') and a.period && new.period) then
    raise exception using errcode = '23P01', message = 'A cliente já tem horário com este profissional nesse período.';
  end if;
  select coalesce(max_simultaneous, 1) into v_max from public.professionals where id = new.professional_id;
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

-- ---------- 5) Cancelar o dia da cliente: com quem pediu e motivo ----------
drop function if exists public.cancel_client_day(uuid, date);
create or replace function public.cancel_client_day(p_client uuid, p_day date, p_by text default null, p_reason text default null) returns jsonb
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
  update public.appointments set status = 'cancelled', change_by = p_by, change_reason = p_reason, updated_at = now()
   where client_id = p_client and lower(period) >= v_d0 and lower(period) < v_d1 and status not in ('cancelled', 'no_show');
  get diagnostics v_nag = row_count;
  return jsonb_build_object('agendamentos', v_nag, 'comandas', coalesce(array_length(v_cmds, 1), 0));
end $$;
revoke execute on function public.cancel_client_day(uuid, date, text, text) from public, anon;
grant execute on function public.cancel_client_day(uuid, date, text, text) to authenticated;
