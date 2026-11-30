-- Central de alertas do sistema (faixa rotativa no cabeçalho + tela de alertas com "OK")
-- e controle do aviso de renovação de pacote pela Kiara. Idempotente: pode rodar mais de uma vez.

create table if not exists public.system_alerts (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  kind        text not null,                 -- ex.: pacote_fim, pacote_vence, pacote_kiara, pacote_renovar, divida, estoque, caixa_aberto
  ref_key     text not null default '',      -- o que o alerta acompanha (id do pacote, da cliente...), evita repetir o mesmo alerta
  level       text not null default 'aviso' check (level in ('info', 'aviso', 'urgente')),
  title       text not null,
  body        text,
  link_tab    text,                          -- aba do painel que o botão "Abrir" mostra
  created_at  timestamptz not null default now(),
  ok_at       timestamptz,                   -- recepção marcou OK: sai da faixa e da lista de pendentes
  ok_by       uuid references auth.users(id),
  ok_name     text,
  unique (tenant_id, kind, ref_key)
);
create index if not exists system_alerts_pendentes_idx on public.system_alerts (tenant_id, created_at desc) where ok_at is null;
alter table public.system_alerts enable row level security;

drop policy if exists system_alerts_read on public.system_alerts;
drop policy if exists system_alerts_insert on public.system_alerts;
drop policy if exists system_alerts_update on public.system_alerts;
drop policy if exists system_alerts_delete on public.system_alerts;
create policy system_alerts_read on public.system_alerts for select using (private.is_desk(tenant_id));
create policy system_alerts_insert on public.system_alerts for insert with check (private.is_desk(tenant_id));
create policy system_alerts_update on public.system_alerts for update using (private.is_desk(tenant_id)) with check (private.is_desk(tenant_id));
create policy system_alerts_delete on public.system_alerts for delete using (private.is_admin(tenant_id));
grant select, insert, update, delete on public.system_alerts to authenticated;
revoke all on public.system_alerts from anon;

-- Pacote: quando a Kiara avisou a cliente sobre a renovação (para não mandar de novo)
alter table public.client_packages add column if not exists renewal_sent_at timestamptz;
