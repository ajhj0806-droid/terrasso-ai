// Boas-vindas da Kiara quando a comanda é aberta (a cliente está no salão): mensagem no WhatsApp com
// os atendimentos dela no dia (horário, serviço e profissional).
// - uma vez por cliente por dia (a comanda guarda welcome_sent_at);
// - só comandas abertas nas últimas 2 horas (ligar a chave não dispara para comandas antigas);
// - respeita cliente bloqueada e consentimento de mensagens de serviço (LGPD);
// - se a cliente escreveu nas últimas 24h, vai como texto livre (sem custo); fora disso, pelo modelo
//   "boas_vindas_atendimento" aprovado na Meta (categoria utilidade).
// Só roda para salões com settings.boas_vindas = true.
import { falhaDeEnvio } from "./alerts.js";
import { db, audit } from "./db.js";
import { sendTemplate, sendText } from "./whatsapp.js";
import { localToUtc, parseRange, toRange, utcToLocal } from "./time.js";
import { type Atendimento, linhasDoDia, listaParaModelo, welcomeFreeText, welcomeTemplateText } from "./welcomeText.js";

export const WELCOME_TEMPLATE = process.env.WELCOME_TEMPLATE ?? "boas_vindas_atendimento";
const LANG = process.env.WELCOME_TEMPLATE_LANG ?? "pt_BR";
const JANELA_H = 2;          // só comandas abertas há até 2 horas
const FIRST_HOUR = 7, LAST_HOUR = 22;
const failed = new Set<string>(); // comandaId que falhou: não insiste até o servidor reiniciar

export async function runWelcome(): Promise<void> {
  const { data: tenants, error } = await db.from("tenants").select("id, name, timezone, settings");
  if (error) return console.error("boas-vindas: tenants", error.message);
  for (const t of tenants ?? []) {
    if (t.settings?.boas_vindas !== true) continue;
    try { await welcomeTenant(t); } catch (e: any) { console.error("boas-vindas", t.id, e?.message ?? e); }
  }
}

