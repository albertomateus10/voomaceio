function formatBrl(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `R$ ${value.toLocaleString('pt-BR')}`;
}

function getMinFromHistory(history, selectorFn) {
  const values = history
    .map(selectorFn)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  return values.length > 0 ? Math.min(...values) : null;
}

/**
 * Avalia se os preços atuais justificam disparar um alerta de queda.
 */
export function evaluatePriceDrop(snapshot, history, config, options = {}) {
  const minDropBrl = config.alerts?.minDropBrl ?? 10;
  const targetTotalBrl = options.targetTotalBrl ?? config.alerts?.targetTotalBrl ?? null;
  const targetOutboundBrl = config.alerts?.targetOutboundBrl ?? null;
  const targetReturnBrl = config.alerts?.targetReturnBrl ?? null;
  const forceAlert = Boolean(options.forceAlert);

  const prevBestTotal = getMinFromHistory(history, (h) => h.bestTotalBrl);
  const prevRoundTrip = getMinFromHistory(history, (h) => h.roundTripBrl);
  const prevOutbound =
    getMinFromHistory(history, (h) => h.outboundBrl) ?? config.outbound.referencePriceBrl;
  const prevReturn =
    getMinFromHistory(history, (h) => h.returnBrl) ?? config.return.referencePriceBrl;

  const reasons = [];

  if (prevBestTotal !== null && snapshot.bestTotalBrl <= prevBestTotal - minDropBrl) {
    const diff = prevBestTotal - snapshot.bestTotalBrl;
    reasons.push(
      `Melhor total (Ida + Volta) caiu ${formatBrl(diff)}: de ${formatBrl(prevBestTotal)} para ${formatBrl(snapshot.bestTotalBrl)}`
    );
  }

  if (prevRoundTrip !== null && snapshot.roundTrip.lowestPriceBrl <= prevRoundTrip - minDropBrl) {
    const diff = prevRoundTrip - snapshot.roundTrip.lowestPriceBrl;
    reasons.push(
      `Ida + Volta juntos caiu ${formatBrl(diff)}: de ${formatBrl(prevRoundTrip)} para ${formatBrl(snapshot.roundTrip.lowestPriceBrl)}`
    );
  }

  if (prevOutbound !== null && snapshot.outbound.lowestPriceBrl <= prevOutbound - minDropBrl) {
    const diff = prevOutbound - snapshot.outbound.lowestPriceBrl;
    reasons.push(
      `Voo de Ida (09/03 · 05:45→12:10) caiu ${formatBrl(diff)}: de ${formatBrl(prevOutbound)} para ${formatBrl(snapshot.outbound.lowestPriceBrl)}`
    );
  }

  if (prevReturn !== null && snapshot.returnFlight.lowestPriceBrl <= prevReturn - minDropBrl) {
    const diff = prevReturn - snapshot.returnFlight.lowestPriceBrl;
    reasons.push(
      `Voo de Volta (25/03 · 17:50→23:45) caiu ${formatBrl(diff)}: de ${formatBrl(prevReturn)} para ${formatBrl(snapshot.returnFlight.lowestPriceBrl)}`
    );
  }

  if (targetTotalBrl !== null && snapshot.bestTotalBrl <= targetTotalBrl) {
    reasons.push(
      `Atingiu o preço-alvo total (${formatBrl(targetTotalBrl)}): atual ${formatBrl(snapshot.bestTotalBrl)}`
    );
  }

  if (targetOutboundBrl !== null && snapshot.outbound.lowestPriceBrl <= targetOutboundBrl) {
    reasons.push(
      `Ida atingiu o alvo (${formatBrl(targetOutboundBrl)}): atual ${formatBrl(snapshot.outbound.lowestPriceBrl)}`
    );
  }

  if (targetReturnBrl !== null && snapshot.returnFlight.lowestPriceBrl <= targetReturnBrl) {
    reasons.push(
      `Volta atingiu o alvo (${formatBrl(targetReturnBrl)}): atual ${formatBrl(snapshot.returnFlight.lowestPriceBrl)}`
    );
  }

  if (forceAlert && reasons.length === 0) {
    reasons.push(
      `Teste manual de alerta solicitado (melhor total atual: ${formatBrl(snapshot.bestTotalBrl)})`
    );
  }

  return {
    shouldAlert: reasons.length > 0,
    isForced: forceAlert,
    reasons,
    baselines: {
      prevBestTotal,
      prevRoundTrip,
      prevOutbound,
      prevReturn,
    },
  };
}

