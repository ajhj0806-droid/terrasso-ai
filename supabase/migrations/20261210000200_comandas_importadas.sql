-- Comandas do sistema anterior (importadas por planilha): só histórico.
-- Não criam comanda, pagamento, comissão nem dívida; aparecem no Dashboard da cliente.
-- Pode rodar mais de uma vez.
create table if not exists public.legacy_comanda_items (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references public.tenants(id) on delete cascade,
  number             text not null,                 -- número da comanda no sistema anterior
  comanda_date       date,
  item               text not null,
  service_id         uuid references public.services(id) on delete set null,
  product_id         uuid references public.products(id) on delete set null,
  client_name        text,
  client_id          uuid references public.clients(id) on delete set null,
  professional_name  text,
  professional_id    uuid references public.professionals(id) on delete set null,
  value_cents        bigint not null default 0,
  imported_at        timestamptz not null default now(),
  imported_by        uuid references auth.users(id) on delete set null
);
create index if not exists legacy_comanda_items_num on public.legacy_comanda_items (tenant_id, number);
create index if not exists legacy_comanda_items_client on public.legacy_comanda_items (client_id, comanda_date);

alter table public.legacy_comanda_items enable row level security;
drop policy if exists legacy_comanda_items_read on public.legacy_comanda_items;
create policy legacy_comanda_items_read on public.legacy_comanda_items for select to authenticated
  using (private.is_desk(tenant_id));
drop policy if exists legacy_comanda_items_write on public.legacy_comanda_items;
create policy legacy_comanda_items_write on public.legacy_comanda_items for all to authenticated
  using (private.is_admin(tenant_id)) with check (private.is_admin(tenant_id));
grant select, insert, update, delete on public.legacy_comanda_items to authenticated;
