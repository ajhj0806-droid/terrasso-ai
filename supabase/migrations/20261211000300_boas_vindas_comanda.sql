-- Boas-vindas da Kiara ao abrir a comanda: marca quando a mensagem foi enviada
-- (uma vez por cliente por dia). Ligada em Perfil de IA (settings.boas_vindas).
alter table public.comandas add column if not exists welcome_sent_at timestamptz;
