import fs from 'node:fs/promises';
import path from 'node:path';

function fmtBrl(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `R$ ${value.toLocaleString('pt-BR')}`;
}

function fmtDateTimeBr(iso) {
  return new Date(iso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractBrasiliaTimeParts(iso) {
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));

  const rawHour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const rawMinute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  const minute = Number.isFinite(rawMinute) ? rawMinute : 0;
  const hh = String(hour).padStart(2, '0');
  const half = minute < 30 ? '00' : '30';
  const slot30 = `${hh}:${half}`;
  const slotLabel = minute < 30 ? `${hh}:00 – ${hh}:29` : `${hh}:30 – ${hh}:59`;

  let periodKey = 'night';
  if (hour >= 0 && hour <= 5) periodKey = 'dawn';
  else if (hour >= 6 && hour <= 11) periodKey = 'morning';
  else if (hour >= 12 && hour <= 17) periodKey = 'afternoon';

  return { hour, minute, slot30, slotLabel, periodKey };
}

function summarizeBucket(items) {
  if (!items || items.length === 0) return null;
  const totals = items.map((i) => i.bestTotalBrl).filter((v) => typeof v === 'number');
  const outbounds = items.map((i) => i.outboundBrl).filter((v) => typeof v === 'number');
  const returns = items.map((i) => i.returnBrl).filter((v) => typeof v === 'number');
  if (totals.length === 0) return null;

  let bestItem = items[0];
  for (const item of items) {
    if (item.bestTotalBrl < bestItem.bestTotalBrl) bestItem = item;
  }

  return {
    count: items.length,
    minBestTotal: Math.min(...totals),
    maxBestTotal: Math.max(...totals),
    avgBestTotal: Math.round(totals.reduce((a, b) => a + b, 0) / totals.length),
    minOutbound: outbounds.length ? Math.min(...outbounds) : null,
    minReturn: returns.length ? Math.min(...returns) : null,
    bestSampleDate: bestItem.checkedAt,
  };
}

function analyzeByTimeOfDay(history) {
  const periodDefs = [
    { key: 'dawn', label: '🌙 Madrugada (00h–05h)' },
    { key: 'morning', label: '🌅 Manhã (06h–11h)' },
    { key: 'afternoon', label: '☀️ Tarde (12h–17h)' },
    { key: 'night', label: '🌆 Noite (18h–23h)' },
  ];

  const byPeriod = new Map(periodDefs.map((p) => [p.key, []]));
  const byHour = Array.from({ length: 24 }, () => []);
  const bySlot = new Map();

  for (const item of history) {
    if (typeof item.bestTotalBrl !== 'number') continue;
    const tp = extractBrasiliaTimeParts(item.checkedAt);
    byPeriod.get(tp.periodKey)?.push(item);
    byHour[tp.hour].push(item);
    if (!bySlot.has(tp.slot30)) {
      bySlot.set(tp.slot30, { slot30: tp.slot30, slotLabel: tp.slotLabel, items: [] });
    }
    bySlot.get(tp.slot30).items.push(item);
  }

  const periods = periodDefs.map((def) => {
    const stats = summarizeBucket(byPeriod.get(def.key));
    return { ...def, stats };
  });

  const hours = byHour.map((items, hour) => ({
    hour,
    hourLabel: `${String(hour).padStart(2, '0')}h`,
    stats: summarizeBucket(items),
  }));

  const slots = [...bySlot.values()]
    .map((entry) => ({
      slot30: entry.slot30,
      slotLabel: entry.slotLabel,
      ...summarizeBucket(entry.items),
    }))
    .sort((a, b) => a.slot30.localeCompare(b.slot30));

  const comparator = (a, b) =>
    a.minBestTotal - b.minBestTotal || a.avgBestTotal - b.avgBestTotal;

  const populatedPeriods = periods.filter((p) => p.stats !== null);
  const cheapestPeriod =
    populatedPeriods.length > 0
      ? [...populatedPeriods].sort((a, b) => comparator(a.stats, b.stats))[0]
      : null;

  const populatedHours = hours.filter((h) => h.stats !== null);
  const cheapestHour =
    populatedHours.length > 0
      ? [...populatedHours].sort((a, b) => comparator(a.stats, b.stats))[0]
      : null;

  const cheapestSlot =
    slots.length > 0 ? [...slots].sort(comparator)[0] : null;

  const allTotals = history
    .map((h) => h.bestTotalBrl)
    .filter((v) => typeof v === 'number');
  const maxObservedTotal = allTotals.length > 0 ? Math.max(...allTotals) : null;
  const maxSavingsByTime =
    cheapestSlot && maxObservedTotal !== null
      ? Math.max(0, maxObservedTotal - cheapestSlot.minBestTotal)
      : 0;

  return {
    totalSamples: history.length,
    periods,
    hours,
    slots,
    cheapestPeriod,
    cheapestHour,
    cheapestSlot,
    maxObservedTotal,
    maxSavingsByTime,
  };
}

