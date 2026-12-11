// Textos da boas-vindas ao abrir a comanda (sem banco, para testar).
import { utcToLocal } from "./time.js";

const SEM_AGENDA = "a recepção já vai te orientar";

export interface Atendimento { inicio: Date; servico: string; profissional: string | null }

/** "14h", "14h30" */
export function horaCurta(hhmm: string) {
  const [h, m] = hhmm.split(":");
  return `${Number(h)}h${m === "00" ? "" : m}`;
}

/** Linhas "14h Escova com Paula" na ordem do dia. */
export function linhasDoDia(ats: Atendimento[], timeZone: string): string[] {
  return [...ats].sort((a, b) => a.inicio.getTime() - b.inicio.getTime()).map((a) => {
    const prof = (a.profissional || "").trim().split(/\s+/)[0];
    return `${horaCurta(utcToLocal(a.inicio, timeZone).time)} ${a.servico}${prof ? ` com ${prof}` : ""}`;
  });
}

/** Parâmetro do modelo: a Meta não aceita quebra de linha em parâmetro, então vai em uma linha só. */
export function listaParaModelo(linhas: string[]) {
  return linhas.length ? linhas.join("; ") : SEM_AGENDA;
}

/** Corpo do modelo (o mesmo texto cadastrado na Meta), preenchido. Também fica no histórico da conversa. */
export function welcomeTemplateText(nome: string, salao: string, lista: string) {
  return `Olá, ${nome}! Que bom ter você no ${salao} hoje. Seus atendimentos: ${lista}. Se precisar de algo, é só chamar por aqui.`;
}

/** Texto livre (dentro da janela de 24h): pode ter uma linha por atendimento. */
export function welcomeFreeText(nome: string, salao: string, linhas: string[]) {
  if (!linhas.length) return `Olá, ${nome}! Que bom ter você no ${salao} hoje. A recepção já vai te orientar. Se precisar de algo, é só chamar por aqui.`;
  const um = linhas.length === 1;
  return `Olá, ${nome}! Que bom ter você no ${salao} hoje.\n\n${um ? "Seu atendimento" : "Seus atendimentos"}:\n${linhas.map((l) => `• ${l}`).join("\n")}\n\nSe precisar de algo, é só chamar por aqui.`;
}
