// Pacotes perto do fim: grava alertas para a recepção (todos os salões) e, se o salão ligou
// settings.aviso_pacote = true, a Kiara manda o modelo "renovacao_pacote" aprovado na Meta,
// com os botões "Quero renovar" (payload renovar:<id>) e "Agora não" (naorenovar:<id>).
import { falhaDeEnvio } from "./alerts.js";
import { db, audit } from "./db.js";
import { sendTemplate, sendText } from "./whatsapp.js";
import { utcToLocal } from "./time.js";

export const PACKAGE_TEMPLATE = process.env.PACKAGE_TEMPLATE ?? "renovacao_pacote";
const LANG = process.env.PACKAGE_TEMPLATE_LANG ?? "pt_BR";
const FIRST_HOUR = 9, LAST_HOUR = 20;
export const DIAS_AVISO = 7;      // vence em até 7 dias = perto do fim
export const SESSOES_AVISO = 1;   // 1 sessão restante = perto do fim
const failed = new Set<string>();

type Pkg = { id: string; client_id: string; name: string; expires_at: string; renewal_sent_at: string | null;
  clients: { full_name: string | null; phone_e164: string | null; blocked_at: string | null } | null;
  client_package_items: { quantity_total: number; quantity_used: number }[] };

/** Situação do pacote: null se ainda não está perto do fim. Mesma regra do painel. */
export function situacaoPacote(p: { expires_at: string; client_package_items: { quantity_total: number; quantity_used: number }[] }, agora = new Date()) {
  const total = p.client_package_items.reduce((s, i) => s + i.quantity_total, 0);
  const resta = p.client_package_items.reduce((s, i) => s + Math.max(0, i.quantity_total - i.quantity_used), 0);
  const vence = new Date(p.expires_at), dias = (vence.getTime() - agora.getTime()) / 86400_000;
  const dia = vence.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" });
  if (resta === 0) return { fim: true, resta, total, texto: "chegou ao fim: todas as sessões foram usadas" };
  if (dias < 0) return { fim: true, resta, total, texto: `venceu em ${dia}, com ${resta} sess${resta > 1 ? "ões" : "ão"} sem usar` };
  if (resta <= SESSOES_AVISO) return { fim: false, resta, total, texto: "está na última sessão" };
  if (dias <= DIAS_AVISO) return { fim: false, resta, total, texto: `vence em ${dia}, ainda com ${resta} sess${resta > 1 ? "ões" : "ão"}` };
  return null;
}

export async function runPackages(): Promise<void> {
  // crédito antecipado vencido sai do saldo (SQL 20261202000100; sem ele, só registra no log)
  const ex = await db.rpc("expire_credits_all");
  if (ex.error && !/expire_credits_all|could not find|does not exist/i.test(ex.error.message)) console.error("créditos vencidos", ex.error.message);
  const { data: tenants, error } = await db.from("tenants").select("id, timezone, settings");
  if (error) return console.error("pacotes: tenants", error.message);
  for (const t of tenants ?? []) {
    try { await packagesTenant(t); } catch (e) { console.error("pacotes", t.id, e); }
  }
}