export async function readHistory(historyPath) {
  try {
    const raw = await fs.readFile(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function saveDataFiles(rootDir, snapshot, history) {
  const dataDir = path.join(rootDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  const timeParts = extractBrasiliaTimeParts(snapshot.checkedAt);
  const entry = {
    checkedAt: snapshot.checkedAt,
    hourBr: timeParts.hour,
    slot30Br: timeParts.slot30,
    roundTripBrl: snapshot.roundTrip.lowestPriceBrl,
    roundTripGolBrl: snapshot.roundTrip.golDirectPriceBrl,
    outboundBrl: snapshot.outbound.lowestPriceBrl,
    outboundGolBrl: snapshot.outbound.golDirectPriceBrl,
    returnBrl: snapshot.returnFlight.lowestPriceBrl,
    returnGolBrl: snapshot.returnFlight.golDirectPriceBrl,
    separateTotalBrl: snapshot.separateTotalBrl,
    bestTotalBrl: snapshot.bestTotalBrl,
    bestMode: snapshot.bestMode,
    bestSiteId: snapshot.bestSiteId || 'google',
    siteTotals: snapshot.sites
      ? Object.fromEntries(
          Object.values(snapshot.sites).map((s) => [
            s.id,
            s.available && typeof s.bestTotalBrl === 'number' ? s.bestTotalBrl : null,
          ])
        )
      : null,
  };

  const updatedHistory = [...history, entry].slice(-5000);

  await fs.writeFile(
    path.join(dataDir, 'latest.json'),
    JSON.stringify({ ...snapshot, historyCount: updatedHistory.length }, null, 2),
    'utf8'
  );

  await fs.writeFile(
    path.join(dataDir, 'history.json'),
    JSON.stringify(updatedHistory, null, 2),
    'utf8'
  );

  return updatedHistory;
}

function buildStatusMarkdown(snapshot, history, config) {
  const minRoundTrip = Math.min(...history.map((h) => h.roundTripBrl));
  const minOutbound = Math.min(...history.map((h) => h.outboundBrl));
  const minReturn = Math.min(...history.map((h) => h.returnBrl));
  const minBestTotal = Math.min(...history.map((h) => h.bestTotalBrl));

  const outDiffFromPrint = snapshot.outbound.lowestPriceBrl - config.outbound.referencePriceBrl;
  const outDiffText =
    outDiffFromPrint === 0
      ? 'Igual ao print (R$ 823)'
      : outDiffFromPrint < 0
      ? `📉 ${fmtBrl(Math.abs(outDiffFromPrint))} abaixo do print`
      : `📈 ${fmtBrl(outDiffFromPrint)} acima do print`;

  const timeAnalysis = analyzeByTimeOfDay(history);
  const timeInsightLine = timeAnalysis.cheapestSlot
    ? `> ⏰ **Melhor horário do dia até agora (Brasília):** **${timeAnalysis.cheapestSlot.slotLabel}** (**${fmtBrl(timeAnalysis.cheapestSlot.minBestTotal)}**) · Turno mais barato: **${timeAnalysis.cheapestPeriod.label}** · Total de coletas (30 em 30 min): **${history.length}**`
    : '';

  return [
    '<!-- STATUS_VOOS_INICIO -->',
    `> **Última verificação:** ${fmtDateTimeBr(snapshot.checkedAt)} (horário de Brasília) · **Melhor opção agora:** ${snapshot.bestMode} (**${fmtBrl(snapshot.bestTotalBrl)}**)`,
    timeInsightLine,
    '',
    '### Links Diretos (Voos Já Selecionados — 1 Clique)',
    '',
    `- ✈️ **[Abrir Ida + Volta Juntos Já Selecionados no Google Voos](${snapshot.roundTrip.bookingUrl})** — **${fmtBrl(snapshot.roundTrip.lowestPriceBrl)}**`,
    `- 🛫 **[Abrir Só Ida Já Selecionada (Ter 09/03 · 05:45 → 12:10)](${snapshot.outbound.bookingUrl})** — **${fmtBrl(snapshot.outbound.lowestPriceBrl)}**`,
    `- 🛬 **[Abrir Só Volta Já Selecionada (Qui 25/03 · 17:50 → 23:45)](${snapshot.returnFlight.bookingUrl})** — **${fmtBrl(snapshot.returnFlight.lowestPriceBrl)}**`,
    '',
    '### Tabela de Preços Atuais',
    '',
    '| Trecho / Modalidade | Voo Fixo (GOL · Econômica) | Preço Atual (Menor) | Direto na GOL | Menor Histórico | Referência |',
    '|---|---|---:|---:|---:|---|',
    `| **Ida + Volta juntos** | 09/03 (05:45→12:10) + 25/03 (17:50→23:45) | **${fmtBrl(snapshot.roundTrip.lowestPriceBrl)}** | ${fmtBrl(snapshot.roundTrip.golDirectPriceBrl)} | ${fmtBrl(minRoundTrip)} | Melhor total: ${fmtBrl(minBestTotal)} |`,
    `| **Só Ida (POA → MCZ)** | Ter 09/03/2027 · 05:45–12:10 (G3 1241 / G3 1668) | **${fmtBrl(snapshot.outbound.lowestPriceBrl)}** | ${fmtBrl(snapshot.outbound.golDirectPriceBrl)} | ${fmtBrl(minOutbound)} | ${outDiffText} |`,
    `| **Só Volta (MCZ → POA)** | Qui 25/03/2027 · 17:50–23:45 (G3 2079 / G3 2092) | **${fmtBrl(snapshot.returnFlight.lowestPriceBrl)}** | ${fmtBrl(snapshot.returnFlight.golDirectPriceBrl)} | ${fmtBrl(minReturn)} | Soma separada: ${fmtBrl(snapshot.separateTotalBrl)} |`,
    '',
    buildSitesMarkdown(snapshot),
    '<!-- STATUS_VOOS_FIM -->',
  ].join('\n');
}

export async function updateReadmeStatus(rootDir, snapshot, history, config) {
  const readmePath = path.join(rootDir, 'README.md');
  let content;
  try {
    content = await fs.readFile(readmePath, 'utf8');
  } catch {
    return;
  }

  const block = buildStatusMarkdown(snapshot, history, config);
  const regex = /<!-- STATUS_VOOS_INICIO -->[\s\S]*?<!-- STATUS_VOOS_FIM -->/;
  if (regex.test(content)) {
    const updated = content.replace(regex, block);
    await fs.writeFile(readmePath, updated, 'utf8');
  }
}

function buildChartSvg(history) {
  const points = history.slice(-96);
  if (points.length === 0) return '';

  const width = 760;
  const height = 200;
  const padX = 48;
  const padY = 24;
  const values = points.flatMap((p) => [p.bestTotalBrl, p.outboundBrl, p.returnBrl]);
  const minVal = Math.min(...values) * 0.95;
  const maxVal = Math.max(...values) * 1.05;
  const range = Math.max(maxVal - minVal, 50);

  const mapX = (idx) =>
    points.length === 1
      ? width / 2
      : padX + (idx / (points.length - 1)) * (width - padX * 2);
  const mapY = (val) =>
    height - padY - ((val - minVal) / range) * (height - padY * 2);

  const makeLine = (getter, color) => {
    const coords = points.map((p, i) => `${mapX(i).toFixed(1)},${mapY(getter(p)).toFixed(1)}`);
    const dots = points
      .map(
        (p, i) =>
          `<circle cx="${mapX(i).toFixed(1)}" cy="${mapY(getter(p)).toFixed(1)}" r="3.5" fill="${color}"><title>${escapeHtml(fmtDateTimeBr(p.checkedAt))}: ${escapeHtml(fmtBrl(getter(p)))}</title></circle>`
      )
      .join('');
    return `<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${coords.join(' ')}" />${dots}`;
  };

  return `
  <svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="Histórico de preços">
    <line x1="${padX}" y1="${padY}" x2="${padX}" y2="${height - padY}" stroke="#334155" stroke-width="1" />
    <line x1="${padX}" y1="${height - padY}" x2="${width - padX}" y2="${height - padY}" stroke="#334155" stroke-width="1" />
    <text x="8" y="${padY + 6}" fill="#94a3b8" font-size="11">${escapeHtml(fmtBrl(Math.round(maxVal)))}</text>
    <text x="8" y="${height - padY}" fill="#94a3b8" font-size="11">${escapeHtml(fmtBrl(Math.round(minVal)))}</text>
    ${makeLine((p) => p.bestTotalBrl, '#38bdf8')}
    ${makeLine((p) => p.returnBrl, '#f59e0b')}
    ${makeLine((p) => p.outboundBrl, '#22c55e')}
  </svg>`;
}

function renderSegmentCard(seg) {
  return `
    <div class="segment">
      <div class="seg-top">
        <span class="seg-flight">✈️ Voo ${escapeHtml(seg.flightNumber)} · ${escapeHtml(seg.aircraft)}</span>
        <span class="seg-dur">${escapeHtml(seg.duration)}</span>
      </div>
      <div class="seg-row">
        <span class="seg-time">${escapeHtml(seg.departureTime)}</span>
        <span class="seg-airport"><strong>${escapeHtml(seg.fromCode)}</strong> — ${escapeHtml(seg.fromName)}</span>
      </div>
      <div class="seg-row">
        <span class="seg-time">${escapeHtml(seg.arrivalTime)}</span>
        <span class="seg-airport"><strong>${escapeHtml(seg.toCode)}</strong> — ${escapeHtml(seg.toName)}</span>
      </div>
    </div>`;
}

function renderFlightTimelineCard(titleIcon, flightCfg, flightSnap, badgeText) {
  const segmentsHtml = (flightCfg.segments || []).map(renderSegmentCard);
  const layoverHtml = flightCfg.layover
    ? `<div class="layover">⏳ <strong>Conexão em ${escapeHtml(flightCfg.layover.city)} (${escapeHtml(flightCfg.layover.airportCode)}):</strong> ${escapeHtml(flightCfg.layover.duration)} (${escapeHtml(flightCfg.layover.window)})</div>`
    : '';

  const timelineBody =
    segmentsHtml.length >= 2
      ? `${segmentsHtml[0]}${layoverHtml}${segmentsHtml.slice(1).join('')}`
      : segmentsHtml.join('');

  const options = flightSnap.bookingOptions || [];
  const optionsHtml =
    options.length > 0
      ? `<div class="options-box">
          <div class="options-title">Opções de reserva encontradas:</div>
          <div class="options-list">
            ${options
              .map(
                (o) =>
                  `<span class="opt-pill"><strong>${escapeHtml(o.provider)}:</strong> ${escapeHtml(fmtBrl(o.price))}</span>`
              )
              .join('')}
          </div>
        </div>`
      : '';

  return `
    <div class="flight-box">
      <div class="flight-head">
        <div>
          <h2>${titleIcon} ${escapeHtml(flightCfg.label)}</h2>
          <div class="flight-times">${escapeHtml(flightCfg.departureTime)} ${escapeHtml(flightCfg.from)} → ${escapeHtml(flightCfg.arrivalTime)} ${escapeHtml(flightCfg.to)}</div>
          <div class="meta">GOL · Econômica · Duração total: <strong>${escapeHtml(flightCfg.duration)}</strong> · ${escapeHtml(flightCfg.stopsText)}</div>
        </div>
        <div class="flight-price-tag">
          <div class="tag-label">${escapeHtml(badgeText)}</div>
          <div class="tag-value">${escapeHtml(fmtBrl(flightSnap.lowestPriceBrl))}</div>
          <div class="tag-sub">GOL direto: ${escapeHtml(fmtBrl(flightSnap.golDirectPriceBrl))}</div>
        </div>
      </div>

      <div class="timeline">
        ${timelineBody}
      </div>

      <div class="flight-extras">
        <div>🧳 <strong>Bagagem:</strong> ${escapeHtml(flightCfg.baggage || '1 bagagem de mão incluída')}</div>
        <div>💺 <strong>A bordo:</strong> ${escapeHtml(flightCfg.amenities || 'GOL Econômica')}</div>
      </div>

      ${optionsHtml}

      <a class="btn-inline" href="${escapeHtml(flightSnap.bookingUrl)}" target="_blank" rel="noopener">
        Abrir este voo já selecionado no Google Voos ↗
      </a>
    </div>`;
}

function buildHourlyBarChartSvg(analysis) {
  const width = 780;
  const height = 210;
  const padL = 56;
  const padR = 16;
  const padT = 22;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const colW = plotW / 24;
  const barW = Math.max(10, colW - 6);

  const populated = analysis.hours.filter((h) => h.stats !== null);
  if (populated.length === 0) return '';

  const minVal = Math.min(...populated.map((h) => h.stats.minBestTotal));
  const maxVal = Math.max(...populated.map((h) => h.stats.minBestTotal));
  const floor = Math.max(0, Math.floor(minVal * 0.92));
  const ceil = Math.ceil(Math.max(maxVal * 1.04, floor + 100));
  const span = Math.max(ceil - floor, 50);

  const bars = analysis.hours
    .map((h, i) => {
      const x = padL + i * colW + (colW - barW) / 2;
      const centerX = padL + i * colW + colW / 2;
      const label = `<text x="${centerX.toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#94a3b8" font-size="10">${String(h.hour).padStart(2, '0')}</text>`;
      if (!h.stats) {
        const emptyY = padT + plotH - 12;
        return `<rect x="${x.toFixed(1)}" y="${emptyY.toFixed(1)}" width="${barW.toFixed(1)}" height="12" rx="3" fill="none" stroke="#334155" stroke-dasharray="2,2"><title>${escapeHtml(h.hourLabel)}: aguardando coletas automáticas</title></rect>${label}`;
      }
      const ratio = (h.stats.minBestTotal - floor) / span;
      const barH = Math.max(18, ratio * plotH);
      const y = padT + plotH - barH;
      const isWinner = h.stats.minBestTotal === minVal;
      const fill = isWinner ? '#22c55e' : '#38bdf8';
      const titleText = `${h.hourLabel} (Brasília) — Menor: ${fmtBrl(h.stats.minBestTotal)} | Média: ${fmtBrl(h.stats.avgBestTotal)} | Consultas: ${h.stats.count}`;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="4" fill="${fill}"><title>${escapeHtml(titleText)}</title></rect>${label}`;
    })
    .join('');

  return `
  <svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="Menor preço por hora do dia (Horário de Brasília)">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1" />
    <line x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}" stroke="#334155" stroke-width="1" />
    <text x="6" y="${padT + 8}" fill="#94a3b8" font-size="10">${escapeHtml(fmtBrl(ceil))}</text>
    <text x="6" y="${padT + plotH}" fill="#94a3b8" font-size="10">${escapeHtml(fmtBrl(floor))}</text>
    ${bars}
  </svg>`;
}

function buildTimeOfDaySection(analysis) {
  const winner = analysis.cheapestSlot;
  const winnerPeriod = analysis.cheapestPeriod;
  const minGlobal = winner ? winner.minBestTotal : null;

  const bannerHtml = winner
    ? `<div class="winner-banner">
        <div>
          <div class="winner-eyebrow">🏆 Melhor horário registrado até agora (Horário de Brasília)</div>
          <div class="winner-main">${escapeHtml(winner.slotLabel)} — <strong>${escapeHtml(fmtBrl(winner.minBestTotal))}</strong> <span class="winner-period">(${escapeHtml(winnerPeriod.label)})</span></div>
          <div class="winner-sub">
            Baseado em <strong>${analysis.totalSamples}</strong> consulta(s) de 30 em 30 min · Média neste horário: <strong>${escapeHtml(fmtBrl(winner.avgBestTotal))}</strong>
            ${
              analysis.maxSavingsByTime > 0
                ? ` · Economia de até <strong>${escapeHtml(fmtBrl(analysis.maxSavingsByTime))}</strong> comparado ao horário mais caro (${escapeHtml(fmtBrl(analysis.maxObservedTotal))})`
                : ' · Conforme o GitHub Actions rodar a cada 30 min, todas as faixas horárias serão preenchidas automaticamente.'
            }
          </div>
        </div>
      </div>`
    : '';

  const periodCardsHtml = analysis.periods
    .map((p) => {
      const isWinner = winnerPeriod && p.key === winnerPeriod.key && p.stats;
      if (!p.stats) {
        return `
          <div class="period-card period-empty">
            <div class="period-name">${escapeHtml(p.label)}</div>
            <div class="period-val">—</div>
            <div class="period-meta">Aguardando coletas automáticas</div>
          </div>`;
      }
      return `
        <div class="period-card ${isWinner ? 'period-winner' : ''}">
          <div class="period-name">${escapeHtml(p.label)} ${isWinner ? '<span class="win-pill">🏆 Mais barato</span>' : ''}</div>
          <div class="period-val">${escapeHtml(fmtBrl(p.stats.minBestTotal))}</div>
          <div class="period-meta">Média: ${escapeHtml(fmtBrl(p.stats.avgBestTotal))} · ${p.stats.count} coleta(s)</div>
        </div>`;
    })
    .join('');

  const slotRowsHtml = analysis.slots
    .map((s) => {
      const diff = minGlobal !== null ? s.minBestTotal - minGlobal : 0;
      const diffHtml =
        diff === 0
          ? '<span class="win-pill">🏆 Melhor horário</span>'
          : `+${escapeHtml(fmtBrl(diff))}`;
      return `
        <tr data-slot="${escapeHtml(s.slot30)}" data-min="${s.minBestTotal}" data-avg="${s.avgBestTotal}">
          <td><strong>${escapeHtml(s.slotLabel)}</strong></td>
          <td><strong>${escapeHtml(fmtBrl(s.minBestTotal))}</strong></td>
          <td>${escapeHtml(fmtBrl(s.avgBestTotal))}</td>
          <td>${escapeHtml(fmtBrl(s.minOutbound))}</td>
          <td>${escapeHtml(fmtBrl(s.minReturn))}</td>
          <td>${s.count}</td>
          <td>${diffHtml}</td>
        </tr>`;
    })
    .join('');

  return `
    <div class="panel">
      <h2 style="margin-top:0;">⏰ Em Qual Horário do Dia os Voos São Mais Baratos? (Horário de Brasília)</h2>
      ${bannerHtml}
      <div class="period-grid">
        ${periodCardsHtml}
      </div>
      <div class="legend" style="margin-top:14px;">
        <span><span class="dot" style="background:#22c55e"></span>Hora(s) com menor preço</span>
        <span><span class="dot" style="background:#38bdf8"></span>Demais horas coletadas</span>
        <span><span class="dot" style="background:#475569"></span>Ainda sem coleta (00h–23h)</span>
      </div>
      ${buildHourlyBarChartSvg(analysis)}
      <div class="sort-bar">
        <span class="sort-title">Comparativo por janela de 30 em 30 minutos:</span>
        <div class="sort-actions">
          <button type="button" class="sort-btn active" id="sortByPriceBtn">🏆 Ordenar por Menor Preço</button>
          <button type="button" class="sort-btn" id="sortByTimeBtn">🕒 Ordenar por Horário</button>
        </div>
      </div>
      <table id="slotsTable">
        <thead>
          <tr>
            <th>Janela (Brasília)</th>
            <th>Menor Total (Ida+Volta)</th>
            <th>Média Total</th>
            <th>Menor Só Ida</th>
            <th>Menor Só Volta</th>
            <th>Consultas</th>
            <th>Diferença vs Melhor</th>
          </tr>
        </thead>
        <tbody>
          ${slotRowsHtml}
        </tbody>
      </table>
    </div>`;
}

function sortedSites(snapshot) {
  if (!snapshot.sites) return [];
  const hasPrice = (s) => s.available && typeof s.bestTotalBrl === 'number';
  return Object.values(snapshot.sites).sort((a, b) => {
    if (hasPrice(a) && hasPrice(b)) return a.bestTotalBrl - b.bestTotalBrl;
    if (hasPrice(a)) return -1;
    if (hasPrice(b)) return 1;
    return 0;
  });
}

function buildSitesMarkdown(snapshot) {
  const sites = sortedSites(snapshot);
  if (sites.length === 0) return '';
  const hasPrice = (s) => s.available && typeof s.bestTotalBrl === 'number';
  const rows = sites.map((s, i) => {
    const trophy = i === 0 && hasPrice(s) ? '🏆 ' : '';
    return `| ${trophy}**${s.name}** | ${fmtBrl(s.outboundBrl)} | ${fmtBrl(s.returnBrl)} | **${fmtBrl(s.bestTotalBrl)}** | ${s.note} | [Abrir](${s.url}) |`;
  });
  return [
    '### Comparativo nos Sites (Google Voos · Kayak · VoeGOL · Decolar · Vai de Promo)',
    '',
    '| Site | Só Ida (09/03) | Só Volta (25/03) | Melhor Total | Fonte / Status | Link |',
    '|---|---:|---:|---:|---|---|',
    ...rows,
  ].join('\n');
}

function buildSitesWhatsappLines(snapshot) {
  const sites = sortedSites(snapshot);
  if (sites.length === 0) return [];
  return [
    '',
    '🌐 *Comparativo por site (melhor total):*',
    ...sites.map((s) => `• ${s.name}: ${fmtBrl(s.bestTotalBrl)}${s.bestLabel ? ` (${s.bestLabel})` : ''}`),
  ];
}

function buildSitesSection(snapshot) {
  const sites = sortedSites(snapshot);
  if (sites.length === 0) return '';
  const hasPrice = (s) => s.available && typeof s.bestTotalBrl === 'number';
  const rows = sites
    .map((s, i) => {
      const winner = i === 0 && hasPrice(s);
      const links = [
        `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">Ida+Volta ↗</a>`,
        s.outboundUrl && s.outboundUrl !== s.url
          ? `<a href="${escapeHtml(s.outboundUrl)}" target="_blank" rel="noopener">Ida ↗</a>`
          : '',
        s.returnUrl && s.returnUrl !== s.url
          ? `<a href="${escapeHtml(s.returnUrl)}" target="_blank" rel="noopener">Volta ↗</a>`
          : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `
        <tr class="${winner ? 'site-winner' : ''}">
          <td><strong>${escapeHtml(s.name)}</strong> ${winner ? '<span class="win-pill">🏆 Mais barato agora</span>' : ''}</td>
          <td>${escapeHtml(fmtBrl(s.outboundBrl))}</td>
          <td>${escapeHtml(fmtBrl(s.returnBrl))}</td>
          <td><strong>${escapeHtml(fmtBrl(s.bestTotalBrl))}</strong>${s.bestLabel ? `<div class="site-note">${escapeHtml(s.bestLabel)}</div>` : ''}</td>
          <td class="site-note-cell">${escapeHtml(s.note || '')}</td>
          <td class="site-links">${links}</td>
        </tr>`;
    })
    .join('');

  return `
    <div class="panel">
      <h2 style="margin-top:0;">🌐 Comparativo nos Sites (Google Voos · Kayak · VoeGOL · Decolar · Vai de Promo)</h2>
      <table>
        <thead>
          <tr>
            <th>Site</th>
            <th>Só Ida (09/03)</th>
            <th>Só Volta (25/03)</th>
            <th>Melhor Total</th>
            <th>Fonte / Status</th>
            <th>Abrir</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>`;
}

export async function writeDashboardHtml(rootDir, snapshot, history, config) {
  const docsDir = path.join(rootDir, 'docs');
  await fs.mkdir(docsDir, { recursive: true });

  const minBest = Math.min(...history.map((h) => h.bestTotalBrl));
  const minOut = Math.min(...history.map((h) => h.outboundBrl));
  const minRet = Math.min(...history.map((h) => h.returnBrl));
  const timeAnalysis = analyzeByTimeOfDay(history);
  const recentRows = [...history]
    .reverse()
    .slice(0, 48)
    .map(
      (h) => `
      <tr>
        <td>${escapeHtml(fmtDateTimeBr(h.checkedAt))}</td>
        <td><strong>${escapeHtml(fmtBrl(h.roundTripBrl))}</strong></td>
        <td>${escapeHtml(fmtBrl(h.outboundBrl))}</td>
        <td>${escapeHtml(fmtBrl(h.returnBrl))}</td>
        <td>${escapeHtml(fmtBrl(h.separateTotalBrl))}</td>
        <td><span class="badge">${escapeHtml(fmtBrl(h.bestTotalBrl))}</span></td>
      </tr>`
    )
    .join('');

  const whatsappSummary = [
    `✈️ *Voos GOL — Porto Alegre (POA) ↔ Maceió (MCZ)*`,
    `📅 *09/03/2027 a 25/03/2027 (16 dias)* · Econômica (por adulto)`,
    ``,
    `🛫 *Ida (Ter 09/03/2027):* 05:45 POA → 12:10 MCZ (6h 25 min)`,
    `• G3 1241: 05:45 POA → 07:40 GRU (1h 55 min)`,
    `• Conexão em Guarulhos (GRU): 1h 40 min`,
    `• G3 1668: 09:20 GRU → 12:10 MCZ (2h 50 min)`,
    `• Preço agora: ${fmtBrl(snapshot.outbound.lowestPriceBrl)} (GOL direto: ${fmtBrl(snapshot.outbound.golDirectPriceBrl)})`,
    ``,
    `🛬 *Volta (Qui 25/03/2027):* 17:50 MCZ → 23:45 POA (5h 55 min)`,
    `• G3 2079: 17:50 MCZ → 20:35 GIG (2h 45 min)`,
    `• Conexão no Galeão (GIG): 1h`,
    `• G3 2092: 21:35 GIG → 23:45 POA (2h 10 min)`,
    `• Preço agora: ${fmtBrl(snapshot.returnFlight.lowestPriceBrl)} (GOL direto: ${fmtBrl(snapshot.returnFlight.golDirectPriceBrl)})`,
    ``,
    `💰 *Ida + Volta juntos:* ${fmtBrl(snapshot.roundTrip.lowestPriceBrl)}`,
    `🏆 *Melhor combinação agora:* ${snapshot.bestMode} (${fmtBrl(snapshot.bestTotalBrl)})`,
    ``,
    `🔗 *Abrir os dois voos já selecionados:*`,
    snapshot.bestUrl || snapshot.roundTrip.bookingUrl,
    ...buildSitesWhatsappLines(snapshot),
  ].join('\n');

  const runWorkflowUrl = `https://github.com/${config.repo || 'albertomateus10/voomaceio'}/actions/workflows/${config.workflowFile || 'monitorar-voos.yml'}`;
  const manualSites = [
    { name: 'Google Voos', url: snapshot.roundTrip.bookingUrl },
    ...Object.entries(config.sites || {})
      .filter(([id]) => id !== 'google')
      .map(([, s]) => ({ name: s.name, url: s.roundTripUrl })),
  ];

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(config.title)}</title>
  <style>
    :root {
      --bg: #0f172a;
      --card: #1e293b;
      --card-soft: #162033;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #f97316;
      --blue: #38bdf8;
      --green: #22c55e;
      --amber: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 20px 14px 48px;
    }
    .container { max-width: 980px; margin: 0 auto; }
    header {
      background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px;
      margin-bottom: 18px;
    }
    h1 { margin: 0 0 6px; font-size: 1.55rem; }
    .trip-meta { color: #cbd5e1; font-size: 0.96rem; font-weight: 500; }
    .subtitle { color: var(--muted); font-size: 0.88rem; margin-top: 6px; }
    .cta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin: 0 0 20px;
    }
    .btn {
      display: flex;
      align-items: center;
      justify-content: center;
      text-decoration: none;
      text-align: center;
      padding: 13px 14px;
      border-radius: 10px;
      font-weight: 700;
      font-size: 0.94rem;
      color: #0f172a;
      background: var(--blue);
      border: none;
      cursor: pointer;
      transition: transform 0.15s ease, opacity 0.15s ease;
    }
    .btn:hover { transform: translateY(-1px); opacity: 0.94; }
    .btn.primary { background: var(--accent); color: #fff; }
    .btn.secondary { background: #e2e8f0; color: #0f172a; }
    .btn.whatsapp { background: #16a34a; color: #fff; }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 15px;
    }
    .card .label { color: var(--muted); font-size: 0.83rem; }
    .card .value { font-size: 1.55rem; font-weight: 800; margin: 4px 0; }
    .card .meta { color: var(--muted); font-size: 0.81rem; }
    .flights {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 16px;
      margin-bottom: 22px;
    }
    .flight-box {
      background: var(--card);
      border: 1px solid var(--border);
      border-top: 4px solid var(--accent);
      border-radius: 14px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .flight-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      flex-wrap: wrap;
    }
    .flight-box h2 { margin: 0 0 6px; font-size: 1.02rem; color: #fdba74; }
    .flight-times { font-size: 1.25rem; font-weight: 800; }
    .meta { color: var(--muted); font-size: 0.86rem; }
    .flight-price-tag {
      background: rgba(249, 115, 22, 0.12);
      border: 1px solid rgba(249, 115, 22, 0.35);
      border-radius: 10px;
      padding: 8px 12px;
      text-align: right;
      min-width: 120px;
    }
    .tag-label { font-size: 0.74rem; color: #fdba74; text-transform: uppercase; letter-spacing: 0.03em; }
    .tag-value { font-size: 1.25rem; font-weight: 800; color: #fff; }
    .tag-sub { font-size: 0.75rem; color: var(--muted); }
    .timeline { display: flex; flex-direction: column; gap: 10px; }
    .segment {
      background: var(--card-soft);
      border: 1px solid var(--border);
      border-left: 3px solid var(--blue);
      border-radius: 10px;
      padding: 11px 12px;
    }
    .seg-top {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.82rem;
      color: var(--blue);
      font-weight: 700;
      margin-bottom: 6px;
      flex-wrap: wrap;
    }
    .seg-dur { color: #cbd5e1; font-weight: 600; }
    .seg-row {
      display: flex;
      gap: 10px;
      align-items: baseline;
      font-size: 0.9rem;
      margin: 3px 0;
    }
    .seg-time {
      font-weight: 800;
      min-width: 46px;
      color: #fff;
    }
    .seg-airport { color: #cbd5e1; }
    .layover {
      background: rgba(251, 191, 36, 0.1);
      border: 1px dashed rgba(251, 191, 36, 0.45);
      color: #fde68a;
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 0.85rem;
    }
    .flight-extras {
      font-size: 0.84rem;
      color: #cbd5e1;
      display: flex;
      flex-direction: column;
      gap: 4px;
      background: rgba(15, 23, 42, 0.45);
      border-radius: 8px;
      padding: 10px 12px;
    }
    .options-box { font-size: 0.82rem; }
    .options-title { color: var(--muted); margin-bottom: 6px; }
    .options-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .opt-pill {
      background: #0f172a;
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 4px 10px;
      color: #e2e8f0;
    }
    .btn-inline {
      display: block;
      text-align: center;
      text-decoration: none;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.14);
      border: 1px solid rgba(56, 189, 248, 0.4);
      color: var(--blue);
      font-weight: 700;
      font-size: 0.88rem;
      margin-top: auto;
    }
    .btn-inline:hover { background: rgba(56, 189, 248, 0.22); }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 20px;
      overflow-x: auto;
    }
    .legend { display: flex; gap: 18px; font-size: 0.85rem; color: var(--muted); margin-bottom: 8px; flex-wrap: wrap; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 6px; }
    .chart-svg { width: 100%; height: auto; display: block; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 600; }
    .badge {
      background: rgba(56, 189, 248, 0.16);
      color: var(--blue);
      padding: 3px 8px;
      border-radius: 999px;
      font-weight: 700;
    }
    footer {
      text-align: center;
      color: var(--muted);
      font-size: 0.82rem;
      margin-top: 8px;
    }
    .winner-banner {
      background: rgba(34, 197, 94, 0.12);
      border: 1px solid rgba(34, 197, 94, 0.4);
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 14px;
    }
    .winner-eyebrow { font-size: 0.8rem; color: #86efac; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; }
    .winner-main { font-size: 1.2rem; margin: 4px 0; color: #fff; }
    .winner-period { color: #cbd5e1; font-size: 0.95rem; font-weight: 500; }
    .winner-sub { font-size: 0.84rem; color: #cbd5e1; }
    .period-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
      gap: 10px;
    }
    .period-card {
      background: var(--card-soft);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .period-winner {
      border-color: rgba(34, 197, 94, 0.6);
      background: rgba(34, 197, 94, 0.08);
    }
    .period-empty { opacity: 0.72; }
    .period-name { font-size: 0.84rem; color: #cbd5e1; font-weight: 600; display: flex; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
    .period-val { font-size: 1.35rem; font-weight: 800; margin: 4px 0; color: #fff; }
    .period-meta { font-size: 0.78rem; color: var(--muted); }
    .win-pill {
      background: rgba(34, 197, 94, 0.2);
      color: #86efac;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 700;
    }
    .sort-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin: 14px 0 10px;
    }
    .sort-title { font-weight: 700; font-size: 0.92rem; color: #e2e8f0; }
    .sort-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .sort-btn {
      background: #0f172a;
      color: #cbd5e1;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 11px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .sort-btn.active {
      background: rgba(56, 189, 248, 0.18);
      border-color: var(--blue);
      color: var(--blue);
    }
    .btn.run { background: #8b5cf6; color: #fff; }
    .btn.manual { background: #0ea5e9; color: #fff; }
    .run-hint {
      font-size: 0.82rem;
      color: var(--muted);
      background: rgba(139, 92, 246, 0.08);
      border: 1px dashed rgba(139, 92, 246, 0.4);
      border-radius: 8px;
      padding: 8px 12px;
      margin: -8px 0 20px;
    }
    .site-winner td { background: rgba(34, 197, 94, 0.08); }
    .site-note { font-size: 0.74rem; color: var(--muted); font-weight: 400; }
    .site-note-cell { white-space: normal; min-width: 180px; font-size: 0.8rem; color: #cbd5e1; }
    .site-links { white-space: normal; font-size: 0.82rem; }
    .site-links a { color: var(--blue); text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>✈️ ${escapeHtml(config.title)}</h1>
      <div class="trip-meta">📅 09/03/2027 a 25/03/2027 (16 dias) · GOL · Econômica · Preços por passageiro adulto</div>
      <div class="subtitle">
        Última consulta registrada: ${escapeHtml(fmtDateTimeBr(snapshot.checkedAt))} (Brasília) · Melhor opção na consulta: <strong>${escapeHtml(snapshot.bestMode)}</strong> (${escapeHtml(fmtBrl(snapshot.bestTotalBrl))})
      </div>
    </header>

    <div class="cta-grid">
      <a class="btn primary" href="${escapeHtml(snapshot.roundTrip.bookingUrl)}" target="_blank" rel="noopener">
        ✈️ Ver Preço ao Vivo: Ida + Volta (${escapeHtml(fmtBrl(snapshot.roundTrip.lowestPriceBrl))})
      </a>
      <a class="btn" href="${escapeHtml(snapshot.outbound.bookingUrl)}" target="_blank" rel="noopener">
        🛫 Ver Só Ida 09/03 (${escapeHtml(fmtBrl(snapshot.outbound.lowestPriceBrl))})
      </a>
      <a class="btn secondary" href="${escapeHtml(snapshot.returnFlight.bookingUrl)}" target="_blank" rel="noopener">
        🛬 Ver Só Volta 25/03 (${escapeHtml(fmtBrl(snapshot.returnFlight.lowestPriceBrl))})
      </a>
      <button class="btn whatsapp" id="copyWhatsappBtn" type="button">
        📲 Copiar Resumo para WhatsApp
      </button>
      <a class="btn run" href="${escapeHtml(runWorkflowUrl)}" target="_blank" rel="noopener">
        ▶️ Executar Busca Agora
      </a>
      <button class="btn manual" id="openAllSitesBtn" type="button">
        🔎 Abrir os ${manualSites.length} Sites (consulta manual)
      </button>
    </div>
    <div class="run-hint" id="runHint">
      ▶️ <strong>Executar Busca Agora</strong> abre a página do robô no GitHub: toque em <strong>Run workflow</strong> (botão verde) e em ~2 minutos esta página é atualizada com os preços novos. Exige estar logado no GitHub como dono do repositório.
    </div>

    <div class="cards">
      <div class="card">
        <div class="label">Melhor Total (Ida + Volta)</div>
        <div class="value">${escapeHtml(fmtBrl(snapshot.bestTotalBrl))}</div>
        <div class="meta">Menor já visto: ${escapeHtml(fmtBrl(minBest))}</div>
      </div>
      <div class="card">
        <div class="label">Ida + Volta Juntos</div>
        <div class="value">${escapeHtml(fmtBrl(snapshot.roundTrip.lowestPriceBrl))}</div>
        <div class="meta">Direto na GOL: ${escapeHtml(fmtBrl(snapshot.roundTrip.golDirectPriceBrl))}</div>
      </div>
      <div class="card">
        <div class="label">Só Ida (09/03/2027)</div>
        <div class="value">${escapeHtml(fmtBrl(snapshot.outbound.lowestPriceBrl))}</div>
        <div class="meta">Print inicial: ${escapeHtml(fmtBrl(config.outbound.referencePriceBrl))} · Mín: ${escapeHtml(fmtBrl(minOut))}</div>
      </div>
      <div class="card">
        <div class="label">Só Volta (25/03/2027)</div>
        <div class="value">${escapeHtml(fmtBrl(snapshot.returnFlight.lowestPriceBrl))}</div>
        <div class="meta">Direto GOL: ${escapeHtml(fmtBrl(snapshot.returnFlight.golDirectPriceBrl))} · Mín: ${escapeHtml(fmtBrl(minRet))}</div>
      </div>
    </div>

    ${buildSitesSection(snapshot)}

    <div class="flights">
      ${renderFlightTimelineCard('🛫', config.outbound, snapshot.outbound, 'Só Ida')}
      ${renderFlightTimelineCard('🛬', config.return, snapshot.returnFlight, 'Só Volta')}
    </div>

    ${buildTimeOfDaySection(timeAnalysis)}

    <div class="panel">
      <h2 style="margin-top:0;">📈 Evolução dos Preços (últimas 96 consultas · 48h)</h2>
      <div class="legend">
        <span><span class="dot" style="background:#38bdf8"></span>Melhor Total (Ida + Volta)</span>
        <span><span class="dot" style="background:#22c55e"></span>Só Ida (09/03)</span>
        <span><span class="dot" style="background:#f59e0b"></span>Só Volta (25/03)</span>
      </div>
      ${buildChartSvg(history)}
    </div>

    <div class="panel">
      <h2 style="margin-top:0;">🕒 Histórico Recente (últimas 48 consultas · 24h)</h2>
      <table>
        <thead>
          <tr>
            <th>Data / Hora</th>
            <th>Ida + Volta</th>
            <th>Só Ida</th>
            <th>Só Volta</th>
            <th>Soma Separada</th>
            <th>Melhor Total</th>
          </tr>
        </thead>
        <tbody>
          ${recentRows}
        </tbody>
      </table>
    </div>

    <footer>
      Dica: os botões acima abrem o Google Voos com esses dois voos já selecionados para conferir o preço em tempo real antes de comprar.
    </footer>
  </div>

  <script>
    (function () {
      var btn = document.getElementById('copyWhatsappBtn');
      var text = ${JSON.stringify(whatsappSummary)};
      if (!btn) return;
      btn.addEventListener('click', function () {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            btn.textContent = '✅ Resumo copiado! Cole no WhatsApp';
            setTimeout(function () { btn.textContent = '📲 Copiar Resumo para WhatsApp'; }, 3000);
          }).catch(fallbackCopy);
        } else {
          fallbackCopy();
        }
      });
      function fallbackCopy() {
        var ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          btn.textContent = '✅ Resumo copiado! Cole no WhatsApp';
          setTimeout(function () { btn.textContent = '📲 Copiar Resumo para WhatsApp'; }, 3000);
        } finally {
          document.body.removeChild(ta);
        }
      }
    })();

    (function () {
      var table = document.getElementById('slotsTable');
      var btnPrice = document.getElementById('sortByPriceBtn');
      var btnTime = document.getElementById('sortByTimeBtn');
      if (!table || !btnPrice || !btnTime) return;
      var tbody = table.querySelector('tbody');

      function sortRows(mode) {
        var rows = Array.prototype.slice.call(tbody.querySelectorAll('tr'));
        rows.sort(function (a, b) {
          if (mode === 'price') {
            var diff = Number(a.getAttribute('data-min')) - Number(b.getAttribute('data-min'));
            if (diff !== 0) return diff;
            var avgDiff = Number(a.getAttribute('data-avg')) - Number(b.getAttribute('data-avg'));
            if (avgDiff !== 0) return avgDiff;
          }
          return a.getAttribute('data-slot').localeCompare(b.getAttribute('data-slot'));
        });
        rows.forEach(function (r) { tbody.appendChild(r); });
        btnPrice.classList.toggle('active', mode === 'price');
        btnTime.classList.toggle('active', mode === 'time');
      }

      btnPrice.addEventListener('click', function () { sortRows('price'); });
      btnTime.addEventListener('click', function () { sortRows('time'); });
      sortRows('price');
    })();
    (function () {
      var btn = document.getElementById('openAllSitesBtn');
      var hint = document.getElementById('runHint');
      var sites = ${JSON.stringify(manualSites)};
      if (!btn) return;
      btn.addEventListener('click', function () {
        var blocked = 0;
        sites.forEach(function (s) {
          var w = window.open(s.url, '_blank', 'noopener');
          if (!w) blocked++;
        });
        if (blocked > 0 && hint) {
          hint.style.borderColor = '#f59e0b';
          hint.innerHTML = '⚠️ Seu navegador bloqueou ' + blocked + ' aba(s). Permita pop-ups para esta página e clique de novo, ou use os links da tabela <strong>Comparativo nos Sites</strong>.';
        }
      });
    })();
  </script>
</body>
</html>`;

  await fs.writeFile(path.join(docsDir, 'index.html'), html, 'utf8');
  await fs.writeFile(path.join(rootDir, 'index.html'), html, 'utf8');
  await fs.writeFile(path.join(rootDir, 'voos-maceio.html'), html, 'utf8');
}

export async function writeGitHubSummary(snapshot, evaluation, history = []) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  const timeAnalysis = analyzeByTimeOfDay(history);
  const bestTimeLine = timeAnalysis.cheapestSlot
    ? `⏰ **Melhor horário do dia até agora (Brasília):** **${timeAnalysis.cheapestSlot.slotLabel}** (**${fmtBrl(timeAnalysis.cheapestSlot.minBestTotal)}**) · Turno: **${timeAnalysis.cheapestPeriod.label}** (${history.length} coletas)`
    : '';

  const lines = [
    `## ✈️ Monitor de Voos GOL — POA ↔ MCZ`,
    `Verificado em: **${fmtDateTimeBr(snapshot.checkedAt)}**`,
    '',
    `| Modalidade | Preço Atual | Direto GOL | Abrir no Google Voos (Já Selecionado) |`,
    `|---|---:|---:|---|`,
    `| **Ida + Volta juntos** | **${fmtBrl(snapshot.roundTrip.lowestPriceBrl)}** | ${fmtBrl(snapshot.roundTrip.golDirectPriceBrl)} | [Abrir Ida + Volta](${snapshot.roundTrip.bookingUrl}) |`,
    `| **Só Ida (09/03 · 05:45→12:10)** | **${fmtBrl(snapshot.outbound.lowestPriceBrl)}** | ${fmtBrl(snapshot.outbound.golDirectPriceBrl)} | [Abrir Só Ida](${snapshot.outbound.bookingUrl}) |`,
    `| **Só Volta (25/03 · 17:50→23:45)** | **${fmtBrl(snapshot.returnFlight.lowestPriceBrl)}** | ${fmtBrl(snapshot.returnFlight.golDirectPriceBrl)} | [Abrir Só Volta](${snapshot.returnFlight.bookingUrl}) |`,
    '',
    `**Melhor opção agora:** ${snapshot.bestMode} (**${fmtBrl(snapshot.bestTotalBrl)}**)`,
    bestTimeLine,
    '',
    buildSitesMarkdown(snapshot),
    '',
    evaluation.shouldAlert
      ? `🚨 **Alerta disparado:** ${evaluation.reasons.join(' | ')}`
      : `✅ Nenhuma queda suficiente para alerta nesta verificação.`,
    '',
  ].join('\n');

  await fs.appendFile(summaryFile, lines + '\n', 'utf8');
}
