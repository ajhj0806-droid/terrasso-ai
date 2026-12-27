-- Ofertas sugeridas (semiautomático): o sistema mostra à recepção / administrador o que vale oferecer
-- a cada cliente do dia, com o motivo tirado do histórico real. Nada vai para a cliente sozinho:
-- a equipe oferece pessoalmente e marca "Aceitou", "Recusou" ou "Agora não".
-- Só regras objetivas e com muito dado por trás (limites abaixo). Idempotente: pode rodar de novo.

-- Registro de cada oferta feita (para medir e para não repetir o que a cliente já recusou)
create table if not exists public.offer_log (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references public.tenants(id) on delete cascade,
  client_id        uuid not null references public.clients(id) on delete cascade,
  comanda_id       uuid references public.comandas(id) on delete set null,
  offer_day        date not null default (now() at time zone 'America/Sao_Paulo')::date,
  kind             text not null,          -- proximo, retorno, complemento, pacote, produto_par, reposicao
  ref_key          text not null,          -- svc:<id>, prod:<id>, pkg:<id>
  title            text not null,
  reason           text,
  value_cents      integer not null default 0,
  status           text not null check (status in ('aceita', 'recusada', 'dispensada')),
  created_by       uuid references auth.users(id) on delete set null default auth.uid(),
  created_by_name  text,
  created_at       timestamptz not null default now()
);
create index if not exists offer_log_client on public.offer_log (tenant_id, client_id, ref_key, created_at);
create index if not exists offer_log_day on public.offer_log (tenant_id, offer_day);
alter table public.offer_log enable row level security;
drop policy if exists offer_log_read on public.offer_log;
create policy offer_log_read on public.offer_log for select to authenticated using (private.is_desk(tenant_id));
drop policy if exists offer_log_insert on public.offer_log;
create policy offer_log_insert on public.offer_log for insert to authenticated with check (private.is_desk(tenant_id));
drop policy if exists offer_log_delete on public.offer_log;
create policy offer_log_delete on public.offer_log for delete to authenticated using (private.is_admin(tenant_id) or created_by = auth.uid());
grant select, insert, delete on public.offer_log to authenticated;

-- índices para o cálculo dos pares e do ritmo de cada cliente
create index if not exists legacy_comanda_items_serv on public.legacy_comanda_items (tenant_id, service_id);
create index if not exists comanda_items_comanda on public.comanda_items (comanda_id);

