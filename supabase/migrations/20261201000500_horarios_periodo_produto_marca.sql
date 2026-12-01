-- Horários: período de validade por dia da semana + Produto: marca.
-- Idempotente: pode rodar mais de uma vez no SQL Editor.

-- 1) Período de validade da escala. Vazio = vale sempre.
--    Ex.: sábado só de 01/12 a 24/12 → as linhas de sábado daquele profissional têm valid_from/valid_until.
alter table public.work_schedules add column if not exists valid_from date;
alter table public.work_schedules add column if not exists valid_until date;
comment on column public.work_schedules.valid_from is 'Primeiro dia em que este horário vale (null = sem início)';
comment on column public.work_schedules.valid_until is 'Último dia em que este horário vale (null = sem fim)';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'work_schedules_periodo_ck') then
    alter table public.work_schedules add constraint work_schedules_periodo_ck
      check (valid_from is null or valid_until is null or valid_until >= valid_from);
  end if;
end $$;

-- 2) Fila da vez respeita o período (mesma lógica de antes + filtro de datas).
create or replace function public.take_turn(p_tenant uuid, p_service uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_tz text; v_agora timestamp; v_prof uuid;
begin
  if not private.is_desk(p_tenant) then raise exception 'Sem permissão.'; end if;
  select timezone into v_tz from public.tenants where id = p_tenant;
  v_agora := now() at time zone coalesce(v_tz, 'America/Sao_Paulo');
  perform pg_advisory_xact_lock(hashtext('vez' || p_tenant::text));
  select p.id into v_prof
    from public.professionals p
   where p.tenant_id = p_tenant and p.active and p.in_turn_queue
     and (p_service is null
          or not exists (select 1 from public.professional_services x where x.service_id = p_service)
          or exists (select 1 from public.professional_services x where x.service_id = p_service and x.professional_id = p.id))
   order by
     (exists (select 1 from public.work_schedules w where w.professional_id = p.id
               and w.weekday = extract(dow from v_agora) and v_agora::time >= w.start_time and v_agora::time < w.end_time
               and (w.valid_from is null or w.valid_from <= v_agora::date)
               and (w.valid_until is null or w.valid_until >= v_agora::date))) desc,
     (exists (select 1 from public.appointments a where a.professional_id = p.id
               and a.status in ('checked_in', 'in_service') and a.period @> now())) asc,
     p.last_turn_at asc nulls first, p.name
   limit 1;
  if v_prof is not null then update public.professionals set last_turn_at = now() where id = v_prof; end if;
  return v_prof;
end $$;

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
     and not exists (select 1 from public.appointments a where a.professional_id = p.id
                      and a.status not in ('cancelled', 'no_show') and a.period && tstzrange(p_ini, p_fim))
     and not exists (select 1 from public.blocks b where b.professional_id = p.id and b.period && tstzrange(p_ini, p_fim))
   order by p.last_turn_at asc nulls first, p.name
   limit 1;
  if v_prof is not null then update public.professionals set last_turn_at = now() where id = v_prof; end if;
  return v_prof;
end $$;
revoke execute on function public.take_turn(uuid, uuid), public.take_turn_slot(uuid, uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.take_turn(uuid, uuid), public.take_turn_slot(uuid, uuid, timestamptz, timestamptz) to authenticated;

-- 3) Produto: marca (a descrição já existe em products.description).
alter table public.products add column if not exists brand text;
comment on column public.products.brand is 'Marca do produto (ex.: L''Oréal, Wella)';