async function welcomeTenant(t: { id: string; name: string; timezone: string; settings: any }) {
  const now = utcToLocal(new Date(), t.timezone);
  const hour = Number(now.time.slice(0, 2));
  if (hour < FIRST_HOUR || hour >= LAST_HOUR) return;
  const diaIni = localToUtc(now.date, "00:00", t.timezone), diaFim = new Date(diaIni.getTime() + 86400_000);
  const desde = new Date(Math.max(Date.now() - JANELA_H * 3600_000, diaIni.getTime())).toISOString();

  const { data: cmds, error } = await db.from("comandas")
    .select("id, client_id, opened_at, clients(full_name, phone_e164, blocked_at)")
    .eq("tenant_id", t.id).eq("status", "open").is("welcome_sent_at", null).gte("opened_at", desde)
    .order("opened_at").limit(30);
  if (error) throw error;
  if (!cmds?.length) return;

  const { data: num } = await db.from("wa_numbers").select("id, phone_number_id").eq("tenant_id", t.id).order("created_at").limit(1).maybeSingle();
  if (!num) return;
  const salao = String(t.name || "salão").trim();
  const feitas = new Set<string>();

  for (const c of cmds as any[]) {
    if (failed.has(c.id)) continue;
    const marcar = () => db.from("comandas").update({ welcome_sent_at: new Date().toISOString() }).eq("id", c.id);
    const fone = c.clients?.phone_e164;
    if (!fone || c.clients?.blocked_at) { failed.add(c.id); continue; }

    // uma vez por cliente por dia: outra comanda dela hoje já recebeu?
    if (feitas.has(c.client_id)) { await marcar(); continue; }
    const { data: ja } = await db.from("comandas").select("id").eq("tenant_id", t.id).eq("client_id", c.client_id)
      .not("welcome_sent_at", "is", null).gte("opened_at", diaIni.toISOString()).limit(1);
    if (ja?.length) { await marcar(); continue; }

    const { data: consent } = await db.from("consents").select("granted")
      .eq("tenant_id", t.id).eq("client_id", c.client_id).eq("purpose", "service_messages")
      .order("recorded_at", { ascending: false }).limit(1).maybeSingle();
    if (consent && consent.granted === false) { failed.add(c.id); continue; }

    // atendimentos do dia (agenda); sem agendamento, os serviços já lançados na comanda
    const { data: aps, error: e2 } = await db.from("appointments")
      .select("period, services(name), professionals(name)")
      .eq("tenant_id", t.id).eq("client_id", c.client_id).not("status", "in", "(cancelled,no_show)")
      .overlaps("period", toRange(diaIni, diaFim));
    if (e2) throw e2;
    const ats: Atendimento[] = (aps ?? []).map((a: any) => ({ inicio: parseRange(a.period).start, servico: a.services?.name || "Atendimento", profissional: a.professionals?.name ?? null }))
      .filter((a) => a.inicio >= diaIni && a.inicio < diaFim);
    let linhas = linhasDoDia(ats, t.timezone);
    if (!linhas.length) {
      const { data: its } = await db.from("comanda_items").select("description, service_id, professionals(name)")
        .eq("comanda_id", c.id).not("service_id", "is", null);
      linhas = (its ?? []).map((i: any) => {
        const prof = (i.professionals?.name || "").trim().split(/\s+/)[0];
        return `${i.description}${prof ? ` com ${prof}` : ""}`;
      });
    }

    const nome = (c.clients?.full_name || "").trim().split(/\s+/)[0] || "tudo bem";
    const { data: conv0 } = await db.from("conversations").select("id, last_inbound_at")
      .eq("wa_number_id", num.id).eq("client_id", c.client_id).maybeSingle();
    const naJanela = !!conv0?.last_inbound_at && Date.now() - new Date(conv0.last_inbound_at).getTime() < 23.5 * 3600_000;

    try {
      let waId: string | null, corpo: string;
      if (naJanela) {
        corpo = welcomeFreeText(nome, salao, linhas);
        waId = await sendText(num.phone_number_id, fone, corpo);
      } else {
        const lista = listaParaModelo(linhas);
        corpo = welcomeTemplateText(nome, salao, lista);
        waId = await sendTemplate(num.phone_number_id, fone, WELCOME_TEMPLATE, LANG, [nome, salao, lista]);
      }
      await marcar();
      feitas.add(c.client_id);
      const conv = conv0 ?? (await db.from("conversations")
        .upsert({ tenant_id: t.id, client_id: c.client_id, wa_number_id: num.id }, { onConflict: "wa_number_id,client_id", ignoreDuplicates: false })
        .select("id").single()).data;
      if (conv) {
        await db.from("messages").insert({ tenant_id: t.id, conversation_id: conv.id, direction: "outbound", author: "system",
          wa_message_id: waId, body: corpo, status: "sent" });
        await db.from("conversations").update({ last_outbound_at: new Date().toISOString() }).eq("id", conv.id);
      }
      await audit(t.id, "system", "comanda.welcome_sent", "comandas", c.id, { via: naJanela ? "texto" : "modelo" });
    } catch (e: any) {
      failed.add(c.id);
      console.error("boas-vindas falhou", c.id, e?.message ?? e);
      await falhaDeEnvio(t.id, e, "boas-vindas");
      await audit(t.id, "system", "comanda.welcome_failed", "comandas", c.id, { erro: String(e?.message ?? e).slice(0, 500) });
    }
  }
}

export function startWelcome() {
  const every = Number(process.env.WELCOME_INTERVAL_MS ?? 60_000);
  setTimeout(() => runWelcome().catch((e) => console.error("boas-vindas", e)), 45_000);
  setInterval(() => runWelcome().catch((e) => console.error("boas-vindas", e)), every);
}
