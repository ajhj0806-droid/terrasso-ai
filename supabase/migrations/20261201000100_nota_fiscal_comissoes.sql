-- Nota fiscal do profissional no acerto de comissões (termo de acerto).
-- Um registro por profissional e período do acerto: número da NF, data, valor, "não emitiu NF",
-- observação e o arquivo anexado (PDF, imagem/print ou XML) guardado no Storage, pasta privada.
-- Só o administrador (owner/manager) vê e altera. Idempotente: pode rodar mais de uma vez.

create table if not exists public.commission_invoices (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references public.tenants(id) on delete cascade,
  professional_id  uuid not null references public.professionals(id) on delete cascade,
  period_start     date not null,
  period_end       date not null,
  status           text not null default 'emitida' check (status in ('emitida', 'nao_emitida')),
  invoice_number   text,
  issued_on        date,
  amount_cents     integer check (amount_cents is null or amount_cents >= 0),
  notes            text,
  file_path        text,          -- caminho no bucket notas-fiscais: <tenant>/<profissional>/<arquivo>
  file_name        text,          -- nome original do arquivo enviado
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  updated_by       uuid references auth.users(id),
  updated_name     text,
  unique (tenant_id, professional_id, period_start, period_end)
);
create index if not exists commission_invoices_prof_idx on public.commission_invoices (tenant_id, professional_id, period_end desc);
alter table public.commission_invoices enable row level security;

drop policy if exists commission_invoices_admin on public.commission_invoices;
create policy commission_invoices_admin on public.commission_invoices for all
  using (private.is_admin(tenant_id)) with check (private.is_admin(tenant_id));
grant select, insert, update, delete on public.commission_invoices to authenticated;
revoke all on public.commission_invoices from anon;

-- Arquivos das notas: bucket privado (só abre com link temporário), até 10 MB
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('notas-fiscais', 'notas-fiscais', false, 10485760,
        array['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'application/xml', 'text/xml'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- A primeira pasta do caminho é o salão; só o administrador desse salão lê, envia e apaga
drop policy if exists notas_fiscais_admin_select on storage.objects;
drop policy if exists notas_fiscais_admin_insert on storage.objects;
drop policy if exists notas_fiscais_admin_update on storage.objects;
drop policy if exists notas_fiscais_admin_delete on storage.objects;
create policy notas_fiscais_admin_select on storage.objects for select to authenticated using (
  bucket_id = 'notas-fiscais' and exists (select 1 from public.tenants t where t.id::text = (storage.foldername(name))[1] and private.is_admin(t.id)));
create policy notas_fiscais_admin_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'notas-fiscais' and exists (select 1 from public.tenants t where t.id::text = (storage.foldername(name))[1] and private.is_admin(t.id)));
create policy notas_fiscais_admin_update on storage.objects for update to authenticated using (
  bucket_id = 'notas-fiscais' and exists (select 1 from public.tenants t where t.id::text = (storage.foldername(name))[1] and private.is_admin(t.id)));
create policy notas_fiscais_admin_delete on storage.objects for delete to authenticated using (
  bucket_id = 'notas-fiscais' and exists (select 1 from public.tenants t where t.id::text = (storage.foldername(name))[1] and private.is_admin(t.id)));
