-- Produto: conteúdo da embalagem em número + unidade de medida, e se pode ser vendido fracionado.
-- No "produto usado" a recepção digita a quantidade na unidade (ex.: 100 ml de um frasco de 500 ml);
-- o sistema grava a fração do frasco (0,2), que é o que baixa do estoque e multiplica o preço.
-- Pode rodar de novo sem problema.
alter table public.products add column if not exists content text;            -- texto (já existia: "500 ml")
alter table public.products add column if not exists content_qty numeric(12,3) check (content_qty is null or content_qty > 0);
alter table public.products add column if not exists unit text;                -- ml, l, g, kg, un
alter table public.products add column if not exists sell_fractional boolean not null default false;

-- aproveita o que já estava escrito em "conteúdo" ou no nome (ex.: "Shampoo 300 ml")
update public.products p
   set content_qty = replace(m[1], ',', '.')::numeric,
       unit = case lower(m[2]) when 'lt' then 'l' else lower(m[2]) end
  from (select id, regexp_match(coalesce(nullif(content, ''), name || ' ' || coalesce(description, '')), '(\d+(?:[.,]\d+)?)\s*(ml|lt|l|kg|g)\b', 'i') as m
          from public.products) x
 where x.id = p.id and p.content_qty is null and x.m is not null;