-- Sugestões do dia: uma linha por cliente com até 3 ofertas, a mais forte primeiro.
-- p_day: dia (padrão hoje). p_client: só esta cliente (comanda); sem ela, todas as clientes do dia.
create or replace function public.ofertas_sugeridas(p_day date default null, p_client uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  tz constant text := 'America/Sao_Paulo';
  v_tenant uuid;
  v_day date := coalesce(p_day, (now() at time zone 'America/Sao_Paulo')::date);
  v_cfg jsonb;
  v_out jsonb;
begin
  select s.tenant_id into v_tenant from staff_members s
   where s.user_id = auth.uid() and s.active and s.role in ('owner', 'manager', 'reception') limit 1;
  if v_tenant is null then raise exception 'Só recepção e gestão veem as ofertas.' using errcode = '42501'; end if;
  select coalesce(settings -> 'ofertas', '{}'::jsonb) into v_cfg from tenants where id = v_tenant;
  if coalesce(v_cfg ->> 'ativo', 'true') = 'false' then return '[]'::jsonb; end if;

  with
  clis as (
    select p_client as client_id where p_client is not null
    union
    select a.client_id from appointments a
     where p_client is null and a.tenant_id = v_tenant and a.status not in ('cancelled', 'no_show')
       and (lower(a.period) at time zone tz)::date = v_day
    union
    select c.client_id from comandas c
     where p_client is null and c.tenant_id = v_tenant and c.status <> 'cancelled'
       and (c.opened_at at time zone tz)::date = v_day
  ),
  -- clientes sem oferta: bloqueadas ou com avaliação ruim nos últimos 60 dias (reclamação)
  ok as (
    select k.client_id from clis k join clients cl on cl.id = k.client_id and cl.tenant_id = v_tenant
     where cl.blocked_at is null
       and not exists (select 1 from feedbacks f where f.client_id = k.client_id and f.rating <= 2 and f.created_at > now() - interval '60 days')
  ),
  -- o que a cliente já tem hoje (agendado ou na comanda do dia)
  hoje as (
    select a.client_id, a.service_id, null::uuid as product_id from appointments a join ok using (client_id)
     where a.tenant_id = v_tenant and a.status not in ('cancelled', 'no_show') and a.service_id is not null
       and (lower(a.period) at time zone tz)::date = v_day
    union
    select c.client_id, i.service_id, case when not coalesce(i.product_use, false) then i.product_id end
      from comandas c join ok using (client_id) join comanda_items i on i.comanda_id = c.id
     where c.tenant_id = v_tenant and c.status <> 'cancelled' and (c.opened_at at time zone tz)::date = v_day
  ),
  -- todas as comandas (sistema anterior + Terrasso fechadas): cada linha = um serviço ou um produto vendido
  cesta as (
    select 'L' || li.number || '-' || extract(year from li.comanda_date) as k, li.client_id, li.comanda_date as d,
           li.service_id as s, li.product_id as p
      from legacy_comanda_items li
     where li.tenant_id = v_tenant and (li.service_id is not null or li.product_id is not null) and li.comanda_date is not null
    union all
    select c.id::text, c.client_id, (c.opened_at at time zone tz)::date, i.service_id,
           case when i.service_id is null and not coalesce(i.product_use, false) and not coalesce(i.is_gift, false) then i.product_id end
      from comandas c join comanda_items i on i.comanda_id = c.id
     where c.tenant_id = v_tenant and c.status = 'closed' and i.sold_package_id is null
       and (i.service_id is not null or (i.product_id is not null and not coalesce(i.product_use, false) and not coalesce(i.is_gift, false)))
  ),
  tot as (select greatest(count(distinct k), 1)::numeric as t from cesta),
  base as (select distinct k, s from cesta where s in (select service_id from hoje where service_id is not null)),
  n_a as (select s, count(*) as n from base group by s),
  n_s as (select s, count(distinct k) as n from cesta where s is not null group by s),
  n_p as (select p, count(distinct k) as n from cesta where p is not null group by p),
  par as (
    select a.s as sa, b.s as sb, b.p as pb, count(distinct a.k) as nab
      from base a join cesta b on b.k = a.k and b.s is distinct from a.s
     group by 1, 2, 3
  ),
  -- ritmo de cada cliente por serviço / produto (dias distintos)
  hist as (select distinct client_id, s, p, d from cesta where client_id in (select client_id from ok)),
  ritmo as (
    select client_id, s, p, count(*) as vezes, max(d) as ultima, percentile_cont(0.5) within group (order by gap) as med
      from (select client_id, s, p, d, d - lag(d) over (partition by client_id, s, p order by d) as gap from hist) z
     group by client_id, s, p
  ),
  futuro as (
    select a.client_id, a.service_id from appointments a join ok using (client_id)
     where a.tenant_id = v_tenant and a.status in ('scheduled', 'confirmed') and (lower(a.period) at time zone tz)::date > v_day
  ),
  cand as (
    -- 1. está fazendo hoje um serviço que repete com ritmo certo e não tem o próximo marcado
    select r.client_id, 'proximo' as kind, 'svc:' || sv.id as ref, sv.id as service_id, null::uuid as product_id, null::uuid as package_id,
           'Já marcar o próximo ' || sv.name as title,
           format('Ela faz %s a cada %s dias, em média (%s vezes). O próximo seria por volta de %s, e ainda não há horário marcado.',
                  sv.name, round(r.med), r.vezes, to_char(v_day + round(r.med)::int, 'DD/MM')) as reason,
           sv.price_cents as value_cents, 0.95::numeric as score, v_day + round(r.med)::int as dia
      from ritmo r join services sv on sv.id = r.s and sv.active and sv.tenant_id = v_tenant
     where r.s is not null and r.vezes >= 3 and r.med between 7 and 120
       and exists (select 1 from hoje h where h.client_id = r.client_id and h.service_id = r.s)
       and not exists (select 1 from futuro f where f.client_id = r.client_id and f.service_id = r.s)
    union all
    -- 2. está na hora de um serviço que ela repete e não está marcado
    select r.client_id, 'retorno', 'svc:' || sv.id, sv.id, null, null,
           'Está na hora de ' || sv.name,
           format('Ela faz %s a cada %s dias, em média (%s vezes). A última foi há %s dias e não há horário marcado.',
                  sv.name, round(r.med), r.vezes, v_day - r.ultima),
           sv.price_cents, 0.85, null::date
      from ritmo r join services sv on sv.id = r.s and sv.active and sv.tenant_id = v_tenant
     where r.s is not null and r.vezes >= 3 and r.med between 7 and 120
       and v_day - r.ultima >= r.med and v_day - r.ultima <= 3 * r.med
       and not exists (select 1 from hoje h where h.client_id = r.client_id and h.service_id = r.s)
       and not exists (select 1 from futuro f where f.client_id = r.client_id and f.service_id = r.s)
       -- trocou por outro serviço da mesma categoria (fez 2+ vezes depois da última): não é atraso, é troca
       and (select count(distinct h2.d) from hist h2 join services s2 on s2.id = h2.s
             where h2.client_id = r.client_id and h2.s <> r.s and s2.category is not distinct from sv.category and h2.d > r.ultima) < 2
    union all
    -- 3. serviço que quase sempre vem junto com o de hoje (muitas comandas, bem acima do acaso)
    select h.client_id, 'complemento', 'svc:' || sv.id, sv.id, null, null,
           'Oferecer ' || sv.name,
           format('Em %s de %s comandas com %s (%s%%), a cliente também fez %s.%s',
                  par.nab, na.n, sa.name, round(100.0 * par.nab / na.n), sv.name,
                  case when (select count(*) from ritmo r where r.client_id = h.client_id and r.s = sv.id) > 0
                       then format(' Ela já fez %s aqui %s vez(es).', sv.name, (select r.vezes from ritmo r where r.client_id = h.client_id and r.s = sv.id))
                       else '' end),
           sv.price_cents, 0.5 + least(par.nab::numeric / na.n, 0.4), null::date
      from hoje h join par on par.sa = h.service_id and par.sb is not null
      join n_a na on na.s = par.sa join n_s ns on ns.s = par.sb cross join tot
      join services sv on sv.id = par.sb and sv.active and sv.tenant_id = v_tenant
      join services sa on sa.id = par.sa
     where na.n >= 30 and par.nab >= 15 and par.nab::numeric / na.n >= 0.25
       and (par.nab::numeric / na.n) / (ns.n / tot.t) >= 2
       and not exists (select 1 from hoje h2 where h2.client_id = h.client_id and h2.service_id = par.sb)
       and not exists (select 1 from futuro f where f.client_id = h.client_id and f.service_id = par.sb)
    union all
    -- 4. pacote acabando (resta 1 sessão ou menos, ou vence em até 7 dias)
    select cp.client_id, 'pacote', 'pkg:' || cp.id, null, null, cp.id,
           'Renovar o pacote ' || cp.name,
           format('%s do pacote %s%s.', case when it.resta = 0 then 'Não resta nenhuma sessão' when it.resta = 1 then 'Resta 1 sessão' else 'Restam ' || it.resta || ' sessões' end, cp.name,
                  case when cp.expires_at is not null then ', que vence em ' || to_char(cp.expires_at at time zone tz, 'DD/MM/YYYY') else '' end),
           cp.price_cents, 0.9, null::date
      from client_packages cp join ok using (client_id)
      join lateral (select sum(greatest(quantity_total - quantity_used, 0)) as resta from client_package_items where client_package_id = cp.id) it on true
     where cp.tenant_id = v_tenant and cp.status = 'active'
       and (it.resta <= 1 or cp.expires_at < now() + interval '7 days')
       and (cp.expires_at is null or cp.expires_at > now() - interval '30 days')
       and not exists (select 1 from client_packages n where n.client_id = cp.client_id and n.template_id = cp.template_id and n.bought_at > cp.bought_at and n.status = 'active')
    union all
    -- 5. produto que as clientes levam com o serviço de hoje (precisa de histórico de vendas de produto)
    select h.client_id, 'produto_par', 'prod:' || pr.id, null, pr.id, null,
           'Oferecer ' || pr.name,
           format('Em %s de %s comandas com %s (%s%%), a cliente levou %s. Estoque: %s.',
                  par.nab, na.n, sa.name, round(100.0 * par.nab / na.n), pr.name, trim(to_char(pr.stock_qty, 'FM999990.##'))),
           pr.price_cents, 0.5 + least(par.nab::numeric / na.n, 0.4), null::date
      from hoje h join par on par.sa = h.service_id and par.pb is not null
      join n_a na on na.s = par.sa join n_p np on np.p = par.pb cross join tot
      join products pr on pr.id = par.pb and pr.active and pr.tenant_id = v_tenant and pr.stock_qty > 0
      join services sa on sa.id = par.sa
     where na.n >= 30 and par.nab >= 10 and par.nab::numeric / na.n >= 0.15
       and (par.nab::numeric / na.n) / (np.n / tot.t) >= 2
       and not exists (select 1 from hoje h2 where h2.client_id = h.client_id and h2.product_id = pr.id)
       and not exists (select 1 from ritmo r where r.client_id = h.client_id and r.p = pr.id and r.ultima > v_day - 30)
    union all
    -- 6. reposição: produto que ela compra com frequência e deve estar acabando
    select r.client_id, 'reposicao', 'prod:' || pr.id, null, pr.id, null,
           'Repor ' || pr.name,
           format('Ela comprou %s %s vezes, a cada %s dias em média. A última foi há %s dias. Estoque: %s.',
                  pr.name, r.vezes, round(r.med), v_day - r.ultima, trim(to_char(pr.stock_qty, 'FM999990.##'))),
           pr.price_cents, 0.88, null::date
      from ritmo r join products pr on pr.id = r.p and pr.active and pr.tenant_id = v_tenant and pr.stock_qty > 0
     where r.p is not null and r.vezes >= 2 and r.med >= 15
       and v_day - r.ultima >= 0.9 * r.med and v_day - r.ultima <= 3 * r.med
       and not exists (select 1 from hoje h where h.client_id = r.client_id and h.product_id = r.p)
  ),
  filtrado as (
    select distinct on (c.client_id, c.ref) c.*
      from cand c
     where not coalesce((v_cfg -> 'bloqueados') ? c.ref, false)
       -- recusou nos últimos 60 dias, ou já foi respondida hoje: não aparece de novo
       and not exists (select 1 from offer_log l where l.tenant_id = v_tenant and l.client_id = c.client_id and l.ref_key = c.ref
                         and ((l.status = 'recusada' and l.created_at > now() - interval '60 days') or l.offer_day = v_day))
     order by c.client_id, c.ref, c.score desc
  ),
  -- uma oferta de cada tipo por cliente (a mais forte), e no máximo 3 no total
  um_por_tipo as (
    select f.*, row_number() over (partition by f.client_id, f.kind order by f.score desc, f.value_cents desc) as n_tipo from filtrado f
  ),
  top as (
    select u.*, row_number() over (partition by u.client_id order by u.score desc, u.value_cents desc) as pos from um_por_tipo u where u.n_tipo = 1
  )
  select coalesce(jsonb_agg(jsonb_build_object('client_id', t.client_id, 'ofertas', t.ofertas)), '[]'::jsonb) into v_out
    from (select client_id, jsonb_agg(jsonb_build_object('kind', kind, 'ref', ref, 'service_id', service_id, 'product_id', product_id,
                 'package_id', package_id, 'title', title, 'reason', reason, 'dia', dia, 'value_cents', value_cents, 'score', round(score, 2)) order by pos) as ofertas
            from top where pos <= 3 group by client_id) t;
  return v_out;
end $$;
revoke all on function public.ofertas_sugeridas(date, uuid) from public, anon;
grant execute on function public.ofertas_sugeridas(date, uuid) to authenticated;
