-- Conteúdo do frasco/embalagem do produto (ex.: "500 ml", "1 L", "250 g").
-- Aparece na busca de produto da comanda e do popup da agenda (coluna do produto usado).
alter table public.products add column if not exists content text;
comment on column public.products.content is 'Conteúdo da embalagem, texto livre: 500 ml, 1 L, 250 g';
