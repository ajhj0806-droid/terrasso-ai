-- Cliente nova marcada na agenda sem WhatsApp: fica cadastrada só com o nome.
-- O índice único (tenant_id, phone_e164) continua valendo para quem tem WhatsApp (vários vazios são permitidos).
-- Lembrete, pesquisa de avaliação, renovação de pacote e boas-vindas pulam quem não tem WhatsApp.
alter table public.clients alter column phone_e164 drop not null;
