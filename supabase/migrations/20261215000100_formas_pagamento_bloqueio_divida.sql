-- Ajustes de 15/12/2026 (pedido do Airton): formas de pagamento, bloqueio de agenda, dívida e crédito no cadastro da cliente.
-- Pode ser rodado mais de uma vez.
--
-- 1) Finanças › Formas de pagamento: cadastro (identificação, tipo, bandeira, prazo de recebimento, taxas).
--    O pagamento grava a forma escolhida, a taxa (%) e a data prevista de recebimento. A taxa gravada no pagamento
--    vale no fechamento da comanda; sem forma cadastrada, continua a taxa geral (Comissões › Taxas do cartão).
-- 2) Taxa do cartão rateada entre salão e profissional na proporção da comissão: já é assim desde 24/11
--    (comissão = (valor − desconto − taxa do item) × %), ou seja, com 70% de comissão o profissional arca com 70% da taxa
--    e o salão com 30%. Nada muda na conta; só a tela passa a mostrar a divisão.
-- 3) Horário bloqueado não aceita agendamento (o banco recusa; antes era só um aviso).
-- 4) Dívida informada no cadastro da cliente: comanda fechada "Dívida anterior" sem pagamento (aparece como dívida
--    na próxima comanda, com Receber). Não entra no faturamento. Crédito informado no cadastro usa adjust_credit.

-- ---------- 1) Formas de pagamento ----------
create table if not exists public.payment_options (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references public.tenants(id) on delete cascade,
  name             text not null,                       -- identificação: "Stone débito", "Pix Itaú"
  kind             text not null check (kind in ('debit', 'credit', 'pix', 'cash', 'voucher', 'other')),
  brand            text,                                -- bandeira: Visa, Master, Elo...
  provider         text,                                -- maquininha / banco
  receive_days     integer not null default 0 check (receive_days >= 0),   -- recebe em D+N
  fee_pct          numeric(6,3) not null default 0 check (fee_pct >= 0 and fee_pct < 100),
  fee_parc_pct     numeric(6,3) check (fee_parc_pct >= 0 and fee_parc_pct < 100),  -- crédito parcelado
  max_installments smallint not null default 1 check (max_installments between 1 and 24),
  active           boolean not null default true,
  notes            text,
  created_at       timestamptz not null default now()
);
create index if not exists payment_options_tenant_idx on public.payment_options (tenant_id);
alter table public.payment_options enable row level security;
drop policy if exists payment_options_read on public.payment_options;
drop policy if exists payment_options_admin on public.payment_options;
create policy payment_options_read on public.payment_options for select to authenticated using (private.is_desk(tenant_id));
create policy payment_options_admin on public.payment_options for all to authenticated
  using (private.is_admin(tenant_id)) with check (private.is_admin(tenant_id));
grant select, insert, update, delete on public.payment_options to authenticated;
revoke all on public.payment_options from anon;

alter table public.payments add column if not exists payment_option_id uuid references public.payment_options(id) on delete set null;
alter table public.payments add column if not exists fee_pct numeric(6,3) check (fee_pct >= 0 and fee_pct < 100);
alter table public.payments add column if not exists expected_receipt_date date;

-- ---------- 2) Fechamento da comanda: taxa gravada no pagamento ----------
drop function if exists public.close_comanda(uuid);
drop function if exists public.close_comanda(uuid, boolean);
create function public.close_comanda(p_comanda uuid, p_divida boolean default false) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  v_tenant uuid;
  v_status public.comanda_status;
  v_total bigint;
  v_paid bigint;
  v_taxas jsonb;
  v_fee bigint;
  v_base bigint;
