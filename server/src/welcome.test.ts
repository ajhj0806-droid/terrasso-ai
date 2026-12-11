import { test } from "node:test";
import assert from "node:assert/strict";
import { horaCurta, linhasDoDia, listaParaModelo, welcomeFreeText, welcomeTemplateText } from "./welcomeText.js";

const TZ = "America/Sao_Paulo";

test("hora curta", () => {
  assert.equal(horaCurta("14:00"), "14h");
  assert.equal(horaCurta("09:30"), "9h30");
});

test("linhas do dia em ordem, primeiro nome do profissional", () => {
  const linhas = linhasDoDia([
    { inicio: new Date("2026-12-11T18:00:00Z"), servico: "Manicure", profissional: "Mariana Souza" },
    { inicio: new Date("2026-12-11T17:00:00Z"), servico: "Escova", profissional: "Paula" },
    { inicio: new Date("2026-12-11T19:30:00Z"), servico: "Hidratação", profissional: null },
  ], TZ);
  assert.deepEqual(linhas, ["14h Escova com Paula", "15h Manicure com Mariana", "16h30 Hidratação"]);
});

test("parâmetro do modelo sem quebra de linha e com texto quando não há agenda", () => {
  const l = listaParaModelo(["14h Escova com Paula", "15h Manicure com Mari"]);
  assert.equal(l, "14h Escova com Paula; 15h Manicure com Mari");
  assert.ok(!/\n/.test(l));
  assert.equal(listaParaModelo([]), "a recepção já vai te orientar");
  assert.equal(welcomeTemplateText("Ana", "Terrasso", l),
    "Olá, Ana! Que bom ter você no Terrasso hoje. Seus atendimentos: 14h Escova com Paula; 15h Manicure com Mari. Se precisar de algo, é só chamar por aqui.");
});

test("texto livre com uma linha por atendimento", () => {
  const t = welcomeFreeText("Ana", "Terrasso", ["14h Escova com Paula"]);
  assert.match(t, /Seu atendimento:\n• 14h Escova com Paula/);
  assert.match(welcomeFreeText("Ana", "Terrasso", []), /recepção já vai te orientar/);
});
