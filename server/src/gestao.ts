// Metas e "Kiara da gestão": rotas do painel e da Área do Profissional (login da equipe).
// Administrador vê o salão e todos os profissionais; profissional vê só os próprios números.
import Anthropic from "@anthropic-ai/sdk";
import { db } from "./db.js";
import { config } from "./config.js";
import { HttpError } from "./staff.js";
import {
  carregar, metasDoMes, historico, servicosRentaveis, resumo, ranking, situacaoMeta,
  somarDias, somarMeses, fimDoMes, hojeLocal, diasEntre, type Dados,
} from "./indicadores.js";

interface Quem { userId: string; tenantId: string; tz: string; salao: string; admin: boolean; profIds: string[]; nome: string }

async function quem(authHeader: string | undefined): Promise<Quem> {
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) throw new HttpError(401, "Faça login de novo.");
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "Sessão expirada. Faça login de novo.");
  const uid = data.user.id;
  const { data: st } = await db.from("staff_members").select("tenant_id, role, full_name, tenants(name, timezone)")
    .eq("user_id", uid).eq("active", true).limit(1).maybeSingle();
  const s: any = st;
  if (!s) throw new HttpError(403, "Sem acesso a este salão.");
  const { data: pr } = await db.from("professionals").select("id, name").eq("tenant_id", s.tenant_id).eq("user_id", uid).eq("active", true);
  const admin = ["owner", "manager"].includes(s.role);
  const profIds = (pr ?? []).map((p: any) => p.id);
  if (!admin && !profIds.length) throw new HttpError(403, "Seu login não está ligado a um profissional.");
  return { userId: uid, tenantId: s.tenant_id, tz: s.tenants?.timezone || "America/Sao_Paulo", salao: s.tenants?.name || "salão",
    admin, profIds, nome: (pr as any)?.[0]?.name || s.full_name || "" };
}

const ymOk = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}$/.test(v) ? v : null);
const dataOk = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

/** GET /api/metas?mes=YYYY-MM[&prof=<id>]: metas do mês, histórico de 6 meses e serviços mais rentáveis. */
export async function metasApi(authHeader: string | undefined, params: URLSearchParams) {
  const q = await quem(authHeader);
  const hoje = hojeLocal(q.tz);
  const ym = ymOk(params.get("mes")) ?? hoje.slice(0, 7);
  let prof = params.get("prof");
  if (!q.admin) prof = q.profIds[0];
  const escopo = q.admin && !prof ? null : [prof!];
  const fimJanela = hoje < ym + "-01" ? hoje : (hoje > fimDoMes(ym) ? fimDoMes(ym) : hoje);
  const de90 = somarDias(fimJanela, -89), deHist = somarMeses(ym, -5) + "-01";
  const D = await carregar(q.tenantId, q.tz, de90 < deHist ? de90 : deHist, fimDoMes(ym));
  if (escopo && !D.profissionais.some((p) => p.id === escopo[0])) throw new HttpError(404, "Profissional não encontrado.");
  const metas = metasDoMes(D, ym, escopo, hoje);
  // média do realizado nos 3 meses anteriores (base para sugerir a meta)
  const ant = [1, 2, 3].map((k) => metasDoMes(D, somarMeses(ym, -k), escopo, hoje).profissionais);
  for (const x of metas.profissionais as any[]) {
    x.media3_cents = Math.round(ant.reduce((t, l) => t + (l.find((y) => y.professional_id === x.professional_id)?.realizado_cents || 0), 0) / 3);
  }
  return {
    papel: q.admin ? "admin" : "profissional", salao: q.salao, hoje, mes: ym,
    metas, historico: historico(D, ym, 6, escopo, hoje),
    rentaveis: escopo ? servicosRentaveis(D, escopo[0], de90, fimJanela) : null,
    resumo: resumo(D, ym + "-01", fimDoMes(ym) < hoje ? fimDoMes(ym) : hoje, escopo ? escopo[0] : null),
  };
}

