-- Reabrir comanda de dia anterior para receber no caixa de hoje (pedido do Airton, 01/12/2026).
-- 1) comandas ganham observação (notes) e quem/quando reabriu.
-- 2) reopen_comanda: volta a comanda fechada para "aberta", liga ao caixa aberto de hoje e grava a observação
--    automática "Reaberta em dd/mm/aaaa hh:mm por Fulano para receber no caixa de hoje (Caixa N)".
-- 3) close_comanda: ao fechar de novo, a baixa de estoque desconta só a diferença (não baixa duas vezes).
-- Pode ser rodado mais de uma vez.

alter table public.comandas add column if not exists notes text;
alter table public.comandas add column if not exists reopened_at timestamptz;
alter table public.comandas add column if not exists reopened_by uuid references auth.users(id);

drop function if exists public.reopen_comanda(uuid, uuid);
create function public.reopen_comanda(p_comanda uuid, p_cash_register uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  v_tenant uuid;
  v_status public.comanda_status;
  v_cx record;
  v_nome text;
  v_tz text;
begin
  select tenant_id, status into v_tenant, v_status from public.comandas where id = p_comanda for update;
  if not found then raise exception 'Comanda não encontrada.'; end if;
  if not private.is_desk(v_tenant) then raise exception 'Sem permissão para reabrir comanda.'; end if;
  if v_status = 'cancelled' then raise exception 'Comanda cancelada não pode ser reaberta.'; end if;
  select timezone into v_tz from public.tenants where id = v_tenant;
  select * into v_cx from public.cash_registers where id = p_cash_register and tenant_id = v_tenant;
  if not found or v_cx.closed_at is not null or v_cx.business_date <> (now() at time zone coalesce(v_tz, 'America/Sao_Paulo'))::date then
    raise exception 'Abra o caixa de hoje antes de reabrir a comanda.';
  end if;
  select full_name into v_nome from public.staff_members where user_id = auth.uid() and tenant_id = v_tenant limit 1;
  update public.comandas set
    status = 'open', closed_at = null, closed_by = null,
    reopened_at = now(), reopened_by = auth.uid(), cash_register_id = p_cash_register,
    notes = concat_ws(E'\n', nullif(notes, ''),
      'Reaberta em ' || to_char(now() at time zone coalesce(v_tz, 'America/Sao_Paulo'), 'DD/MM/YYYY HH24:MI')
      || ' por ' || coalesce(v_nome, 'usuário') || ' para receber no caixa de hoje (' || v_cx.name || ').')
  where id = p_comanda;
end $$;
grant execute on function public.reopen_comanda(uuid, uuid) to authenticated;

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
  select coalesce(sum(round(amount_cents * coalesce(nullif(v_taxas ->> (case when method = 'credit' and installments > 1 then 'credit_parc'
                                                                              else method::text end), '')::numeric, 0) / 100)), 0)
    into v_fee from public.payments where comanda_id = p_comanda and method in ('debit', 'credit');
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
