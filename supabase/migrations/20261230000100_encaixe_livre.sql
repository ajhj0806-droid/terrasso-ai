-- Encaixe livre: a recepção pode encaixar um horário mesmo acima do limite de clientes "ao mesmo tempo"
-- do profissional (professionals.max_simultaneous), depois de confirmar na tela que o horário fica sobreposto.
-- O agendamento fica marcado com appointments.encaixe = true (aparece "Encaixe" no cartão da agenda).
-- A Kiara (WhatsApp) e a fila da vez continuam respeitando o limite: elas nunca gravam encaixe = true.
alter table public.appointments add column if not exists encaixe boolean not null default false;

create or replace function private.appointments_capacity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_max integer; v_n integer;
begin
  if new.status in ('cancelled', 'no_show') then return new; end if;
  if new.encaixe then return new; end if;
  if tg_op = 'INSERT' and new.source = 'import' then return new; end if;
  if tg_op = 'UPDATE' and old.status not in ('cancelled', 'no_show') and new.period = old.period
     and new.professional_id = old.professional_id and new.client_id = old.client_id then return new; end if;
  perform pg_advisory_xact_lock(hashtext('ag' || new.professional_id::text));
  select coalesce(max_simultaneous, 1) into v_max from public.professionals where id = new.professional_id;
  -- maior número de OUTRAS clientes com o profissional ao mesmo tempo dentro do novo horário
  -- (agendamento sem cliente conta sozinho; os da própria cliente não contam)
  select coalesce(max((select count(distinct coalesce(b.client_id, b.id)) from public.appointments b
                        where b.professional_id = new.professional_id and b.id <> new.id
                          and b.status not in ('cancelled', 'no_show') and b.period @> t.p
                          and (new.client_id is null or b.client_id is null or b.client_id <> new.client_id))), 0) into v_n
    from (select lower(new.period) as p
          union
          select lower(a.period) from public.appointments a
           where a.professional_id = new.professional_id and a.id <> new.id and a.status not in ('cancelled', 'no_show')
             and a.period && new.period and lower(a.period) > lower(new.period)) t;
  if v_n >= v_max then
    raise exception using errcode = '23P01',
      message = format('O profissional já tem %s cliente(s) nesse horário (limite: %s ao mesmo tempo).', v_n, v_max);
  end if;
  return new;
end $$;

-- o gatilho também passa a olhar a coluna encaixe
drop trigger if exists appointments_capacity on public.appointments;
create trigger appointments_capacity before insert or update of period, professional_id, client_id, status, encaixe
  on public.appointments for each row execute function private.appointments_capacity();
