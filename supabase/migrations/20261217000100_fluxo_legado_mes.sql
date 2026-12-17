-- Fluxo de caixa: comandas do sistema anterior somadas por mês NO BANCO.
-- Antes o painel baixava item por item (páginas de 1000) e a RLS checava o acesso em cada linha;
-- com dezenas de milhares de itens importados isso deixava a primeira abertura do Fluxo lenta.
-- Agora uma chamada devolve poucas centenas de linhas já somadas (mês × profissional × serviço × produto)
-- e a quantidade de comandas por mês. O acesso é checado uma vez só: só administrador do salão.
-- Idempotente: pode rodar de novo.
create index if not exists legacy_comanda_items_data on public.legacy_comanda_items (tenant_id, comanda_date);

create or replace function public.fluxo_legado_mes(p_tenant uuid, p_de date, p_ate date)
returns table (mes text, professional_id uuid, professional_name text, service_id uuid, product_id uuid,
               valor bigint, comandas bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  if not private.is_admin(p_tenant) then
    raise exception 'sem acesso' using errcode = '42501';
  end if;
  return query
    select to_char(l.comanda_date, 'YYYY-MM'), l.professional_id, l.professional_name, l.service_id, l.product_id,
           sum(coalesce(l.value_cents, 0))::bigint, 0::bigint
      from public.legacy_comanda_items l
     where l.tenant_id = p_tenant and l.comanda_date between p_de and p_ate
     group by 1, 2, 3, 4, 5
    union all
    select to_char(l.comanda_date, 'YYYY-MM'), null::uuid, null::text, null::uuid, null::uuid,
           0::bigint, count(distinct l.number || '|' || l.comanda_date)::bigint
      from public.legacy_comanda_items l
     where l.tenant_id = p_tenant and l.comanda_date between p_de and p_ate
     group by 1;
end $$;

revoke all on function public.fluxo_legado_mes(uuid, date, date) from public, anon;
grant execute on function public.fluxo_legado_mes(uuid, date, date) to authenticated;
