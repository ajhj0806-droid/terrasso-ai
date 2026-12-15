-- Dívida lançada no cadastro da cliente (RPC register_client_debt) é uma comanda fechada só para registrar o valor devido.
-- Ela NÃO é visita: não conta em visitas, gasto nem última visita da classificação (client_stats).
-- Identificada pela observação gravada pela RPC: 'Dívida informada no cadastro da cliente...'.
create or replace view public.client_stats as
 SELECT c.tenant_id,
    c.id AS client_id,
    COALESCE(v.visits, (0)::bigint) AS visits_12m,
    COALESCE(a.cancelled, (0)::bigint) AS cancels_12m,
    COALESCE(a.no_show, (0)::bigint) AS no_shows_12m,
    (COALESCE(k.spent, (0)::bigint) + COALESCE(l.spent, (0)::bigint)) AS spent_12m_cents,
    GREATEST(k.last_visit, a.last_imp, l.last_day, ((c.legacy_last_visit + '12:00:00'::time without time zone) AT TIME ZONE 'America/Sao_Paulo'::text)) AS last_visit,
    ((COALESCE(v.visits, (0)::bigint) - COALESCE(a.cancelled, (0)::bigint)) - (2 * COALESCE(a.no_show, (0)::bigint))) AS points
   FROM ((((clients c
     LEFT JOIN LATERAL ( SELECT count(*) FILTER (WHERE ((ap.status = 'cancelled'::appointment_status) AND (COALESCE(ap.cancel_by, 'cliente'::text) = 'cliente'::text))) AS cancelled,
            count(*) FILTER (WHERE (ap.status = 'no_show'::appointment_status)) AS no_show,
            max(lower(ap.period)) FILTER (WHERE ((ap.status = 'done'::appointment_status) AND (ap.source = 'import'::text))) AS last_imp
           FROM appointments ap
          WHERE (ap.client_id = c.id)) a ON (true))
     LEFT JOIN LATERAL ( SELECT max(co.closed_at) AS last_visit,
            (sum((round((i.quantity * (i.unit_price_cents)::numeric)) - (i.discount_cents)::numeric)))::bigint AS spent
           FROM (comandas co
             LEFT JOIN comanda_items i ON ((i.comanda_id = co.id)))
          WHERE ((co.client_id = c.id) AND (co.status = 'closed'::comanda_status)
            AND coalesce(co.notes, '') NOT LIKE 'Dívida informada no cadastro%')) k ON (true))
     LEFT JOIN LATERAL ( SELECT (sum(li.value_cents))::bigint AS spent,
            ((max(li.comanda_date) + '12:00:00'::time without time zone) AT TIME ZONE 'America/Sao_Paulo'::text) AS last_day
           FROM legacy_comanda_items li
          WHERE (li.client_id = c.id)) l ON (true))
     LEFT JOIN LATERAL ( SELECT count(DISTINCT dias.d) AS visits
           FROM ( SELECT ((co.closed_at AT TIME ZONE 'America/Sao_Paulo'::text))::date AS d
                   FROM comandas co
                  WHERE ((co.client_id = c.id) AND (co.status = 'closed'::comanda_status)
                    AND coalesce(co.notes, '') NOT LIKE 'Dívida informada no cadastro%')
                UNION
                 SELECT ((lower(ap.period) AT TIME ZONE 'America/Sao_Paulo'::text))::date AS timezone
                   FROM appointments ap
                  WHERE ((ap.client_id = c.id) AND (ap.status = 'done'::appointment_status) AND (ap.source = 'import'::text))
                UNION
                 SELECT li.comanda_date
                   FROM legacy_comanda_items li
                  WHERE (li.client_id = c.id)) dias) v ON (true))
  WHERE ((c.tenant_id IN ( SELECT s.tenant_id
           FROM staff_members s
          WHERE ((s.user_id = auth.uid()) AND s.active AND (s.role = ANY (ARRAY['owner'::staff_role, 'manager'::staff_role, 'reception'::staff_role]))))) OR (c.id IN ( SELECT ap.client_id
           FROM appointments ap
          WHERE (ap.professional_id IN ( SELECT private.my_professional_ids() AS my_professional_ids)))));