begin
  select tenant_id, status into v_tenant, v_status from public.comandas where id = p_comanda for update;
  if not found then raise exception 'Comanda não encontrada.'; end if;
  if v_status <> 'open' then raise exception 'Esta comanda já foi fechada ou cancelada.'; end if;

  select coalesce(sum(round(quantity * unit_price_cents) - discount_cents), 0) into v_total
    from public.comanda_items where comanda_id = p_comanda;
  select coalesce(sum(amount_cents), 0) into v_paid
    from public.payments where comanda_id = p_comanda;
  if v_total = 0 and not exists (select 1 from public.comanda_items where comanda_id = p_comanda) then
    raise exception 'A comanda está vazia.';
  end if;
  if v_paid < v_total and not p_divida then
    raise exception 'Ainda falta receber R$ %.', to_char((v_total - v_paid) / 100.0, 'FM999G990D00');
  end if;

  -- taxa do cartão (débito, crédito à vista, crédito parcelado), rateada pelo valor dos itens pagos em dinheiro novo
  select coalesce(settings -> 'taxas_cartao', '{}'::jsonb) into v_taxas from public.tenants where id = v_tenant;
  -- cada pagamento usa a taxa gravada nele (forma de pagamento cadastrada em Finanças); sem ela, a taxa geral das configurações
  select coalesce(sum(round(amount_cents * coalesce(fee_pct, nullif(v_taxas ->> (case when method = 'credit' and installments > 1 then 'credit_parc'
                                                                              else method::text end), '')::numeric, 0) / 100)), 0)
    into v_fee from public.payments where comanda_id = p_comanda and (method in ('debit', 'credit') or coalesce(fee_pct, 0) > 0);
  select coalesce(sum(round(quantity * unit_price_cents) - discount_cents), 0) into v_base
    from public.comanda_items where comanda_id = p_comanda and client_package_item_id is null;
  update public.comanda_items i set card_fee_cents =
         case when v_fee > 0 and v_base > 0 and i.client_package_item_id is null
              then least(round(v_fee * (round(i.quantity * i.unit_price_cents) - i.discount_cents) / v_base)::integer,
                         (round(i.quantity * i.unit_price_cents) - i.discount_cents)::integer)
              else 0 end
   where i.comanda_id = p_comanda;

  -- estoque: baixa só o que ainda não foi baixado por esta comanda (comanda reaberta e fechada de novo).
  -- Primeiro atualiza o estoque, depois grava os movimentos: as duas contas usam os movimentos anteriores.
  update public.products p set stock_qty = p.stock_qty - d.q
    from (select coalesce(i.product_id, j.product_id) product_id, coalesce(i.q, 0) - coalesce(j.q, 0) q
            from (select product_id, sum(quantity) q from public.comanda_items
                   where comanda_id = p_comanda and product_id is not null group by product_id) i
            full join (select product_id, -sum(qty_delta) q from public.stock_movements
                        where comanda_id = p_comanda group by product_id) j on j.product_id = i.product_id) d
   where p.id = d.product_id and d.q <> 0;
  insert into public.stock_movements (tenant_id, product_id, qty_delta, reason, comanda_id, created_by)
    select v_tenant, d.product_id, -d.q, 'venda', p_comanda, auth.uid()
      from (select coalesce(i.product_id, j.product_id) product_id, coalesce(i.q, 0) - coalesce(j.q, 0) q
              from (select product_id, sum(quantity) q from public.comanda_items
                     where comanda_id = p_comanda and product_id is not null group by product_id) i
              full join (select product_id, -sum(qty_delta) q from public.stock_movements
                          where comanda_id = p_comanda group by product_id) j on j.product_id = i.product_id) d
     where d.q <> 0;

  update public.appointments set status = 'done', updated_at = now()
   where id in (select appointment_id from public.comanda_items
                 where comanda_id = p_comanda and appointment_id is not null)
     and status in ('scheduled', 'confirmed', 'checked_in', 'in_service');

  update public.comandas set status = 'closed', closed_at = now(), closed_by = auth.uid()
   where id = p_comanda;
end $$;
grant execute on function public.close_comanda(uuid, boolean) to authenticated;


-- ---------- 3) Horário bloqueado não aceita agendamento ----------
create or replace function private.appointments_block_check() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_motivo text;
begin
  if new.status::text not in ('scheduled', 'confirmed', 'checked_in', 'in_service') then return new; end if;
  if tg_op = 'UPDATE' and new.period = old.period and new.professional_id = old.professional_id
     and old.status::text in ('scheduled', 'confirmed', 'checked_in', 'in_service') then return new; end if;
  select coalesce(nullif(b.reason, ''), 'bloqueado') into v_motivo from public.blocks b
   where b.professional_id = new.professional_id and b.period && new.period limit 1;
  if found then
    raise exception 'Horário bloqueado na agenda do profissional (%). Escolha outro horário ou remova o bloqueio.', v_motivo
      using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists appointments_block_check on public.appointments;
create trigger appointments_block_check before insert or update of period, professional_id, status
  on public.appointments for each row execute function private.appointments_block_check();

-- ---------- 4) Dívida informada no cadastro da cliente ----------
drop function if exists public.register_client_debt(uuid, integer, text);
create function public.register_client_debt(p_client uuid, p_amount integer, p_notes text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_tenant uuid; v_comanda uuid;
begin
  select tenant_id into v_tenant from public.clients where id = p_client;
  if v_tenant is null or not private.is_admin(v_tenant) then raise exception 'Só o administrador lança dívida no cadastro.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Informe o valor da dívida.'; end if;
  insert into public.comandas (tenant_id, client_id, status, opened_by, closed_at, closed_by, notes)
    values (v_tenant, p_client, 'closed', auth.uid(), now(), auth.uid(),
            'Dívida informada no cadastro da cliente' || coalesce(': ' || nullif(trim(p_notes), ''), '.'))
    returning id into v_comanda;
  insert into public.comanda_items (tenant_id, comanda_id, description, quantity, unit_price_cents)
    values (v_tenant, v_comanda, 'Dívida anterior (cadastro)', 1, p_amount);
  return v_comanda;
end $$;
revoke execute on function public.register_client_debt(uuid, integer, text) from public, anon;
grant execute on function public.register_client_debt(uuid, integer, text) to authenticated;
