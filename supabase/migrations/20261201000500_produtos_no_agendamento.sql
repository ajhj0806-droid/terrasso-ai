-- Produtos lançados no agendamento antes de existir comanda (Airton: "para lançar produto não é preciso uma comanda").
-- Ficam guardados no próprio agendamento e entram na comanda quando ela é aberta com este serviço.
-- Cada item: {"product_id": uuid, "quantity": 0.2, "unit_price_cents": 8990, "product_use": true, "description": "..."}
-- Pode rodar de novo sem problema.
alter table public.appointments add column if not exists planned_products jsonb not null default '[]'::jsonb;