function buildAlertMessage(snapshot, evaluation, config) {
  const bestUrl = snapshot.bestUrl || snapshot.roundTrip.bookingUrl;

  const siteList = snapshot.sites
    ? Object.values(snapshot.sites)
        .filter((s) => s.available && typeof s.bestTotalBrl === 'number')
        .sort((a, b) => a.bestTotalBrl - b.bestTotalBrl)
    : [];
  const siteMarkdown = siteList.length
    ? [
        '### Preços por Site',
        ...siteList.map(
          (s) => `- **${s.name}:** ${formatBrl(s.bestTotalBrl)} (${s.bestLabel}) — [abrir](${s.url})`
        ),
        '',
      ]
    : [];
  const sitePlain = siteList.length
    ? ['', 'Preços por site:', ...siteList.map((s) => `• ${s.name}: ${formatBrl(s.bestTotalBrl)} (${s.bestLabel})`)]
    : [];

  const headline = evaluation.isForced && evaluation.reasons.length === 1 && evaluation.reasons[0].startsWith('Teste manual')
    ? `🔔 Teste de Alerta: GOL POA ↔ MCZ por ${formatBrl(snapshot.bestTotalBrl)}`
    : `📉 Preço Baixou! GOL POA ↔ MCZ por ${formatBrl(snapshot.bestTotalBrl)}`;

  const markdown = [
    `## ${headline}`,
    '',
    '**Motivos do alerta:**',
    ...evaluation.reasons.map((r) => `- ${r}`),
    '',
    '### Preços Encontrados Agora',
    `- **Ida + Volta juntos:** ${formatBrl(snapshot.roundTrip.lowestPriceBrl)} (GOL direto: ${formatBrl(snapshot.roundTrip.golDirectPriceBrl)})`,
    `- **Só Ida (09/03 · 05:45 → 12:10):** ${formatBrl(snapshot.outbound.lowestPriceBrl)} (referência do print: ${formatBrl(config.outbound.referencePriceBrl)})`,
    `- **Só Volta (25/03 · 17:50 → 23:45):** ${formatBrl(snapshot.returnFlight.lowestPriceBrl)}`,
    `- **Soma separados:** ${formatBrl(snapshot.separateTotalBrl)}`,
    `- **Melhor opção agora:** ${snapshot.bestMode} (**${formatBrl(snapshot.bestTotalBrl)}**)`,
    '',
    ...siteMarkdown,
    '### Abrir Voos Já Selecionados (1 clique)',
    `- [✈️ Abrir Ida + Volta Já Selecionados no Google Flights](${snapshot.roundTrip.bookingUrl})`,
    `- [🛫 Abrir Só Ida (09/03 05:45→12:10)](${snapshot.outbound.bookingUrl})`,
    `- [🛬 Abrir Só Volta (25/03 17:50→23:45)](${snapshot.returnFlight.bookingUrl})`,
    '',
    `_Verificado em: ${new Date(snapshot.checkedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}_`,
  ].join('\n');

  const plainText = [
    headline,
    '',
    ...evaluation.reasons.map((r) => `• ${r}`),
    '',
    `Ida + Volta juntos: ${formatBrl(snapshot.roundTrip.lowestPriceBrl)}`,
    `Só Ida (09/03 05:45→12:10): ${formatBrl(snapshot.outbound.lowestPriceBrl)}`,
    `Só Volta (25/03 17:50→23:45): ${formatBrl(snapshot.returnFlight.lowestPriceBrl)}`,
    `Melhor opção: ${snapshot.bestMode} (${formatBrl(snapshot.bestTotalBrl)})`,
    ...sitePlain,
    '',
    `Abrir voos selecionados: ${bestUrl}`,
  ].join('\n');

  return { headline, markdown, plainText, bestUrl };
}

