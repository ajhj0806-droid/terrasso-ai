-- Metas mensais por profissional. A meta do salão é a soma das metas dos profissionais no mês.
-- O administrador define (e pode mudar mês a mês); o profissional responde na Área do Profissional:
-- concorda ou pede revisão com um comentário. Se o administrador mudar o valor depois, volta a "proposta".
-- Pode rodar mais de uma vez (idempotente).

create table if not exists public.goals (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references public.tenants(id) on delete cascade,
  professional_id  uuid not null references public.professionals(id) on delete cascade,
  month            date not null check (extract(day from month) = 1),
  target_cents     integer not null check (target_cents >= 0),        -- meta de faturamento em serviços
  target_services  integer check (target_services >= 0),              -- meta de atendimentos (opcional)
  notes            text,                                              -- combinado entre salão e profissional
  status           text not null default 'proposta' check (status in ('proposta', 'aceita', 'revisao')),
  pro_comment      text,
  answered_at      timestamptz,
  answered_by      uuid references auth.users(id),
  created_by       uuid references auth.users(id) default auth.uid(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (tenant_id, professional_id, month)
);
create index if not exists goals_tenant_month on public.goals (tenant_id, month);

alter table public.goals enable row level security;
drop policy if exists goals_admin on public.goals;
create policy goals_admin on public.goals for all to authenticated
  using (private.is_admin(tenant_id)) with check (private.is_admin(tenant_id));
drop policy if exists goals_own on public.goals;
create policy goals_own on public.goals for select to authenticated
  using (professional_id in (select private.my_professional_ids()));

-- Mudou o valor da meta depois da resposta: volta para "proposta" (o profissional precisa concordar de novo).
create or replace function private.goals_touch() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' and (new.target_cents is distinct from old.target_cents
                           or new.target_services is distinct from old.target_services)
     and new.status = old.status and old.status <> 'proposta' then
    new.status := 'proposta'; new.answered_at := null; new.answered_by := null;
  end if;
  return new;
end $$;
drop trigger if exists goals_touch on public.goals;
create trigger goals_touch before insert or update on public.goals
  for each row execute function private.goals_touch();

-- Resposta do profissional: só muda a situação e o comentário da própria meta.
create or replace function public.responder_meta(p_goal uuid, p_aceita boolean, p_comentario text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.goals g where g.id = p_goal
                   and g.professional_id in (select private.my_professional_ids())) then
    raise exception 'Meta não encontrada.';
  end if;
  if not p_aceita and coalesce(trim(p_comentario), '') = '' then
    raise exception 'Escreva o que gostaria de rever na meta.';
  end if;
  update public.goals
     set status = case when p_aceita then 'aceita' else 'revisao' end,
         pro_comment = nullif(trim(coalesce(p_comentario, '')), ''),
         answered_at = now(), answered_by = auth.uid()
   where id = p_goal;
end $$;
revoke execute on function public.responder_meta(uuid, boolean, text) from public, anon;
grant execute on function public.responder_meta(uuid, boolean, text) to authenticated;
