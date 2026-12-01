// Alerta quando a Kiara não consegue atender: falta de créditos da IA (Anthropic), problema de pagamento,
// token ou bloqueio na Meta (WhatsApp). Grava em system_alerts (faixa do painel, urgente), avisa o
// administrador no WhatsApp (settings.alerta_whatsapp) quando dá e expõe o estado em /status/kiara
// para um monitor externo (ex.: UptimeRobot) mandar e-mail/SMS mesmo se o WhatsApp estiver fora.
import { db, audit } from "./db.js";
import { sendText } from "./whatsapp.js";
import { utcToLocal } from "./time.js";

export interface Falha {
  kind: string;           // vira system_alerts.kind
  origem: "ia" | "meta";  // ia = Anthropic (o WhatsApp funciona); meta = envio pelo WhatsApp falhou
  titulo: string;
  corpo: string;
  critica: boolean;       // false = falha passageira (ex.: sobrecarga momentânea), sem alerta
}

/** Código de erro da Meta dentro da mensagem "Graph API 400: {...}" ou de um status "failed" do webhook. */
export function codigoMeta(e: unknown): number | null {
  const m = String((e as any)?.message ?? e ?? "").match(/"code"\s*:\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

/** Classifica um erro da Meta (envio ou status "failed"). null = problema da mensagem/cliente, não do salão. */
export function falhaMeta(code: number | null, detalhe = ""): Falha | null {
  const d = detalhe ? ` Detalhe: ${detalhe.slice(0, 160)}` : "";
  if (code === 131042) return { kind: "meta_pagamento", origem: "meta", critica: true,
    titulo: "Meta: problema de pagamento do WhatsApp",
    corpo: "A Meta recusou mensagens por falta de forma de pagamento válida ou saldo. Lembretes, avisos e modelos param. Confira em business.facebook.com › Configurações › Pagamentos (conta do WhatsApp Terrasso)." + d };
  if (code === 190 || code === 102 || code === 10 || code === 200) return { kind: "meta_token", origem: "meta", critica: true,
    titulo: "Meta: a chave de acesso do WhatsApp não vale mais",
    corpo: "A Kiara não consegue enviar mensagens: o token do WhatsApp venceu ou perdeu permissão. Gere um novo token do usuário de sistema e troque WHATSAPP_ACCESS_TOKEN no Render." + d };
  if (code === 131031 || code === 368 || code === 133010) return { kind: "meta_bloqueio", origem: "meta", critica: true,
    titulo: "Meta: número do WhatsApp bloqueado ou restrito",
    corpo: "A Meta restringiu o envio pelo número do salão. Veja o aviso no Gerenciador do WhatsApp (business.facebook.com)." + d };
  if (code === 131048 || code === 130429 || code === 80007) return { kind: "meta_limite", origem: "meta", critica: true,
    titulo: "Meta: limite de envio do WhatsApp atingido",
    corpo: "A Meta está limitando as mensagens do salão (limite de envio ou de qualidade). Diminua os envios em massa e confira a qualidade do número." + d };
  return null; // 131047 (fora das 24h), 131026 (cliente sem WhatsApp) etc. não são falha do salão
}

/** Classifica erro da API da IA (Anthropic). */
export function falhaIa(e: any): Falha {
  const status = Number(e?.status ?? 0);
  const msg = String(e?.error?.error?.message ?? e?.message ?? e ?? "");
  if (/credit balance|billing|purchase credits|plans & billing/i.test(msg)) return { kind: "kiara_sem_credito", origem: "ia", critica: true,
    titulo: "Kiara parada: acabaram os créditos da IA",
    corpo: "A conta da Anthropic (a inteligência da Kiara) ficou sem créditos e a Kiara não está respondendo as clientes. Compre créditos em console.anthropic.com › Billing e ligue a recarga automática. Enquanto isso, responda pela tela Conversas." };
  if (status === 401 || status === 403 || /authentication|api key|permission/i.test(msg)) return { kind: "kiara_chave_ia", origem: "ia", critica: true,
    titulo: "Kiara parada: a chave da IA não vale mais",
    corpo: "A chave ANTHROPIC_API_KEY foi recusada. Gere uma nova em console.anthropic.com e troque no Render. Enquanto isso, responda pela tela Conversas." };
  return { kind: "kiara_ia_falhou", origem: "ia", critica: status === 0 || status >= 500 ? false : true,
    titulo: "A Kiara não conseguiu responder uma cliente",
    corpo: `A IA devolveu erro${status ? ` ${status}` : ""}. A conversa ficou marcada para a equipe responder.${msg ? ` Detalhe: ${msg.slice(0, 160)}` : ""}` };
}

// Estado para /status/kiara (monitor externo)
let ultimaFalha: { quando: number; kind: string; titulo: string } | null = null;
let ultimoOk = 0;
export function kiaraOk() { ultimoOk = Date.now(); }
export function statusKiara() {
  const falhando = !!ultimaFalha && ultimaFalha.quando > ultimoOk && Date.now() - ultimaFalha.quando < 6 * 3600_000;
  return { ok: !falhando, ultima_falha: ultimaFalha, ultimo_ok: ultimoOk ? new Date(ultimoOk).toISOString() : null };
}

/**
 * Registra a falha: alerta urgente no painel (um por tipo por dia) e, se for novo, aviso no WhatsApp do
 * administrador (settings.alerta_whatsapp), quando o problema não é o próprio WhatsApp.
 */
export async function registrarFalha(tenantId: string, f: Falha, extra: Record<string, unknown> = {}): Promise<void> {
  ultimaFalha = { quando: Date.now(), kind: f.kind, titulo: f.titulo };
  console.error("FALHA KIARA", f.kind, f.titulo, extra);
  if (!f.critica) return;
  try {
    const { data: t } = await db.from("tenants").select("timezone, settings").eq("id", tenantId).maybeSingle();
    const dia = utcToLocal(new Date(), t?.timezone ?? "America/Sao_Paulo").date;
    const { data: novo, error } = await db.from("system_alerts").upsert({
      tenant_id: tenantId, kind: f.kind, ref_key: dia, level: "urgente", title: f.titulo, body: f.corpo, link_tab: "conversas",
    }, { onConflict: "tenant_id,kind,ref_key", ignoreDuplicates: true }).select("id");
    if (error) { console.error("alerta", error.message); return; }
    if (!novo?.length) return; // já avisado hoje
    await audit(tenantId, "system", "kiara.failure", "system_alerts", novo[0].id, { kind: f.kind, ...extra });
    const fone = String(t?.settings?.alerta_whatsapp ?? "").replace(/[^\d+]/g, "");
    if (f.origem === "meta" || !/^\+?\d{10,15}$/.test(fone)) return;
    const { data: num } = await db.from("wa_numbers").select("phone_number_id").eq("tenant_id", tenantId).order("created_at").limit(1).maybeSingle();
    if (!num) return;
    // texto livre: só chega se o administrador mandou mensagem para o número do salão nas últimas 24h
    await sendText(num.phone_number_id, fone.startsWith("+") ? fone : `+${fone}`, `ALERTA Terrasso: ${f.titulo}. ${f.corpo}`)
      .catch((e) => console.warn("alerta para o administrador não foi enviado", e?.message ?? e));
  } catch (e: any) {
    console.error("registrarFalha", e?.message ?? e);
  }
}

/** Erro de envio pela Meta (texto ou modelo): alerta se for falha do salão. */
export async function falhaDeEnvio(tenantId: string, e: unknown, contexto: string): Promise<void> {
  const f = falhaMeta(codigoMeta(e), String((e as any)?.message ?? e));
  if (f) await registrarFalha(tenantId, f, { contexto });
}