async function packagesTenant(t: { id: string; timezone: string; settings: any }) {
  const desde = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { data, error } = await db.from("client_packages")
    .select("id, client_id, name, expires_at, renewal_sent_at, clients(full_name, phone_e164, blocked_at), client_package_items(quantity_total, quantity_used)")
    .eq("tenant_id", t.id).eq("status", "active").gte("expires_at", desde).limit(500);
  if (error) throw error;
  const hour = Number(utcToLocal(new Date(), t.timezone).time.slice(0, 2));
  const podeEnviar = t.settings?.aviso_pacote === true && hour >= FIRST_HOUR && hour < LAST_HOUR;
  const num = podeEnviar ? (await db.from("wa_numbers").select("id, phone_number_id").eq("tenant_id", t.id).order("created_at").limit(1).maybeSingle()).data : null;

  for (const p of (data ?? []) as unknown as Pkg[]) {
    const s = situacaoPacote(p); if (!s) continue;
    const cliente = p.clients?.full_name || "Cliente";
    // alerta para a recepção (o índice único evita repetir)
    await db.from("system_alerts").upsert({
      tenant_id: t.id, kind: s.fim ? "pacote_fim" : "pacote_acabando", ref_key: p.id, level: s.fim ? "urgente" : "aviso",
      title: `${s.fim ? "Pacote terminado" : "Pacote perto do fim"}: ${cliente}`, body: `${p.name} ${s.texto} (${s.total - s.resta} de ${s.total} sessões usadas). Ofereça a renovação.`,
      link_tab: "pacotes",
    }, { onConflict: "tenant_id,kind,ref_key", ignoreDuplicates: true });

    if (!num || p.renewal_sent_at || failed.has(p.id) || !p.clients || p.clients.blocked_at || !p.clients.phone_e164) continue;
    const { data: consent } = await db.from("consents").select("granted")
      .eq("tenant_id", t.id).eq("client_id", p.client_id).eq("purpose", "marketing")
      .order("recorded_at", { ascending: false }).limit(1).maybeSingle();
    if (consent && consent.granted === false) continue;
    const nome = (cliente.split(" ")[0]) || "tudo bem";
    try {
      const waId = await sendTemplate(num.phone_number_id, p.clients.phone_e164, PACKAGE_TEMPLATE, LANG,
        [nome, p.name, s.texto], [`renovar:${p.id}`, `naorenovar:${p.id}`]);
      await db.from("client_packages").update({ renewal_sent_at: new Date().toISOString() }).eq("id", p.id);
      const { data: conv } = await db.from("conversations")
        .upsert({ tenant_id: t.id, client_id: p.client_id, wa_number_id: num.id }, { onConflict: "wa_number_id,client_id", ignoreDuplicates: false })
        .select("id").single();
      if (conv) {
        await db.from("messages").insert({ tenant_id: t.id, conversation_id: conv.id, direction: "outbound", author: "system", wa_message_id: waId,
          body: `Olá, ${nome}! Sobre o seu pacote ${p.name}: ele ${s.texto}. Quer renovar para continuar seus cuidados com a gente? [botões: Quero renovar | Agora não]`, status: "sent" });
        await db.from("conversations").update({ last_outbound_at: new Date().toISOString() }).eq("id", conv.id);
      }
      await audit(t.id, "system", "package.renewal_sent", "client_packages", p.id);
    } catch (e: any) {
      failed.add(p.id);
      console.error("aviso de pacote falhou", p.id, e?.message ?? e);
      await falhaDeEnvio(t.id, e, "aviso de pacote");
      await audit(t.id, "system", "package.renewal_failed", "client_packages", p.id, { erro: String(e?.message ?? e).slice(0, 500) });
      await db.from("system_alerts").upsert({ tenant_id: t.id, kind: "pacote_kiara_falhou", ref_key: p.id, level: "aviso",
        title: `A Kiara não conseguiu avisar ${cliente} sobre o pacote`, body: `Ligue ou mande mensagem para oferecer a renovação de ${p.name}. Motivo: ${String(e?.message ?? e).slice(0, 160)}`,
        link_tab: "pacotes" }, { onConflict: "tenant_id,kind,ref_key", ignoreDuplicates: true });
    }
  }
}

/** Botões do aviso de renovação. Devolve true se tratou (a IA não responde). */
export async function handlePackageButton(tenantId: string, phoneNumberId: string, clientId: string, conversationId: string, phone: string, payload: string) {
  const [acao, pkgId] = payload.split(":");
  const { data: p } = await db.from("client_packages").select("id, name, clients(full_name)")
    .eq("tenant_id", tenantId).eq("client_id", clientId).eq("id", pkgId).maybeSingle();
  if (!p) return false;
  const cliente = (p as any).clients?.full_name || "Cliente", quer = acao === "renovar";
  await db.from("system_alerts").upsert({ tenant_id: tenantId, kind: quer ? "pacote_renovar" : "pacote_nao_renovar", ref_key: p.id,
    level: quer ? "urgente" : "info", title: quer ? `${cliente} quer renovar o pacote` : `${cliente} não quer renovar agora`,
    body: quer ? `Respondeu "Quero renovar" para ${p.name}. Entre em contato para vender o novo pacote.` : `Respondeu "Agora não" para ${p.name}.`,
    link_tab: quer ? "conversas" : "pacotes" }, { onConflict: "tenant_id,kind,ref_key", ignoreDuplicates: true });
  if (quer) await db.from("conversations").update({ handoff_reason: `Quer renovar o pacote ${p.name}`, handoff_at: new Date().toISOString() }).eq("id", conversationId);
  await audit(tenantId, "system", quer ? "package.renewal_yes" : "package.renewal_no", "client_packages", p.id);
  const texto = quer ? "Que ótimo! Já avisei a equipe, e alguém te chama por aqui para combinar a renovação. 💛"
    : "Tudo bem! Quando quiser, é só chamar aqui. 😊";
  const waId = await sendText(phoneNumberId, phone, texto);
  await db.from("messages").insert({ tenant_id: tenantId, conversation_id: conversationId, direction: "outbound", author: "system", wa_message_id: waId, body: texto, status: "sent" });
  await db.from("conversations").update({ last_outbound_at: new Date().toISOString() }).eq("id", conversationId);
  return true;
}

export function startPackages() {
  const every = Number(process.env.PACKAGE_INTERVAL_MS ?? 30 * 60_000);
  setTimeout(() => runPackages().catch((e) => console.error("pacotes", e)), 90_000);
  setInterval(() => runPackages().catch((e) => console.error("pacotes", e)), every);
}
