import { localToUtc } from "./time.js";

export interface Interval { start: Date; end: Date }
export interface Shift { start_time: string; end_time: string } // "09:00:00"

/** Maior número de intervalos de `busy` que acontecem ao mesmo tempo dentro de [start, end). */
export function peakOverlap(busy: Interval[], start: number, end: number): number {
  const over = busy.filter((b) => start < b.end.getTime() && end > b.start.getTime());
  if (over.length < 2) return over.length;
  // o pico acontece no início do intervalo ou no início de algum atendimento que começa dentro dele
  const pontos = [start, ...over.map((b) => b.start.getTime()).filter((t) => t > start && t < end)];
  return Math.max(...pontos.map((p) => over.filter((b) => b.start.getTime() <= p && p < b.end.getTime()).length));
}

/**
 * Horários livres de um profissional num dia: turnos da escala menos
 * atendimentos e bloqueios, em passos fixos. Função pura para ser testável.
 * `capacity` = quantos atendimentos o profissional faz ao mesmo tempo (padrão 1);
 * `hardBusy` (bloqueios, horários da própria cliente) sempre impede.
 */
export function freeSlots(opts: {
  date: string;              // dia local "YYYY-MM-DD"
  timeZone: string;
  shifts: Shift[];           // escala desse dia da semana
  busy: Interval[];          // atendimentos ativos (contam até a capacidade)
  hardBusy?: Interval[];     // bloqueios e horários da própria cliente (impedem sempre)
  capacity?: number;
  durationMin: number;
  stepMin?: number;
  notBefore?: Date;          // ex.: agora + antecedência mínima
}): Date[] {
  const step = (opts.stepMin ?? 15) * 60_000;
  const dur = opts.durationMin * 60_000;
  const cap = Math.max(1, Math.floor(opts.capacity ?? 1));
  const hard = opts.hardBusy ?? [];
  const out: Date[] = [];
  for (const s of opts.shifts) {
    const shiftStart = localToUtc(opts.date, s.start_time.slice(0, 5), opts.timeZone).getTime();
    const shiftEnd = localToUtc(opts.date, s.end_time.slice(0, 5), opts.timeZone).getTime();
    for (let t = shiftStart; t + dur <= shiftEnd; t += step) {
      if (opts.notBefore && t < opts.notBefore.getTime()) continue;
      const end = t + dur;
      if (hard.some((b) => t < b.end.getTime() && end > b.start.getTime())) continue;
      if (peakOverlap(opts.busy, t, end) < cap) out.push(new Date(t));
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}
