import { createCleanContext, dismissConsentIfNeeded, launchBrowser } from './browser.mjs';
import { collectAllSitePrices } from './providers.mjs';

/**
 * Expande "Mais X opções de reserva" no Google Voos para capturar todas as agências parceiras.
 */
async function countBookingOptions(page) {
  return page
    .evaluate(() => ((document.body?.innerText || '').match(/Reserve com/gi) || []).length)
    .catch(() => 0);
}

async function expandBookingOptions(page) {
  // As agências parceiras carregam de forma assíncrona: aguarda a lista estabilizar (máx. ~7s)
  let previous = -1;
  for (let i = 0; i < 7; i++) {
    const current = await countBookingOptions(page);
    if (current === previous && current > 1) break;
    previous = current;
    await page.waitForTimeout(1000);
  }

  await page
    .getByText(/Mais \d+ opç/i)
    .first()
    .click({ timeout: 2000 })
    .catch(() => {});
  await page.waitForTimeout(1000);
}

/**
 * Converte string de preço BRL (ex: "R$\u00a01.824") em número inteiro (1824).
 */
export function parseBrlNumber(raw) {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits) return null;
  const num = parseInt(digits, 10);
  return Number.isFinite(num) && num > 50 ? num : null;
}

/**
 * Extrai todos os preços em R$ de um texto normalizado.
 */
export function extractAllBrlPrices(text) {
  const normalized = (text || '').replace(/\u00a0/g, ' ');
  const matches = [...normalized.matchAll(/R\$\s*([\d.]+)/g)];
  return matches
    .map((m) => parseBrlNumber(m[1]))
    .filter((n) => n !== null);
}

/**
 * Analisa o texto da página /travel/flights/booking para extrair:
 * - menor preço total exibido no topo
 * - preço direto na Gol ("Reserve com a Gol")
 * - lista de opções de reserva encontradas
 */
function parseBookingPageText(bodyText, expectedFlights) {
  const normalized = bodyText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

  const matchesAllFlights = expectedFlights.every(
    (f) =>
      normalized.includes(f.departureTime) &&
      normalized.includes(f.arrivalTime) &&
      /gol/i.test(normalized)
  );

  if (!matchesAllFlights) {
    return { valid: false, reason: 'Horários esperados não encontrados na página de reserva.' };
  }

  // Padrão principal do cabeçalho da página de reserva do Google Voos
  const totalMatch = normalized.match(/R\$\s*([\d.]+)\s*(?:Menor preço total|Lowest total price)/i);
  let lowestTotal = totalMatch ? parseBrlNumber(totalMatch[1]) : null;

  // Extrair opções de reserva (ex: "Reserve com a GolCompanhia aérea R$ 1.001")
  const bookingOptions = [];
  const optionRegex = /Reserve com (?:a |o )?(.+?)\s+R\$\s*([\d.]+)/gi;
  let m;
  while ((m = optionRegex.exec(normalized)) !== null) {
    const provider = m[1].replace(/Companhia aérea/i, ' (Companhia aérea)').trim();
    const price = parseBrlNumber(m[2]);
    if (price !== null) {
      bookingOptions.push({ provider, price });
    }
  }

  if (lowestTotal === null && bookingOptions.length > 0) {
    lowestTotal = Math.min(...bookingOptions.map((o) => o.price));
  }

  // Último recurso se nenhum dos padrões acima casar, mas há preços no bloco inicial
  if (lowestTotal === null) {
    const headPrices = extractAllBrlPrices(normalized.slice(0, 600));
    if (headPrices.length > 0) {
      lowestTotal = headPrices[0];
    }
  }

  if (lowestTotal === null) {
    return { valid: false, reason: 'Não foi possível extrair o preço em R$ na página de reserva.' };
  }

  const golOption = bookingOptions.find((o) => /\bgol\b/i.test(o.provider));

  return {
    valid: true,
    lowestPriceBrl: lowestTotal,
    golDirectPriceBrl: golOption ? golOption.price : lowestTotal,
    bookingOptions,
  };
}

async function listFlightCards(page) {
  await page.waitForTimeout(3500);
  return page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('li, [role="listitem"]'));
    return els
      .map((el, idx) => ({
        idx,
        text: (el.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
      }))
      .filter((item) => item.text.includes('R$') && /\d{2}:\d{2}/.test(item.text));
  });
}

async function selectFlightCard(page, flight) {
  const cards = await listFlightCards(page);
  const match = cards.find(
    (c) =>
      c.text.includes(flight.departureTime) &&
      c.text.includes(flight.arrivalTime) &&
      new RegExp(flight.airline, 'i').test(c.text)
  );

  if (!match) {
    throw new Error(
      `Voo ${flight.from}→${flight.to} (${flight.departureTime}–${flight.arrivalTime} ${flight.airline}) não encontrado na lista.`
    );
  }

  const locator = page.locator('li, [role="listitem"]').nth(match.idx);
  await locator.scrollIntoViewIfNeeded();
  await locator.click({ force: true });
  await page.waitForTimeout(3500);
}

/**
 * Tenta ler diretamente da URL pré-selecionada de reserva; se falhar,
 * cai no fallback via busca por query e seleciona os voos pelos horários exatos.
 */