async function sendGitHubIssueAlert(message) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    return { channel: 'github_issue', sent: false, reason: 'Sem GITHUB_TOKEN ou GITHUB_REPOSITORY (execução local).' };
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'voomaceio',
  };

  // Garante que a label exista (ignora se já existir)
  await fetch(`https://api.github.com/repos/${repo}/labels`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'alerta-preco-voo',
      color: '0e8a16',
      description: 'Alertas automáticos de queda de preço dos voos',
    }),
  }).catch(() => {});

  // Procura issue aberta existente com a label para manter tudo organizado e notificar por comentário
  const listRes = await fetch(
    `https://api.github.com/repos/${repo}/issues?state=open&labels=alerta-preco-voo&per_page=5`,
    { headers }
  );

  if (!listRes.ok) {
    throw new Error(`GitHub Issues list falhou (${listRes.status}): ${await listRes.text()}`);
  }

  const existing = await listRes.json();
  if (Array.isArray(existing) && existing.length > 0) {
    const issueNumber = existing[0].number;
    // Atualiza título da issue com o novo preço
    await fetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ title: message.headline }),
    });
    // Comenta na issue para disparar notificação por e-mail do GitHub
    const commentRes = await fetch(
      `https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ body: message.markdown }),
      }
    );
    if (!commentRes.ok) {
      throw new Error(`GitHub Issue comment falhou (${commentRes.status}): ${await commentRes.text()}`);
    }
    return { channel: 'github_issue', sent: true, issueNumber };
  }

  const createRes = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: message.headline,
      body: message.markdown,
      labels: ['alerta-preco-voo'],
    }),
  });

  if (!createRes.ok) {
    throw new Error(`GitHub Issue create falhou (${createRes.status}): ${await createRes.text()}`);
  }

  const created = await createRes.json();
  return { channel: 'github_issue', sent: true, issueNumber: created.number };
}

async function sendNtfyAlert(message) {
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!topic) return { channel: 'ntfy', sent: false, reason: 'NTFY_TOPIC não configurado.' };

  const server = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
  const res = await fetch(`${server}/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      Title: message.headline,
      Priority: 'high',
      Tags: 'airplane,chart_with_downwards_trend',
      Click: message.bestUrl,
      Actions: `view, Abrir Voos Selecionados, ${message.bestUrl}`,
    },
    body: message.plainText,
  });

  if (!res.ok) {
    throw new Error(`ntfy falhou (${res.status}): ${await res.text()}`);
  }
  return { channel: 'ntfy', sent: true };
}

async function sendTelegramAlert(message, snapshot) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return { channel: 'telegram', sent: false, reason: 'TELEGRAM_BOT_TOKEN/CHAT_ID não configurados.' };
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message.plainText,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✈️ Abrir Ida + Volta Selecionados', url: snapshot.roundTrip.bookingUrl }],
          [
            { text: '🛫 Só Ida (09/03)', url: snapshot.outbound.bookingUrl },
            { text: '🛬 Só Volta (25/03)', url: snapshot.returnFlight.bookingUrl },
          ],
        ],
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Telegram falhou (${res.status}): ${await res.text()}`);
  }
  return { channel: 'telegram', sent: true };
}

async function sendDiscordAlert(message) {
  const webhookUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    return { channel: 'discord', sent: false, reason: 'DISCORD_WEBHOOK_URL não configurado.' };
  }

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: message.markdown.slice(0, 1950),
    }),
  });

  if (!res.ok) {
    throw new Error(`Discord falhou (${res.status}): ${await res.text()}`);
  }
  return { channel: 'discord', sent: true };
}

/**
 * Envia alertas pelos canais configurados sempre que houver queda (ou teste forçado).
 */
export async function dispatchAlerts(snapshot, evaluation, config) {
  if (!evaluation.shouldAlert) {
    return { alerted: false, results: [] };
  }

  const message = buildAlertMessage(snapshot, evaluation, config);
  const senders = [
    () => sendGitHubIssueAlert(message),
    () => sendNtfyAlert(message),
    () => sendTelegramAlert(message, snapshot),
    () => sendDiscordAlert(message),
  ];

  const results = [];
  for (const send of senders) {
    try {
      results.push(await send());
    } catch (err) {
      results.push({ sent: false, error: err.message });
    }
  }

  return { alerted: true, message, results };
}
