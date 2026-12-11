-- Busca de clientes por classificação dava "statement timeout" (limite de 8 s do Supabase).
-- Causa: com security_invoker a view checava a RLS (private.is_desk / is_admin) em CADA linha de
-- comandas importadas, agendamentos e comandas — ~120 mil chamadas para 66 mil itens importados.
-- Agora a view roda como dona (sem RLS por linha) e filtra o acesso uma vez só, com as mesmas regras.
-- Mesmas colunas e mesmos cálculos de 20261211000100. Idempotente: pode rodar de novo.
create index if not exists comandas_client on public.comandas (client_id);
drop view if exists public.client_stats;
create view public.client_stats with (security_invoker = false) as
select c.tenant_id,
       c.id as client_id,
       coalesce(v.visits, 0) as visits_12m,
       coalesce(a.cancelled, 0) as cancels_12m,
       coalesce(a.no_show, 0)   as no_shows_12m,
       coalesce(k.spent, 0) + coalesce(l.spent, 0) as spent_12m_cents,
       greatest(k.last_visit, a.last_imp, l.last_day, (c.legacy_last_visit + time '12:00') at time zone 'America/Sao_Paulo') as last_visit,
       coalesce(v.visits, 0) - coalesce(a.cancelled, 0) - 2 * coalesce(a.no_show, 0) as points
  from public.clients c
  left join lateral (
    select count(*) filter (where status = 'cancelled' and coalesce(cancel_by, 'cliente') = 'cliente') as cancelled,
           count(*) filter (where status = 'no_show') as no_show,
           max(lower(period)) filter (where status = 'done' and source = 'import') as last_imp
      from public.appointments ap
     where ap.client_id = c.id
  ) a on true
  left join lateral (
    select max(co.closed_at) as last_visit,
           sum(round(i.quantity * i.unit_price_cents) - i.discount_cents)::bigint as spent
      from public.comandas co left join public.comanda_items i on i.comanda_id = co.id
     where co.client_id = c.id and co.status = 'closed'
  ) k on true
  left join lateral (
    select sum(li.value_cents)::bigint as spent,
           (max(li.comanda_date) + time '12:00') at time zone 'America/Sao_Paulo' as last_day
      from public.legacy_comanda_items li
     where li.client_id = c.id
  ) l on true
  left join lateral (
    select count(distinct d) as visits from (
      select (co.closed_at at time zone 'America/Sao_Paulo')::date as d
        from public.comandas co
       where co.client_id = c.id and co.status = 'closed'
      union
      select (lower(ap.period) at time zone 'America/Sao_Paulo')::date
        from public.appointments ap
       where ap.client_id = c.id and ap.status = 'done' and ap.source = 'import'
      union
      select li.comanda_date
        from public.legacy_comanda_items li
       where li.client_id = c.id
    ) dias
  ) v on true
 -- Acesso decidido uma vez por consulta (antes era uma checagem de RLS por linha de cada tabela):
 -- recepção/gestão veem as clientes do salão; profissional vê só as clientes que já atendeu.
 where c.tenant_id in (select s.tenant_id from public.staff_members s
                        where s.user_id = auth.uid() and s.active
                          and s.role in ('owner', 'manager', 'reception'))
    or c.id in (select ap.client_id from public.appointments ap
                 where ap.professional_id in (select private.my_professional_ids()));
grant select on public.client_stats to authenticated;
revoke all on public.client_stats from anon;
