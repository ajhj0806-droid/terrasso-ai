// Metas: desenho compartilhado entre o painel (administrador) e a Área do Profissional.
// Recebe os números prontos do servidor (/api/metas) e só desenha: cartões, barra da meta,
// gráfico acumulado do mês, histórico de 6 meses, serviços mais rentáveis, dia a dia e conversa com a Kiara.
(function () {
  const reais = (c) => ((c || 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const curto = (c) => { const v = (c || 0) / 100; return v >= 1000 ? "R$ " + (v / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " mil" : reais(c); };
  const pctTxt = (p) => p == null ? "—" : Math.round(p).toLocaleString("pt-BR") + "%";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const nomeMes = (ym) => { const [y, m] = ym.split("-").map(Number); return MESES[m - 1].charAt(0).toUpperCase() + MESES[m - 1].slice(1) + " " + y; };
  const fmtDia = (d) => d.slice(8, 10) + "/" + d.slice(5, 7) + "/" + d.slice(0, 4);
  const fimDoMes = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const MODOS = [["realizado", "Realizado"], ["ambos", "Realizado + agendado"], ["agendado", "Só agendado"]];

  function situacao(meta, real, prev, diasRest, modo) {
    const base = modo === "realizado" ? real : modo === "agendado" ? prev : real + prev;
    const falta = Math.max(0, meta - base);
    return { base, pct: meta ? base / meta * 100 : null, falta, porDia: diasRest ? Math.round(falta / diasRest) : null, atingida: meta > 0 && base >= meta };
  }

  let cssOk = false;
  function css() {
    if (cssOk) return; cssOk = true;
    const s = document.createElement("style");
    s.textContent = `
.mt{--mt-real:#8a6d1f;--mt-prev:#c2611c;--mt-proj:#1f7a52;--mt-line:#e6e0d8;--mt-muted:#857b74;--mt-card:#fff;--mt-soft:#f4efe8;font-variant-numeric:tabular-nums}
.mt-seg{display:flex;gap:4px;background:var(--mt-soft);border-radius:12px;padding:4px;margin:0 0 12px}
.mt-seg button{flex:1;border:0;background:none;border-radius:9px;padding:8px 6px;font-size:13px;font-weight:700;color:var(--mt-muted);cursor:pointer;min-height:0}
.mt-seg button[aria-pressed=true]{background:var(--mt-card);color:#2b2522;box-shadow:0 1px 4px #0002}
.mt-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:10px}
.mt-c{background:var(--mt-card);border:1px solid var(--mt-line);border-radius:14px;padding:12px 10px;text-align:center;min-width:0}
.mt-c.off{opacity:.45}
.mt-c small{display:block;color:var(--mt-muted);font-size:13px}
.mt-c b{display:block;font-size:19px;font-weight:800;margin:3px 0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-c span{display:block;font-size:12px;color:var(--mt-muted)}
.mt-c em{display:inline-block;font-style:normal;font-size:12px;font-weight:700;border-radius:999px;padding:2px 10px;margin-top:7px}
.mt-c.r b{color:var(--mt-real)}.mt-c.r em{background:#efe7d2;color:#6d5614}
.mt-c.p b{color:var(--mt-prev)}.mt-c.p em{background:#fbe6d6;color:#9a4a12}
.mt-c.j b{color:var(--mt-proj)}.mt-c.j em{background:#dcefe4;color:#17603f}
.mt-meta{background:var(--mt-card);border:1px solid var(--mt-line);border-radius:14px;padding:14px 16px;margin-bottom:10px}
.mt-meta .l1{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}
.mt-meta .l1 b{font-size:16px}.mt-meta .l1 span{color:var(--mt-muted)}.mt-meta .l1 span strong{color:var(--mt-proj);font-size:17px}
.mt-bar{height:14px;border-radius:8px;background:#ebe6df;margin:10px 0 8px;display:flex;overflow:hidden}
.mt-bar i{display:block;height:100%}.mt-bar i.r{background:var(--mt-real)}.mt-bar i.p{background:var(--mt-prev)}.mt-bar.ok i{background:var(--mt-proj)}
.mt-meta .l2{display:flex;justify-content:space-between;gap:10px;font-size:14px;flex-wrap:wrap}
.mt-meta .l2 .ok{color:var(--mt-proj);font-weight:800}
.mt-meta .dica{font-size:12.5px;color:var(--mt-muted);margin-top:6px}
.mt-g{background:var(--mt-card);border:1px solid var(--mt-line);border-radius:14px;padding:12px 14px;margin-bottom:10px}
.mt-g h3{margin:0 0 6px;font-size:14px;font-weight:800}
.mt-g svg{width:100%;height:auto;display:block}
.mt-leg{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:var(--mt-muted);margin-top:4px}
.mt-leg i{display:inline-block;width:14px;height:3px;border-radius:2px;vertical-align:middle;margin-right:5px}
.mt-dias{display:grid;gap:8px}
.mt-dia{display:flex;justify-content:space-between;align-items:center;border-radius:12px;padding:10px 14px;background:#f3efe9}
.mt-dia.r{background:#e3efe7}.mt-dia .mt-tag{color:#fff}.mt-dia b{display:block;font-size:15px}.mt-dia span{font-size:13px;color:var(--mt-muted)}
.mt-tag{font-size:11.5px;font-weight:800;letter-spacing:.04em;color:#fff;border-radius:7px;padding:4px 9px;background:var(--mt-proj)}
.mt-tag.p{background:var(--mt-prev)}.mt-tag.m{background:#8b6c1f}
.mt-tab{width:100%;border-collapse:collapse;font-size:13px}.mt-tab th,.mt-tab td{padding:6px 4px;border-top:1px solid var(--mt-line);text-align:right}
.mt-tab th:first-child,.mt-tab td:first-child{text-align:left}.mt-tab th{font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--mt-muted);border-top:0}
.mt-tab tr.mt-top td:first-child::before{content:"★ ";color:#c99a2e}
.mt-nota{font-size:12px;color:var(--mt-muted);margin:6px 0 0}
.mt-chat .msgs{display:flex;flex-direction:column;gap:8px;max-height:420px;overflow:auto;margin-bottom:8px}
.mt-chat .eu{align-self:flex-end;background:#7d6a2e;color:#fff;border-radius:16px 16px 4px 16px;padding:9px 14px;max-width:85%}
.mt-chat .ela{align-self:flex-start;background:#f1eeea;border-radius:16px 16px 16px 4px;padding:9px 14px;max-width:92%;line-height:1.5}
.mt-chat .ela.esp{color:var(--mt-muted);font-style:italic}
.mt-chips{display:grid;gap:6px;margin-bottom:8px}
.mt-chips button{color:#2b2522;text-align:left;border:1px solid #e3d9c9;background:#fff;border-radius:12px;padding:10px 14px;font-weight:600;cursor:pointer;min-height:0}
.mt-chips button:hover{background:#f6efdf}
.mt-ask{display:flex;gap:6px}.mt-ask input{flex:1;min-width:0}
@media (max-width:420px){.mt-c b{font-size:16px}.mt-c{padding:10px 6px}}
`;
    document.head.appendChild(s);
  }

  /** Cartões + barra da meta. d = { meta, metaAtend, real, prev, comissao, comissaoPrev, atend, agendados, diasRest }. */
  function resumo(el, d, modo, onModo) {
    css();
    const s = situacao(d.meta, d.real, d.prev, d.diasRest, modo);
    const pm = (v) => d.meta ? `<em>${pctTxt(v / d.meta * 100)} da meta</em>` : "";
    const on = (k) => modo === "ambos" || modo === k ? "" : " off";
    const larg = (v) => d.meta ? Math.min(100, v / d.meta * 100) : 0;
    const wr = modo === "agendado" ? 0 : larg(d.real), wp = modo === "realizado" ? 0 : Math.min(100 - wr, larg(d.prev));
    el.innerHTML = `<div class="mt">
      <div class="mt-seg" role="group" aria-label="O que considerar na meta">${MODOS.map(([k, t]) => `<button type="button" data-mtmodo="${k}" aria-pressed="${k === modo}">${t}</button>`).join("")}</div>
      <div class="mt-cards">
        <div class="mt-c r${on("realizado")}"><small>Realizado</small><b>${reais(d.real)}</b><span>${d.atend} atend. · comissão ${reais(d.comissao)}</span>${pm(d.real)}</div>
        <div class="mt-c p${on("agendado")}"><small>A faturar</small><b>${reais(d.prev)}</b><span>${d.agendados} agendado${d.agendados === 1 ? "" : "s"} · comissão ~${reais(d.comissaoPrev)}</span>${pm(d.prev)}</div>
        <div class="mt-c j${modo === "ambos" ? "" : " off"}"><small>Projeção</small><b>${reais(d.real + d.prev)}</b><span>realizado + agendado</span>${pm(d.real + d.prev)}</div>
      </div>
      <div class="mt-meta">
        ${d.meta ? `<div class="l1"><b>Meta do mês</b><span><strong>${reais(s.base)}</strong> / ${reais(d.meta)}</span></div>
        <div class="mt-bar${s.atingida ? " ok" : ""}" role="img" aria-label="${pctTxt(s.pct)} da meta"><i class="r" style="width:${wr}%"></i><i class="p" style="width:${wp}%"></i></div>
        <div class="l2">${s.atingida ? `<span class="ok">Meta atingida!${s.base > d.meta ? " Passou " + reais(s.base - d.meta) : ""}</span>` : `<span>Faltam <b>${reais(s.falta)}</b></span>`}<span>${pctTxt(s.pct)}</span></div>
        ${!s.atingida && d.diasRest ? `<div class="dica">${modo === "realizado" ? "Para bater só com o realizado" : modo === "agendado" ? "Para bater só com o que está agendado" : "Somando agenda e realizado"}, faltam <b>${reais(s.porDia)}</b> por dia de trabalho (${d.diasRest} dia${d.diasRest === 1 ? "" : "s"} até o fim do mês).</div>` : ""}
        ${d.metaAtend ? `<div class="dica">Atendimentos: <b>${d.atend + (modo === "realizado" ? 0 : d.agendados)}</b> de ${d.metaAtend}${modo === "realizado" ? " (só realizados)" : " (realizados + agendados)"}.</div>` : ""}`
        : `<div class="l1"><b>Meta do mês</b><span>sem meta definida</span></div><div class="dica">O administrador ainda não definiu a meta deste mês. Os números acima já contam.</div>`}
      </div></div>`;
    el.querySelectorAll("[data-mtmodo]").forEach((b) => b.onclick = () => onModo(b.dataset.mtmodo));
  }

  /** Gráfico acumulado do mês: realizado, realizado + agendado, meta e ritmo ideal. */
  function grafico(el, ym, hoje, dias, meta) {
    css();
    const fim = fimDoMes(ym), n = Number(fim.slice(8)), W = 600, H = 210, L = 46, R = 10, T = 12, B = 26;
    const real = [], proj = []; let ar = 0, ap = 0;
    for (let k = 1; k <= n; k++) {
      const d = ym + "-" + String(k).padStart(2, "0"), x = dias.find((y) => y.dia === d);
      ar += x?.realizado_cents || 0; ap += (x?.realizado_cents || 0) + (x?.previsto_cents || 0);
      if (d <= hoje || x?.realizado_cents) real.push([k, ar]); proj.push([k, ap]);
    }
    const max = Math.max(meta || 0, ap, 1) * 1.08;
    const X = (k) => L + (k - 1) / Math.max(1, n - 1) * (W - L - R), Y = (v) => T + (1 - v / max) * (H - T - B);
    const path = (pts) => pts.map((p, i) => (i ? "L" : "M") + X(p[0]).toFixed(1) + " " + Y(p[1]).toFixed(1)).join(" ");
    const ticks = [0, .25, .5, .75, 1].map((f) => f * max);
    const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Faturamento acumulado no mês">
      ${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke="#eee7de"/><text x="${L - 6}" y="${Y(v) + 4}" font-size="10" text-anchor="end" fill="#988e86">${curto(v).replace("R$ ", "")}</text>`).join("")}
      ${[1, 8, 15, 22, n].map((k) => `<text x="${X(k)}" y="${H - 8}" font-size="10" text-anchor="middle" fill="#988e86">${k}</text>`).join("")}
      ${meta ? `<line x1="${L}" x2="${W - R}" y1="${Y(meta)}" y2="${Y(meta)}" stroke="#1f7a52" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W - R}" y="${Y(meta) - 5}" font-size="11" text-anchor="end" fill="#1f7a52" font-weight="700">meta ${curto(meta)}</text>
      <line x1="${X(1)}" y1="${Y(0)}" x2="${X(n)}" y2="${Y(meta)}" stroke="#bfb6aa" stroke-dasharray="2 4"/>` : ""}
      <path d="${path(proj)}" fill="none" stroke="#c2611c" stroke-width="2" stroke-dasharray="5 4"/>
      ${real.length ? `<path d="${path(real)}" fill="none" stroke="#8a6d1f" stroke-width="3" stroke-linejoin="round"/><circle cx="${X(real.at(-1)[0])}" cy="${Y(real.at(-1)[1])}" r="4" fill="#8a6d1f"/>` : ""}
    </svg>`;
    el.innerHTML = `<div class="mt"><div class="mt-g"><h3>Evolução no mês</h3>${svg}
      <div class="mt-leg"><span><i style="background:#8a6d1f"></i>Realizado acumulado</span><span><i style="background:#c2611c"></i>Com os agendamentos</span>${meta ? `<span><i style="background:#1f7a52"></i>Meta</span><span><i style="background:#bfb6aa"></i>Ritmo para bater a meta</span>` : ""}</div></div></div>`;
  }

  /** Últimos meses: barra do realizado (e agendado no mês atual) com a marca da meta. */
  function historico(el, hist, hoje) {
    css();
    const W = 600, H = 190, L = 10, B = 34, T = 18, n = hist.length, bw = (W - L * 2) / n;
    const max = Math.max(1, ...hist.map((h) => Math.max(h.meta_cents, h.realizado_cents + (h.mes === hoje.slice(0, 7) ? h.previsto_cents : 0)))) * 1.1;
    const Y = (v) => T + (1 - v / max) * (H - T - B);
    const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Realizado por mês comparado à meta">${hist.map((h, i) => {
      const x = L + i * bw + bw * .2, w = bw * .6, atual = h.mes === hoje.slice(0, 7), pv = atual ? h.previsto_cents : 0;
      const pct = h.meta_cents ? Math.round(h.realizado_cents / h.meta_cents * 100) + "%" : "";
      return `<rect x="${x}" y="${Y(h.realizado_cents)}" width="${w}" height="${Y(0) - Y(h.realizado_cents)}" rx="4" fill="${h.meta_cents && h.realizado_cents >= h.meta_cents ? "#1f7a52" : "#8a6d1f"}"/>
        ${pv ? `<rect x="${x}" y="${Y(h.realizado_cents + pv)}" width="${w}" height="${Y(h.realizado_cents) - Y(h.realizado_cents + pv)}" rx="4" fill="#c2611c" opacity=".55"/>` : ""}
        ${h.meta_cents ? `<line x1="${x - 6}" x2="${x + w + 6}" y1="${Y(h.meta_cents)}" y2="${Y(h.meta_cents)}" stroke="#2b2522" stroke-width="2"/>` : ""}
        <text x="${x + w / 2}" y="${Math.min(Y(h.realizado_cents + pv), h.meta_cents ? Y(h.meta_cents) : 999) - 5}" font-size="11" text-anchor="middle" fill="#2b2522" font-weight="700">${pct}</text>
        <text x="${x + w / 2}" y="${H - 18}" font-size="11" text-anchor="middle" fill="#6d645d">${MESES[Number(h.mes.slice(5)) - 1].slice(0, 3)}</text>
        <text x="${x + w / 2}" y="${H - 5}" font-size="10" text-anchor="middle" fill="#988e86">${curto(h.realizado_cents).replace("R$ ", "")}</text>`;
    }).join("")}</svg>`;
    el.innerHTML = `<div class="mt"><div class="mt-g"><h3>Últimos ${n} meses</h3>${svg}
      <div class="mt-leg"><span><i style="background:#8a6d1f"></i>Realizado</span><span><i style="background:#1f7a52"></i>Meta batida</span><span><i style="background:#2b2522"></i>Meta</span><span><i style="background:#c2611c;opacity:.55"></i>Agendado (mês atual)</span></div></div></div>`;
  }

  /** Serviços mais rentáveis (feitos nos últimos 90 dias) e catálogo por potencial/hora. */
  function rentaveis(el, r) {
    css();
    if (!r) { el.innerHTML = ""; return; }
    const feitos = r.feitos.slice(0, 8), cat = r.catalogo.slice(0, 6);
    const top = feitos[0], pouco = r.catalogo.find((c) => c.feitos_90d <= 1 && top && c.comissao_hora_cents > top.comissao_hora_cents * .9);
    el.innerHTML = `<div class="mt"><div class="mt-g"><h3>Onde focar: serviços que mais rendem por hora</h3>
      ${feitos.length ? `<table class="mt-tab"><thead><tr><th>Serviço (90 dias)</th><th>Qtd</th><th>Faturou</th><th>Comissão</th><th>Comissão/h</th></tr></thead><tbody>
      ${feitos.map((x, i) => `<tr class="${i < 3 ? "mt-top" : ""}"><td>${esc(x.nome)}</td><td>${Number(x.qtd).toLocaleString("pt-BR")}</td><td>${reais(x.valor_cents)}</td><td>${reais(x.comissao_cents)}</td><td><b>${reais(x.comissao_hora_cents)}</b></td></tr>`).join("")}</tbody></table>`
      : `<p class="mt-nota">Sem serviços fechados nos últimos 90 dias.</p>`}
      ${cat.length ? `<h3 style="margin-top:14px">Potencial do catálogo (preço e tempo cadastrados)</h3><table class="mt-tab"><thead><tr><th>Serviço</th><th>Preço</th><th>Tempo</th><th>Feitos 90d</th><th>Comissão/h</th></tr></thead><tbody>
      ${cat.map((x) => `<tr><td>${esc(x.nome)}</td><td>${reais(x.preco_cents)}</td><td>${x.minutos} min</td><td>${x.feitos_90d}</td><td><b>${reais(x.comissao_hora_cents)}</b></td></tr>`).join("")}</tbody></table>` : ""}
      <p class="mt-nota">Comissão por hora = comissão ÷ tempo de cadeira. ${pouco ? `<b>${esc(pouco.nome)}</b> rende bem por hora e quase não foi feito: vale oferecer mais.` : top ? `<b>${esc(top.nome)}</b> é o que mais rende pelo seu tempo.` : ""}</p></div></div>`;
  }

  /** Dia a dia do mês: realizado e agendado (mais recente primeiro). */
  function diaADia(el, dias, hoje) {
    css();
    const l = [];
    for (const d of [...dias].reverse()) {
      if (d.previsto_cents) l.push(`<div class="mt-dia"><div><b>${fmtDia(d.dia)}</b><span>${reais(d.previsto_cents)}</span></div><span class="mt-tag p">${d.dia < hoje ? "A FECHAR" : "AGENDADO"}</span></div>`);
      if (d.realizado_cents) l.push(`<div class="mt-dia r"><div><b>${fmtDia(d.dia)}</b><span>${reais(d.realizado_cents)}</span></div><span class="mt-tag">REALIZADO</span></div>`);
    }
    el.innerHTML = `<div class="mt"><div class="mt-dias">${l.join("") || '<p class="mt-nota">Nada neste mês ainda.</p>'}</div></div>`;
  }

  /** Conversa com a Kiara. perguntar(pergunta, historico) → Promise<string>. */
  function chat(el, perguntar, chips) {
    css();
    const hist = [];
    el.innerHTML = `<div class="mt mt-chat"><div class="msgs" aria-live="polite"></div><div class="mt-chips">${chips.map((c) => `<button type="button">${esc(c)}</button>`).join("")}</div>
      <div class="mt-ask"><input type="text" maxlength="500" placeholder="Pergunte à Kiara sobre seus números" aria-label="Pergunta para a Kiara"><button type="button">Perguntar</button></div></div>`;
    const msgs = el.querySelector(".msgs"), inp = el.querySelector("input"), bt = el.querySelector(".mt-ask button");
    const fmt = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/(^|\s)\*([^*\n]+)\*/g, "$1<b>$2</b>").replace(/\n/g, "<br>");
    let ocupado = false;
    async function enviar(q) {
      q = String(q || "").trim(); if (!q || ocupado) return;
      ocupado = true; inp.value = ""; bt.disabled = true;
      msgs.insertAdjacentHTML("beforeend", `<div class="eu">${esc(q)}</div><div class="ela esp">Kiara está olhando os números…</div>`);
      msgs.scrollTop = msgs.scrollHeight;
      let r;
      try { r = await perguntar(q, hist.slice(-8)); } catch (e) { r = "Não consegui responder agora: " + (e.message || e); }
      msgs.lastElementChild.remove();
      msgs.insertAdjacentHTML("beforeend", `<div class="ela">${fmt(r)}</div>`);
      hist.push({ role: "user", text: q }, { role: "assistant", text: r });
      msgs.scrollTop = msgs.scrollHeight; ocupado = false; bt.disabled = false;
    }
    el.querySelectorAll(".mt-chips button").forEach((b) => b.onclick = () => enviar(b.textContent));
    bt.onclick = () => enviar(inp.value);
    inp.onkeydown = (e) => { if (e.key === "Enter") enviar(inp.value); };
  }

  window.Metas = { resumo, grafico, historico, rentaveis, diaADia, chat, situacao, reais, nomeMes, fmtDia, MODOS };
})();
