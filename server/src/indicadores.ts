// Indicadores do salão e do profissional (faturamento, ticket, atendimentos, ocupação) e metas do mês.
// Uma conta só, usada pela tela de Metas (painel e Área do Profissional) e pela Kiara,
// para a tela e a resposta da Kiara sempre baterem. As regras seguem o Gerencial do painel:
// - faturamento do salão = itens de comandas fechadas no período (sem sessão de pacote, que já entrou
//   na venda do pacote) menos o que foi pago com crédito antecipado (já entrou no depósito);
// - faturamento do profissional = serviços dele em comandas fechadas (sessão de pacote pelo valor rateado);
// - ocupação = minutos agendados ÷ minutos de escala (menos bloqueios), a partir do 1º agendamento real.
import { db } from "./db.js";
import { localToUtc, parseRange, utcToLocal } from "./time.js";

// ---------- datas (sempre "YYYY-MM-DD" no fuso do salão) ----------
export const somarDias = (d: string, n: number) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};
export const somarMeses = (ym: string, n: number) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
export const fimDoMes = (ym: string) => somarDias(somarMeses(ym, 1) + "-01", -1);
export const diasEntre = (de: string, ate: string) => {
  const out: string[] = [];
  for (let d = de; d <= ate; d = somarDias(d, 1)) out.push(d);
  return out;
};
const diaSemana = (d: string) => new Date(d + "T12:00:00Z").getUTCDay();
const diasNoMes = (d: string) => Number(fimDoMes(d.slice(0, 7)).slice(8));
export const hojeLocal = (tz: string) => utcToLocal(new Date(), tz).date;

// ---------- dados brutos ----------
export interface Item {
  id: string; appointment_id: string | null; service_id: string | null; product_id: string | null; professional_id: string | null;
  description: string | null; quantity: number; unit_price_cents: number; discount_cents: number; commission_cents: number | null;
  client_package_item_id: string | null; sold_package_id: string | null; is_gift: boolean; product_use: boolean;
}
export interface Comanda { id: string; client_id: string | null; closed_at: string; comanda_items: Item[]; payments: { method: string; amount_cents: number; installments: number }[] }
export interface Agendamento { id: string; professional_id: string; service_id: string; status: string; price_cents: number; discount_cents?: number | null; ini: Date; fim: Date; client_id?: string }
export interface Dados {
  tz: string;
  settings: Record<string, any>;
  profissionais: { id: string; name: string; active: boolean; commission_pct: number | null; user_id?: string | null }[];
  servicos: { id: string; name: string; duration_min: number; price_cents: number; category?: string | null }[];
  profServ: { professional_id: string; service_id: string; commission_pct: number | null; price_cents: number | null; duration_min: number | null }[];
  produtos: { id: string; name: string; cost_cents: number | null }[];
  comandas: Comanda[];        // fechadas, closed_at no intervalo carregado
  agendamentos: Agendamento[]; // que tocam o intervalo carregado
  faturadosAg: Set<string>;    // agendamentos que já têm item em comanda fechada (qualquer data)
  escalas: { professional_id: string; weekday: number; start_time: string; end_time: string; valid_from?: string | null; valid_until?: string | null }[];
  bloqueios: { professional_id: string; ini: Date; fim: Date }[];
  lancamentos: { kind: string; amount_cents: number; entry_date: string }[];
  metas: { id: string; professional_id: string; month: string; target_cents: number; target_services: number | null; notes: string | null; status: string; pro_comment: string | null; answered_at: string | null }[];
  inicio: string | null;       // 1º agendamento não cancelado (início do uso da agenda)
}

export const totalItem = (i: Item) => Math.round(Number(i.quantity) * i.unit_price_cents) - i.discount_cents;
const ehCredito = (i: Item) => /^cr[eé]dito antecipado/i.test(i.description || "");
const valorAg = (a: Agendamento) => Math.max(0, (a.price_cents || 0) - (a.discount_cents || 0));
const ABERTOS = ["scheduled", "confirmed", "checked_in", "in_service"];

