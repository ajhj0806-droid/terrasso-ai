-- DECISÃO (Airton, 2026-12-11): a classificação da cliente conta TODOS os anos (Terrasso + importados), não só 12 meses.
-- Os nomes das colunas ficam os mesmos (visits_12m, spent_12m_cents...) para não quebrar as telas, mas agora valem para todo o histórico.
-- Visitas = dias distintos com comanda fechada, atendimento importado como pago ou comanda importada (mesmo dia conta uma vez).
-- Gasto = comandas fechadas + comandas importadas. Pontos = visitas − cancelamentos pedidos pela cliente − 2 × faltas.
-- Idempotente: pode rodar de novo.
drop view if exists public.client_stats;
create view public.client_stats with (security_invoker = true) as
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
  ) v on true;
grant select on public.client_stats to authenticated;
revoke all on public.client_stats from anon;
