import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ??= "http://localhost"; process.env.SUPABASE_SERVICE_ROLE_KEY ??= "x";
process.env.WHATSAPP_ACCESS_TOKEN ??= "x"; process.env.WHATSAPP_APP_SECRET ??= "x"; process.env.WHATSAPP_VERIFY_TOKEN ??= "x";
const I = await import("./indicadores.js");

const item = (o: any) => ({ id: "i", appointment_id: null, service_id: "s1", product_id: null, professional_id: "p1", description: "Corte", quantity: 1,
  unit_price_cents: 10000, discount_cents: 0, commission_cents: 4000, client_package_item_id: null, sold_package_id: null, is_gift: false, product_use: false, ...o });
const D: any = {
  tz: "America/Sao_Paulo", settings: {},
  profissionais: [{ id: "p1", name: "Ana", active: true, commission_pct: 40 }, { id: "p2", name: "Bia", active: true, commission_pct: 50 }],
  servicos: [{ id: "s1", name: "Corte", duration_min: 60, price_cents: 10000 }],
  profServ: [{ professional_id: "p1", service_id: "s1", commission_pct: null, price_cents: null, duration_min: null }],
  produtos: [{ id: "pr", name: "Shampoo", cost_cents: 2000 }],
  comandas: [
    { id: "c1", client_id: "x", closed_at: "2026-12-02T15:00:00Z", payments: [{ method: "pix", amount_cents: 15000, installments: 1 }],
      comanda_items: [item({ appointment_id: "a1" }), item({ id: "i2", service_id: null, product_id: "pr", professional_id: null, unit_price_cents: 5000, commission_cents: 0 })] },
    // sessão de pacote: conta para o profissional, não para o faturamento do salão
    { id: "c2", client_id: "y", closed_at: "2026-12-03T15:00:00Z", payments: [], comanda_items: [item({ id: "i3", professional_id: "p2", unit_price_cents: 8000, commission_cents: 4000, client_package_item_id: "k" })] },
    { id: "c3", client_id: "y", closed_at: "2026-11-20T15:00:00Z", payments: [], comanda_items: [item({ id: "i4" })] },
  ],
  agendamentos: [
    { id: "a1", professional_id: "p1", service_id: "s1", status: "done", price_cents: 10000, ini: new Date("2026-12-02T13:00:00Z"), fim: new Date("2026-12-02T14:00:00Z") },
    { id: "a2", professional_id: "p1", service_id: "s1", status: "confirmed", price_cents: 10000, discount_cents: 1000, ini: new Date("2026-12-20T13:00:00Z"), fim: new Date("2026-12-20T14:00:00Z") },
    { id: "a3", professional_id: "p1", service_id: "s1", status: "cancelled", price_cents: 10000, ini: new Date("2026-12-21T13:00:00Z"), fim: new Date("2026-12-21T14:00:00Z") },
  ],
  faturadosAg: new Set(["a1"]),
  escalas: [1, 2, 3, 4, 5, 6].map((w) => ({ professional_id: "p1", weekday: w, start_time: "09:00", end_time: "18:00" })),
  bloqueios: [], lancamentos: [],
  metas: [{ id: "g", professional_id: "p1", month: "2026-12-01", target_cents: 50000, target_services: null, notes: null, status: "aceita", pro_comment: null, answered_at: null }],
  inicio: "2026-11-01",
};

test("metas do mês: realizado, a faturar e soma do salão", () => {
  const r = I.metasDoMes(D, "2026-12", null, "2026-12-08");
  const ana = r.profissionais.find((x: any) => x.professional_id === "p1")!;
  assert.equal(ana.realizado_cents, 10000);
  assert.equal(ana.comissao_cents, 4000);
  assert.equal(ana.previsto_cents, 9000);              // confirmado, com desconto; cancelado não conta; a1 já faturado
  assert.equal(ana.comissao_prevista_cents, 3600);
  assert.equal(ana.dias_trabalho_restantes, 20);       // 09 a 31/12 sem domingos
  const bia = r.profissionais.find((x: any) => x.professional_id === "p2")!;
  assert.equal(bia.realizado_cents, 8000);             // sessão de pacote conta para a profissional
  assert.equal(r.salao.meta_cents, 50000);
  assert.equal(r.salao.realizado_cents, 18000);
});

test("situação da meta conforme o modo", () => {
  assert.deepEqual(I.situacaoMeta(50000, 10000, 9000, 20, "ambos"), { base_cents: 19000, pct: 38, falta_cents: 31000, por_dia_cents: 1550, atingida: false });
  assert.equal(I.situacaoMeta(50000, 10000, 9000, 20, "realizado").falta_cents, 40000);
  assert.equal(I.situacaoMeta(5000, 10000, 0, 0, "realizado").atingida, true);
});

test("resumo do salão e do profissional", () => {
  const s = I.resumo(D, "2026-12-01", "2026-12-31");
  assert.equal(s.faturamento_cents, 15000);            // serviço + produto; sessão de pacote fora
  assert.equal(s.comandas, 2);
  assert.equal(s.atendimentos, 2);
  assert.equal(s.despesas_cents, 4000 + 4000 + 2000); // comissões + custo do produto
  const p = I.resumo(D, "2026-12-01", "2026-12-31", "p1");
  assert.equal(p.faturamento_cents, 10000);
  assert.equal(p.cancelados, 1);
});