// ---------- carregamento (service_role: sempre filtrar tenant_id) ----------
async function todos<T>(q: (de: number, ate: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  const out: T[] = [];
  for (let p = 0; p < 50; p++) {
    const { data, error } = await q(p * 1000, p * 1000 + 999);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export async function carregar(tenantId: string, tz: string, de: string, ate: string): Promise<Dados> {
  const ini = localToUtc(de, "00:00", tz).toISOString(), fim = localToUtc(somarDias(ate, 1), "00:00", tz).toISOString();
  const faixa = `[${ini},${fim})`;
  const [t, pr, sv, ps, pd, cm, ag, es, bl, ce, mt, pri] = await Promise.all([
    db.from("tenants").select("settings").eq("id", tenantId).single(),
    db.from("professionals").select("id, name, active, commission_pct, user_id").eq("tenant_id", tenantId),
    db.from("services").select("id, name, duration_min, price_cents, category").eq("tenant_id", tenantId),
    db.from("professional_services").select("professional_id, service_id, commission_pct, price_cents, duration_min").eq("tenant_id", tenantId),
    db.from("products").select("id, name, cost_cents").eq("tenant_id", tenantId),
    todos<any>((a, b) => db.from("comandas")
      .select("id, client_id, closed_at, comanda_items(id, appointment_id, service_id, product_id, professional_id, description, quantity, unit_price_cents, discount_cents, commission_cents, client_package_item_id, sold_package_id, is_gift, product_use), payments(method, amount_cents, installments)")
      .eq("tenant_id", tenantId).eq("status", "closed").gte("closed_at", ini).lt("closed_at", fim).order("closed_at").range(a, b)),
    todos<any>((a, b) => db.from("appointments").select("id, professional_id, service_id, client_id, status, price_cents, discount_cents, period")
      .eq("tenant_id", tenantId).overlaps("period", faixa).order("id").range(a, b)),
    db.from("work_schedules").select("*").eq("tenant_id", tenantId),
    db.from("blocks").select("professional_id, period").eq("tenant_id", tenantId).overlaps("period", faixa),
    db.from("cash_entries").select("kind, amount_cents, entry_date").eq("tenant_id", tenantId).gte("entry_date", de).lte("entry_date", ate),
    db.from("goals").select("id, professional_id, month, target_cents, target_services, notes, status, pro_comment, answered_at").eq("tenant_id", tenantId)
      .gte("month", de.slice(0, 7) + "-01").lte("month", ate),
    db.from("appointments").select("period").eq("tenant_id", tenantId).neq("status", "cancelled").order("period").limit(1),
  ]);
  for (const r of [t, pr, sv, ps, pd, es, bl]) if ((r as any).error) throw (r as any).error;
  const agendamentos: Agendamento[] = ag.map((a: any) => { const p = parseRange(a.period); return { ...a, ini: p.start, fim: p.end }; });
  // agendamentos já atendidos cuja comanda foi fechada (para não contar como "a faturar")
  const faturadosAg = new Set<string>();
  for (const c of cm) for (const i of c.comanda_items || []) if (i.appointment_id) faturadosAg.add(i.appointment_id);
  const feitos = agendamentos.filter((a) => a.status === "done" && !faturadosAg.has(a.id)).map((a) => a.id);
  for (let k = 0; k < feitos.length; k += 200) {
    const r = await db.from("comanda_items").select("appointment_id, comandas!inner(status)").eq("tenant_id", tenantId)
      .in("appointment_id", feitos.slice(k, k + 200)).eq("comandas.status", "closed");
    if (!r.error) for (const x of r.data as any[]) faturadosAg.add(x.appointment_id);
  }
  return {
    tz, settings: (t.data as any)?.settings ?? {},
    profissionais: pr.data as any, servicos: sv.data as any, profServ: ps.data as any, produtos: pd.data as any,
    comandas: cm, agendamentos, faturadosAg,
    escalas: es.data as any,
    bloqueios: (bl.data as any[]).map((b) => { const p = parseRange(b.period); return { professional_id: b.professional_id, ini: p.start, fim: p.end }; }),
    lancamentos: ce.error ? [] : (ce.data as any),
    metas: mt.error ? [] : (mt.data as any),
    inicio: pri.error || !pri.data?.length ? null : utcToLocal(parseRange((pri.data[0] as any).period).start, tz).date,
  };
}

// ---------- indicadores de um período ----------
export interface Resumo {
  de: string; ate: string; escopo: string;
  faturamento_cents: number; comandas: number; ticket_medio_cents: number; atendimentos: number;
  ticket_por_atendimento_cents: number; comissoes_cents: number;
  despesas_cents?: number; resultado_cents?: number; produtos_cents?: number; servicos_cents?: number;
  agendamentos: number; concluidos: number; cancelados: number; faltas: number;
  ocupacao_pct: number | null; clientes_atendidas: number;
}

export function resumo(D: Dados, de: string, ate: string, profId: string | null = null): Resumo {
  const tz = D.tz, dia = (iso: string) => utcToLocal(new Date(iso), tz).date;
  const coms = D.comandas.filter((c) => { const d = dia(c.closed_at); return d >= de && d <= ate; });
  let fat = 0, nCom = 0, atend = 0, comis = 0, prod = 0, serv = 0, custo = 0, taxa = 0;
  const clientes = new Set<string>();
  const taxas = D.settings.taxas_cartao || {};
  for (const c of coms) {
    let tem = false;
    for (const i of c.comanda_items || []) {
      const v = totalItem(i);
      if (profId) {
        if (i.professional_id !== profId || !i.service_id || i.product_id) continue;
        fat += v; atend += Number(i.quantity) || 1; comis += i.commission_cents || 0; tem = true;
        continue;
      }
      if (i.service_id) atend += Number(i.quantity) || 1;
      comis += i.commission_cents || 0;
      if (i.product_id) { custo += Math.round(Number(i.quantity) * (D.produtos.find((p) => p.id === i.product_id)?.cost_cents || 0)); }
      if (i.client_package_item_id) continue; // sessão de pacote: já faturou na venda
      fat += v;
      if (i.product_id) prod += v; else if (i.service_id && !i.sold_package_id) serv += v;
    }
    if (!profId) {
      tem = true;
      for (const g of c.payments || []) {
        if (g.method === "prepaid") fat -= g.amount_cents;
        if (g.method === "debit" || g.method === "credit") {
          const pct = Number(taxas[g.method === "credit" && g.installments > 1 ? "credit_parc" : g.method] || 0);
          taxa += Math.round(g.amount_cents * pct / 100);
        }
      }
    }
    if (tem) { nCom++; if (c.client_id) clientes.add(c.client_id); }
  }
  const ini = localToUtc(de, "00:00", tz), fim = localToUtc(somarDias(ate, 1), "00:00", tz);
  const ags = D.agendamentos.filter((a) => a.ini >= ini && a.ini < fim && (!profId || a.professional_id === profId));
  const out: Resumo = {
    de, ate, escopo: profId ? (D.profissionais.find((p) => p.id === profId)?.name || "profissional") : "salão",
    faturamento_cents: fat, comandas: nCom, ticket_medio_cents: nCom ? Math.round(fat / nCom) : 0, atendimentos: atend,
    ticket_por_atendimento_cents: atend ? Math.round(fat / atend) : 0, comissoes_cents: comis,
    agendamentos: ags.length, concluidos: ags.filter((a) => a.status === "done").length,
    cancelados: ags.filter((a) => a.status === "cancelled").length, faltas: ags.filter((a) => a.status === "no_show").length,
    ocupacao_pct: ocupacao(D, de, ate, profId), clientes_atendidas: clientes.size,
  };
  if (!profId) {
    // despesas como no Caixa: comissões, custo dos produtos, taxa de cartão, lançamentos e sede (rateio diário)
    const ce = D.lancamentos.filter((e) => e.entry_date >= de && e.entry_date <= ate && ["cleaning", "expense"].includes(e.kind)) // vale (advance) já está nas comissões
      .reduce((t, e) => t + e.amount_cents, 0);
    const sedeL = Array.isArray(D.settings.caixa_sede) ? D.settings.caixa_sede
      : (D.settings.projecao?.prem?.estrutura ?? D.settings.projecao?.estrutura) ? [{ mensal_cents: Math.round(Number(D.settings.projecao.prem?.estrutura ?? D.settings.projecao.estrutura) * 100) }] : [];
    const mensal = sedeL.reduce((t: number, x: any) => t + (x.mensal_cents || 0), 0);
    const sede = mensal ? diasEntre(de, ate).reduce((t, d) => t + Math.round(mensal / diasNoMes(d)), 0) : 0;
    out.despesas_cents = comis + custo + taxa + ce + sede;
    out.resultado_cents = fat - out.despesas_cents;
    out.produtos_cents = prod; out.servicos_cents = serv;
  }
  return out;
}

/** Ocupação (0–100) de um profissional ou do salão; null se não há escala ou a agenda ainda não começou. */
export function ocupacao(D: Dados, de: string, ate: string, profId: string | null): number | null {
  if (!D.inicio) return null;
  const profs = D.profissionais.filter((p) => (profId ? p.id === profId : p.active));
  let trab = 0, ocup = 0;
  const sobre = (a1: number, a2: number, b1: number, b2: number) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
  const hm = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
  for (const d of diasEntre(de, ate)) {
    if (d < D.inicio) continue;
    const d0 = localToUtc(d, "00:00", D.tz).getTime(), wd = diaSemana(d);
    for (const p of profs) {
      for (const s of D.escalas.filter((x) => x.professional_id === p.id && x.weekday === wd
        && (!x.valid_from || x.valid_from <= d) && (!x.valid_until || x.valid_until >= d))) {
        const t1 = d0 + hm(s.start_time) * 60000, t2 = d0 + hm(s.end_time) * 60000;
        let t = t2 - t1;
        for (const b of D.bloqueios.filter((x) => x.professional_id === p.id)) t -= sobre(t1, t2, b.ini.getTime(), b.fim.getTime());
        t = Math.max(0, t);
        let o = 0;
        for (const a of D.agendamentos.filter((x) => x.professional_id === p.id && !["cancelled", "no_show"].includes(x.status))) o += sobre(t1, t2, a.ini.getTime(), a.fim.getTime());
        trab += t; ocup += Math.min(o, t);
      }
    }
  }
  return trab ? Math.round(ocup / trab * 1000) / 10 : null;
}

/** Dias (de..ate) em que o profissional (ou alguém do salão) tem escala. */
function diasDeTrabalho(D: Dados, de: string, ate: string, profIds: string[]): string[] {
  return diasEntre(de, ate).filter((d) => D.escalas.some((s) => profIds.includes(s.professional_id) && s.weekday === diaSemana(d)
    && (!s.valid_from || s.valid_from <= d) && (!s.valid_until || s.valid_until >= d)));
}

// ---------- rankings ----------
export function ranking(D: Dados, de: string, ate: string, tipo: "servicos" | "produtos" | "profissionais" | "clientes", profId: string | null = null, limite = 10) {
  const dia = (iso: string) => utcToLocal(new Date(iso), D.tz).date;
  const m: Record<string, { nome: string; qtd: number; valor_cents: number }> = {};
  const soma = (k: string, nome: string, q: number, v: number) => { const x = m[k] || (m[k] = { nome, qtd: 0, valor_cents: 0 }); x.qtd += q; x.valor_cents += v; };
  for (const c of D.comandas) {
    const d = dia(c.closed_at); if (d < de || d > ate) continue;
    for (const i of c.comanda_items || []) {
      if (profId && i.professional_id !== profId) continue;
      const v = totalItem(i), q = Number(i.quantity) || 1;
      if (tipo === "servicos" && i.service_id) soma(i.service_id, D.servicos.find((s) => s.id === i.service_id)?.name || i.description || "Serviço", q, v);
      if (tipo === "produtos" && i.product_id && !i.product_use) soma(i.product_id, D.produtos.find((p) => p.id === i.product_id)?.name || i.description || "Produto", q, v);
      if (tipo === "profissionais" && i.service_id && i.professional_id) soma(i.professional_id, D.profissionais.find((p) => p.id === i.professional_id)?.name || "Profissional", q, v);
      if (tipo === "clientes" && c.client_id && !i.sold_package_id && !ehCredito(i)) soma(c.client_id, c.client_id, i.service_id ? q : 0, v);
    }
  }
  return Object.values(m).sort((a, b) => b.valor_cents - a.valor_cents).slice(0, limite);
}

// ---------- metas do mês ----------
export type Modo = "realizado" | "ambos" | "agendado";

/** % de comissão do profissional no serviço (o do serviço, senão o padrão dele). */
function pctComissao(D: Dados, profId: string, servId: string) {
  const ps = D.profServ.find((x) => x.professional_id === profId && x.service_id === servId);
  return Number(ps?.commission_pct ?? D.profissionais.find((p) => p.id === profId)?.commission_pct ?? 0);
}

export interface MetaProf {
  professional_id: string; nome: string; ativo: boolean;
  meta: { id: string; target_cents: number; target_services: number | null; notes: string | null; status: string; pro_comment: string | null; answered_at: string | null } | null;
  realizado_cents: number; comissao_cents: number; atendimentos: number;
  previsto_cents: number; comissao_prevista_cents: number; agendados: number;
  dias: { dia: string; realizado_cents: number; previsto_cents: number }[];
  dias_trabalho_restantes: number;
}

/**
 * Metas de um mês. D precisa cobrir o mês inteiro. profIds = null → todos (administrador).
 * Realizado = serviços em comandas fechadas no mês; a faturar = agendamentos do mês ainda não faturados
 * (agendados, confirmados, em atendimento ou concluídos com a comanda ainda aberta).
 */
export function metasDoMes(D: Dados, ym: string, profIds: string[] | null, hoje: string) {
  const de = ym + "-01", ate = fimDoMes(ym);
  const dia = (iso: string) => utcToLocal(new Date(iso), D.tz).date;
  const ini = localToUtc(de, "00:00", D.tz), fim = localToUtc(somarDias(ate, 1), "00:00", D.tz);
  const ids = new Set<string>();
  for (const p of D.profissionais) if (p.active && (!profIds || profIds.includes(p.id))) ids.add(p.id);
  for (const g of D.metas) if (g.month.slice(0, 7) === ym && (!profIds || profIds.includes(g.professional_id))) ids.add(g.professional_id);
  // administrador: entra também quem faturou no mês, mesmo inativo (o total do salão não pode perder ninguém)
  if (!profIds) for (const c of D.comandas) { const d = dia(c.closed_at); if (d >= de && d <= ate) for (const i of c.comanda_items || []) if (i.professional_id && i.service_id) ids.add(i.professional_id); }
  const P: Record<string, MetaProf> = {};
  for (const id of ids) {
    const p = D.profissionais.find((x) => x.id === id);
    if (!p) continue;
    const g = D.metas.find((x) => x.professional_id === id && x.month.slice(0, 7) === ym) || null;
    const restDe = hoje >= de ? somarDias(hoje, 1) : de;
    P[id] = { professional_id: id, nome: p.name, ativo: p.active, meta: g && { id: g.id, target_cents: g.target_cents, target_services: g.target_services, notes: g.notes, status: g.status, pro_comment: g.pro_comment, answered_at: g.answered_at },
      realizado_cents: 0, comissao_cents: 0, atendimentos: 0, previsto_cents: 0, comissao_prevista_cents: 0, agendados: 0, dias: [],
      dias_trabalho_restantes: hoje > ate ? 0 : diasDeTrabalho(D, restDe, ate, [id]).length };
  }
  const porDia = (x: MetaProf, d: string) => { let r = x.dias.find((y) => y.dia === d); if (!r) x.dias.push(r = { dia: d, realizado_cents: 0, previsto_cents: 0 }); return r; };
  for (const c of D.comandas) {
    const d = dia(c.closed_at); if (d < de || d > ate) continue;
    for (const i of c.comanda_items || []) {
      const x = i.professional_id ? P[i.professional_id] : null;
      if (!x || !i.service_id || i.product_id) continue;
      const v = totalItem(i);
      x.realizado_cents += v; x.comissao_cents += i.commission_cents || 0; x.atendimentos += Number(i.quantity) || 1;
      porDia(x, d).realizado_cents += v;
    }
  }
  for (const a of D.agendamentos) {
    const x = P[a.professional_id];
    if (!x || a.ini < ini || a.ini >= fim || D.faturadosAg.has(a.id)) continue;
    if (!(ABERTOS.includes(a.status) || a.status === "done")) continue;
    const v = valorAg(a);
    x.previsto_cents += v; x.agendados++;
    x.comissao_prevista_cents += Math.round(v * pctComissao(D, a.professional_id, a.service_id) / 100);
    porDia(x, utcToLocal(a.ini, D.tz).date).previsto_cents += v;
  }
  const lista = Object.values(P).map((x) => ({ ...x, dias: x.dias.sort((a, b) => (a.dia < b.dia ? -1 : 1)) }))
    .sort((a, b) => (b.meta?.target_cents || 0) - (a.meta?.target_cents || 0) || a.nome.localeCompare(b.nome));
  const s = (k: keyof MetaProf) => lista.reduce((t, x) => t + (x[k] as number), 0);
  const diasSalao: Record<string, { dia: string; realizado_cents: number; previsto_cents: number }> = {};
  for (const x of lista) for (const d of x.dias) { const y = diasSalao[d.dia] || (diasSalao[d.dia] = { dia: d.dia, realizado_cents: 0, previsto_cents: 0 }); y.realizado_cents += d.realizado_cents; y.previsto_cents += d.previsto_cents; }
  const restDe = hoje >= de ? somarDias(hoje, 1) : de;
  return {
    mes: ym, hoje,
    profissionais: lista,
    salao: {
      meta_cents: lista.reduce((t, x) => t + (x.meta?.target_cents || 0), 0),
      meta_atendimentos: lista.reduce((t, x) => t + (x.meta?.target_services || 0), 0),
      com_meta: lista.filter((x) => x.meta).length,
      realizado_cents: s("realizado_cents"), comissao_cents: s("comissao_cents"), atendimentos: s("atendimentos"),
      previsto_cents: s("previsto_cents"), comissao_prevista_cents: s("comissao_prevista_cents"), agendados: s("agendados"),
      dias: Object.values(diasSalao).sort((a, b) => (a.dia < b.dia ? -1 : 1)),
      dias_trabalho_restantes: hoje > ate ? 0 : diasDeTrabalho(D, restDe, ate, lista.map((x) => x.professional_id)).length,
    },
  };
}

/** Quanto falta e o ritmo necessário, conforme o que se considera atingido. */
export function situacaoMeta(meta: number, realizado: number, previsto: number, diasRest: number, modo: Modo) {
  const base = modo === "realizado" ? realizado : modo === "agendado" ? previsto : realizado + previsto;
  const falta = Math.max(0, meta - base);
  return { base_cents: base, pct: meta ? Math.round(base / meta * 1000) / 10 : null, falta_cents: falta,
    por_dia_cents: diasRest ? Math.round(falta / diasRest) : null, atingida: meta > 0 && base >= meta };
}

/**
 * Serviços que mais rendem para o profissional: últimos 90 dias (feitos) e o catálogo dele.
 * "Rende" = comissão por hora de cadeira, que é o que o profissional leva para casa pelo tempo gasto.
 */
export function servicosRentaveis(D: Dados, profId: string, de: string, ate: string) {
  const dia = (iso: string) => utcToLocal(new Date(iso), D.tz).date;
  const dur = (sid: string) => D.profServ.find((x) => x.professional_id === profId && x.service_id === sid)?.duration_min
    ?? D.servicos.find((s) => s.id === sid)?.duration_min ?? 60;
  const m: Record<string, { service_id: string; nome: string; qtd: number; valor_cents: number; comissao_cents: number; minutos: number }> = {};
  for (const c of D.comandas) {
    const d = dia(c.closed_at); if (d < de || d > ate) continue;
    for (const i of c.comanda_items || []) {
      if (i.professional_id !== profId || !i.service_id || i.product_id) continue;
      const q = Number(i.quantity) || 1;
      const x = m[i.service_id] || (m[i.service_id] = { service_id: i.service_id, nome: D.servicos.find((s) => s.id === i.service_id)?.name || i.description || "Serviço", qtd: 0, valor_cents: 0, comissao_cents: 0, minutos: 0 });
      x.qtd += q; x.valor_cents += totalItem(i); x.comissao_cents += i.commission_cents || 0; x.minutos += q * dur(i.service_id);
    }
  }
  const feitos = Object.values(m).map((x) => ({ ...x,
    valor_hora_cents: x.minutos ? Math.round(x.valor_cents / x.minutos * 60) : 0,
    comissao_hora_cents: x.minutos ? Math.round(x.comissao_cents / x.minutos * 60) : 0 }))
    .sort((a, b) => b.comissao_hora_cents - a.comissao_hora_cents || b.valor_cents - a.valor_cents);
  const catalogo = D.profServ.filter((x) => x.professional_id === profId).map((x) => {
    const s = D.servicos.find((y) => y.id === x.service_id); if (!s) return null;
    const preco = x.price_cents ?? s.price_cents, min = x.duration_min ?? s.duration_min, pct = pctComissao(D, profId, s.id);
    return { service_id: s.id, nome: s.name, preco_cents: preco, minutos: min, comissao_pct: pct,
      valor_hora_cents: min ? Math.round(preco / min * 60) : 0, comissao_hora_cents: min ? Math.round(preco * pct / 100 / min * 60) : 0,
      feitos_90d: m[s.id]?.qtd || 0 };
  }).filter(Boolean).sort((a: any, b: any) => b.comissao_hora_cents - a.comissao_hora_cents || b.valor_hora_cents - a.valor_hora_cents);
  return { de, ate, feitos, catalogo };
}

/** Histórico de meses: realizado × meta (D precisa cobrir os meses). */
export function historico(D: Dados, ymFinal: string, n: number, profIds: string[] | null, hoje: string) {
  const out = [];
  for (let k = n - 1; k >= 0; k--) {
    const ym = somarMeses(ymFinal, -k), r = metasDoMes(D, ym, profIds, hoje);
    const lista = r.profissionais;
    out.push({ mes: ym, meta_cents: lista.reduce((t, x) => t + (x.meta?.target_cents || 0), 0),
      realizado_cents: lista.reduce((t, x) => t + x.realizado_cents, 0), previsto_cents: lista.reduce((t, x) => t + x.previsto_cents, 0) });
  }
  return out;
}