async function checkFlightTarget(context, { label, bookingUrl, searchQuery, expectedFlights }) {
  const page = await context.newPage();
  try {
    // 1) Tentativa direta via bookingUrl pré-selecionada
    await page.goto(bookingUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await dismissConsentIfNeeded(page);

    await page
      .waitForFunction(
        () => document.body && /R\$\s*[\d.]+/.test(document.body.innerText || ''),
        { timeout: 15000 }
      )
      .catch(() => {});
    await page.waitForTimeout(2500);
    await expandBookingOptions(page);

    const bodyText = await page.evaluate(() => document.body.innerText || '');
    const parsed = parseBookingPageText(bodyText, expectedFlights);
    if (parsed.valid) {
      return {
        label,
        source: 'booking_url',
        bookingUrl,
        ...parsed,
      };
    }

    // 2) Fallback: buscar pela query e clicar nos voos exatos
    const searchUrl = `https://www.google.com/travel/flights?q=${encodeURIComponent(
      searchQuery
    )}&curr=BRL&gl=BR&hl=pt-BR`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await dismissConsentIfNeeded(page);
    await page.waitForTimeout(3500);

    for (const leg of expectedFlights) {
      await selectFlightCard(page, leg);
    }

    await page
      .waitForFunction(
        () => document.body && /Opções de reserva|Reserve com/i.test(document.body.innerText || ''),
        { timeout: 15000 }
      )
      .catch(() => {});
    await page.waitForTimeout(2000);
    await expandBookingOptions(page);

    const fallbackText = await page.evaluate(() => document.body.innerText || '');
    const fallbackParsed = parseBookingPageText(fallbackText, expectedFlights);
    if (!fallbackParsed.valid) {
      throw new Error(`${label}: ${fallbackParsed.reason}`);
    }

    const updatedUrl = page.url().replace(/&tfu=[^&]+/, '');
    return {
      label,
      source: 'search_fallback',
      bookingUrl: updatedUrl.includes('/booking') ? updatedUrl : bookingUrl,
      ...fallbackParsed,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function runSingleAttempt(config) {
  const browser = await launchBrowser({ headless: true });
  try {
    const context = await createCleanContext(browser);
    try {
      const roundTrip = await checkFlightTarget(context, {
        label: config.roundTrip.label,
        bookingUrl: config.roundTrip.bookingUrl,
        searchQuery: config.roundTrip.searchQuery,
        expectedFlights: [config.outbound, config.return],
      });

      const outbound = await checkFlightTarget(context, {
        label: config.outbound.label,
        bookingUrl: config.outbound.bookingUrl,
        searchQuery: config.outbound.searchQuery,
        expectedFlights: [config.outbound],
      });

      const returnFlight = await checkFlightTarget(context, {
        label: config.return.label,
        bookingUrl: config.return.bookingUrl,
        searchQuery: config.return.searchQuery,
        expectedFlights: [config.return],
      });

      const separateTotalBrl = outbound.lowestPriceBrl + returnFlight.lowestPriceBrl;
      const separateGolBrl = outbound.golDirectPriceBrl + returnFlight.golDirectPriceBrl;
      const googleBestTotalBrl = Math.min(roundTrip.lowestPriceBrl, separateTotalBrl);
      const googleBestMode =
        roundTrip.lowestPriceBrl <= separateTotalBrl
          ? 'Ida + Volta juntos'
          : 'Passagens separadas (Só Ida + Só Volta)';

      const baseSnapshot = { roundTrip, outbound, returnFlight };

      // Consulta os demais sites (Kayak, VoeGOL, Decolar, Vai de Promo).
      // Falha em um site nunca derruba o monitor.
      let sites = null;
      try {
        sites = await collectAllSitePrices(context, config, baseSnapshot);
      } catch (err) {
        console.warn(`Falha ao consultar sites adicionais: ${err.message}`);
      }

      let bestTotalBrl = googleBestTotalBrl;
      let bestMode = googleBestMode;
      let bestSiteId = 'google';
      let bestSiteName = 'Google Voos';
      let bestUrl = roundTrip.bookingUrl;

      if (sites) {
        for (const site of Object.values(sites)) {
          if (site.available && typeof site.bestTotalBrl === 'number' && site.bestTotalBrl < bestTotalBrl) {
            bestTotalBrl = site.bestTotalBrl;
            bestSiteId = site.id;
            bestSiteName = site.name;
            bestMode = `${site.name} — ${site.bestLabel}`;
            bestUrl = site.url;
          }
        }
      }

      return {
        checkedAt: new Date().toISOString(),
        roundTrip,
        outbound,
        returnFlight,
        separateTotalBrl,
        separateGolBrl,
        googleBestTotalBrl,
        bestTotalBrl,
        bestMode,
        bestSiteId,
        bestSiteName,
        bestUrl,
        sites,
      };
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Executa a coleta com retry automático em caso de falha transitória de rede.
 */
export async function fetchAllFlightPrices(config, maxAttempts = 2) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await runSingleAttempt(config);
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        console.warn(`Tentativa ${attempt} falhou (${err.message}). Tentando novamente...`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastError;
}