// ---------- Kiara da gestão ----------
const client = new Anthropic();
type Msg = Anthropic.Beta.Messages.BetaMessageParam;
const nullable = (t: string) => ({ type: [t, "null"] });

const toolDefs: Anthropic.Beta.Messages.BetaTool[] = [
  {
    name: "indicadores",
    description: "Faturamento, ticket médio, atendimentos, comandas, comissões, agendamentos, cancelamentos, faltas e ocupação de um período (datas locais, inclusivas). Para o salão (profissional_id null, só administrador) também despesas e resultado. Já devolve a comparação com o período anterior de mesmo tamanho e com o mesmo período do ano anterior.",
    input_schema: { type: "object", properties: { de: { type: "string", description: "YYYY-MM-DD" }, ate: { type: "string", description: "YYYY-MM-DD" }, profissional_id: nullable("string") }, required: ["de", "ate", "profissional_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "metas",
    description: "Metas do mês: meta, realizado (comandas fechadas), a faturar (agendado), projeção, percentuais, quanto falta e quanto precisa por dia de trabalho restante. Do salão (soma) e de cada profissional.",
    input_schema: { type: "object", properties: { mes: { type: "string", description: "YYYY-MM" } }, required: ["mes"], additionalProperties: false },
    strict: true,
  },
  {
    name: "ranking",
    description: "O que mais vendeu num período: servicos, produtos, profissionais ou clientes (os dois últimos só administrador). Valor e quantidade.",
    input_schema: { type: "object", properties: { de: { type: "string" }, ate: { type: "string" }, tipo: { type: "string", enum: ["servicos", "produtos", "profissionais", "clientes"] }, profissional_id: nullable("string") }, required: ["de", "ate", "tipo", "profissional_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "servicos_rentaveis",
    description: "Serviços que mais rendem para um profissional (comissão e faturamento por hora de cadeira) nos últimos 90 dias, e o catálogo dele ordenado pelo potencial por hora. Use para dizer onde concentrar esforço.",
    input_schema: { type: "object", properties: { profissional_id: nullable("string") }, required: ["profissional_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "listar_profissionais",
    description: "Lista os profissionais do salão com id (só administrador).",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];

const reais = (c: number) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
/** Valores em centavos viram texto em reais para a IA não errar a vírgula. */
function legivel(x: any): any {
  if (Array.isArray(x)) return x.map(legivel);
  if (x && typeof x === "object") {
    const o: any = {};
    for (const [k, v] of Object.entries(x)) {
      if (k.endsWith("_cents") && typeof v === "number") o[k.replace(/_cents$/, "")] = reais(v);
      else o[k] = legivel(v);
    }
    return o;
  }
  return x;
}

async function rodar(q: Quem, nome: string, inp: any, cache: Map<string, Dados>) {
  const hoje = hojeLocal(q.tz);
  const dados = async (de: string, ate: string) => {
    const k = de + ate;
    if (!cache.has(k)) cache.set(k, await carregar(q.tenantId, q.tz, de, ate));
    return cache.get(k)!;
  };
  // profissional: sempre os próprios números
  const profDe = (id: unknown) => {
    if (!q.admin) return q.profIds[0];
    return typeof id === "string" && id ? id : null;
  };
  if (nome === "listar_profissionais") {
    if (!q.admin) return { ok: false, erro: "só o administrador vê a equipe" };
    const { data } = await db.from("professionals").select("id, name, active").eq("tenant_id", q.tenantId).order("name");
    return { ok: true, profissionais: data };
  }
  if (nome === "indicadores") {
    const de = dataOk(inp.de), ate = dataOk(inp.ate);
    if (!de || !ate || ate < de) return { ok: false, erro: "datas inválidas" };
    const n = diasEntre(de, ate).length;
    if (n > 400) return { ok: false, erro: "período longo demais (máx. 400 dias)" };
    const prof = profDe(inp.profissional_id);
    const yy = (d: string) => String(Number(d.slice(0, 4)) - 1) + d.slice(4);
    const ant = [somarDias(de, -n), somarDias(de, -1)], ano = [yy(de), yy(ate).endsWith("02-29") ? yy(ate).replace("02-29", "02-28") : yy(ate)];
    const [A, B, C] = await Promise.all([dados(de, ate), dados(ant[0], ant[1]), dados(ano[0], ano[1])]);
    return { ok: true, hoje, atual: resumo(A, de, ate, prof), periodo_anterior: resumo(B, ant[0], ant[1], prof), mesmo_periodo_ano_anterior: resumo(C, ano[0], ano[1], prof),
      obs: ate >= hoje ? "o período inclui hoje ou dias futuros: os números são parciais" : undefined };
  }
  if (nome === "metas") {
    const ym = ymOk(inp.mes); if (!ym) return { ok: false, erro: "mês inválido" };
    const D = await dados(ym + "-01", fimDoMes(ym));
    const r = metasDoMes(D, ym, q.admin ? null : q.profIds, hoje);
    const sit = (meta: number, re: number, pv: number, dr: number) => meta ? {
      so_realizado: situacaoMeta(meta, re, pv, dr, "realizado"), realizado_mais_agendado: situacaoMeta(meta, re, pv, dr, "ambos") } : "sem meta definida";
    const ss = r.salao;
    return { ok: true, mes: ym, hoje,
      salao: q.admin ? { meta_cents: ss.meta_cents, realizado_cents: ss.realizado_cents, a_faturar_cents: ss.previsto_cents, projecao_cents: ss.realizado_cents + ss.previsto_cents,
        profissionais_com_meta: ss.com_meta, dias_trabalho_restantes: ss.dias_trabalho_restantes, situacao: sit(ss.meta_cents, ss.realizado_cents, ss.previsto_cents, ss.dias_trabalho_restantes) } : undefined,
      profissionais: r.profissionais.map((x) => ({ id: x.professional_id, nome: x.nome, meta_cents: x.meta?.target_cents ?? null, meta_situacao: x.meta?.status,
        realizado_cents: x.realizado_cents, comissao_cents: x.comissao_cents, a_faturar_cents: x.previsto_cents, comissao_prevista_cents: x.comissao_prevista_cents,
        atendimentos: x.atendimentos, agendados: x.agendados, dias_trabalho_restantes: x.dias_trabalho_restantes,
        situacao: sit(x.meta?.target_cents || 0, x.realizado_cents, x.previsto_cents, x.dias_trabalho_restantes) })) };
  }
  if (nome === "ranking") {
    const de = dataOk(inp.de), ate = dataOk(inp.ate);
    if (!de || !ate || ate < de) return { ok: false, erro: "datas inválidas" };
    if (!q.admin && ["profissionais", "clientes"].includes(inp.tipo)) return { ok: false, erro: "só o administrador vê esse ranking" };
    const D = await dados(de, ate);
    const l = ranking(D, de, ate, inp.tipo, profDe(inp.profissional_id));
    if (inp.tipo === "clientes" && l.length) {
      const { data } = await db.from("clients").select("id, full_name").eq("tenant_id", q.tenantId).in("id", l.map((x) => x.nome));
      for (const x of l) x.nome = (data as any[])?.find((c) => c.id === x.nome)?.full_name || "Cliente";
    }
    return { ok: true, de, ate, tipo: inp.tipo, lista: l };
  }
  if (nome === "servicos_rentaveis") {
    const prof = profDe(inp.profissional_id); if (!prof) return { ok: false, erro: "diga qual profissional (listar_profissionais)" };
    const de = somarDias(hoje, -89), D = await dados(de, hoje);
    return { ok: true, ...servicosRentaveis(D, prof, de, hoje) };
  }
  return { ok: false, erro: "ferramenta desconhecida" };
}

function sistema(q: Quem) {
  const hoje = hojeLocal(q.tz);
  return [
    `Você é a Kiara, assistente de gestão do ${q.salao} (salão de beleza e clínica de estética). Agora é ${hoje} (fuso ${q.tz}).`,
    q.admin
      ? `Quem pergunta é ${q.nome || "o administrador"}, administrador: pode ver o salão inteiro e qualquer profissional.`
      : `Quem pergunta é ${q.nome}, profissional do salão. Fale só dos números dele(a), na segunda pessoa ("você faturou..."). Não existe acesso aos números do salão nem de colegas: se pedir, diga com gentileza que isso é com o administrador.`,
    "",
    "Como responder:",
    "- Números SEMPRE das ferramentas. Nunca invente nem estime além do que elas devolvem. Se faltar dado, diga.",
    "- \"Como está o mês?\" = do dia 1 até hoje: use `indicadores` (faturamento, ticket médio, atendimentos, ocupação; para o salão também resultado) e `metas` do mês. Compare com o mesmo período do ano anterior e com o mês anterior quando houver base (se o anterior for zero, não comente a variação).",
    "- Português do Brasil, direto e curto. Formato: uma linha por indicador, com o rótulo em **negrito** e a comparação na mesma linha (ex.: **Faturamento:** R$ 12.300,00, alta de 18% sobre outubro). Depois, no máximo duas frases de leitura (o que chama atenção e uma sugestão prática).",
    "- Percentual de variação = (atual − anterior) ÷ anterior. Arredonde para inteiro ou uma casa.",
    "- Meta: diga quanto já foi realizado, quanto está agendado, o % da meta e quanto falta. Se houver dias de trabalho restantes, diga quanto precisa por dia.",
    "- Onde focar: use `servicos_rentaveis` e recomende os serviços com maior comissão por hora (ou faturamento por hora para o salão), explicando em uma frase.",
    "- Valores em reais já vêm formatados. Datas no formato dd/mm.",
    "- Sem tabelas markdown e sem títulos com #.",
  ].join("\n");
}

/** POST /api/kiara/perguntar { pergunta, historico: [{ role, text }] } */
export async function perguntarKiara(authHeader: string | undefined, body: any) {
  const q = await quem(authHeader);
  const pergunta = String(body?.pergunta ?? "").trim();
  if (!pergunta) throw new HttpError(400, "Escreva a pergunta.");
  if (pergunta.length > 1000) throw new HttpError(400, "Pergunta longa demais.");
  const hist = Array.isArray(body?.historico) ? body.historico.slice(-8) : [];
  const messages: Msg[] = [];
  for (const h of hist) {
    const role = h?.role === "assistant" ? "assistant" : "user", text = String(h?.text ?? "").slice(0, 4000);
    if (!text) continue;
    if (messages.length && messages.at(-1)!.role === role) (messages.at(-1) as any).content += "\n" + text;
    else messages.push({ role, content: text });
  }
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (messages.length && messages.at(-1)!.role === "user") (messages.at(-1) as any).content += "\n" + pergunta;
  else messages.push({ role: "user", content: pergunta });

  const cache = new Map<string, Dados>();
  const useFallbacks = config.anthropicModel.startsWith("claude-opus-5");
  for (let i = 0; i < 8; i++) {
    const r = await client.beta.messages.create({
      model: config.anthropicModel, max_tokens: 3000,
      thinking: { type: "adaptive" }, output_config: { effort: config.anthropicEffort },
      ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      system: sistema(q), tools: toolDefs, messages,
    });
    const usos = r.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
    if (r.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: r.content as any }); continue; }
    if (r.stop_reason !== "tool_use" || !usos.length) {
      const texto = r.content.filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
      return { resposta: texto || "Não consegui responder agora. Tente perguntar de outro jeito." };
    }
    messages.push({ role: "assistant", content: r.content as any });
    const res: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
    for (const u of usos) {
      let out: any;
      try { out = await rodar(q, u.name, u.input, cache); } catch (e: any) { console.error("kiara gestao", u.name, e); out = { ok: false, erro: "falha ao ler os dados" }; }
      res.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(legivel(out)), is_error: out?.ok === false });
    }
    messages.push({ role: "user", content: res });
  }
  return { resposta: "Essa pergunta ficou complexa demais para mim. Tente dividir em partes." };
}
