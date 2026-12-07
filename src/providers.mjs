function parseBrlInt(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/\u00a0/g, ' ').trim();
  // Formato com centavos (ex: "1.078,72" ou "822,59")
  const decimalMatch = cleaned.match(/(\d{1,3}(?:\.\d{3})*|\d+),(\d{2})/);
  if (decimalMatch) {
    const intPart = parseInt(decimalMatch[1].replace(/\./g, ''), 10);
    const decPart = parseInt(decimalMatch[2], 10);
    const val = Math.round(intPart + decPart / 100);
    return Number.isFinite(val) && val > 50 ? val : null;
  }
  const intMatch = cleaned.match(/(\d{1,3}(?:\.\d{3})*|\d+)/);
  if (!intMatch) return null;
  const val = parseInt(intMatch[1].replace(/\./g, ''), 10);
  return Number.isFinite(val) && val > 50 ? val : null;
}

function hasAntiBotGate(title = '', text = '') {
  const sample = `${title} ${text.slice(0, 1500)}`;
  return /captcha|verify you are human|confirme que voc[eê] [eé] humano|attention required|cloudflare|security check|access denied|are you a robot/i.test(
    sample
  );
}

function findPartnerPrice(googleLeg, partnerRegex) {
  const opts = googleLeg?.bookingOptions || [];
  const matches = opts.filter((o) => partnerRegex.test(o.provider) && typeof o.price === 'number');
  if (matches.length === 0) return null;
  return Math.min(...matches.map((m) => m.price));
}

function buildTimeRegex(timeStr) {
  // Permite "05:45" ou "5:45"
  const [h, m] = timeStr.split(':');
  const hNoZero = h.startsWith('0') ? `0?${h.slice(1)}` : h;
  return new RegExp(`\\b${hNoZero}:${m}\\b`);
}

function computeBestForSite(roundTripBrl, outboundBrl, returnBrl) {
  const separate =
    typeof outboundBrl === 'number' && typeof returnBrl === 'number'
      ? outboundBrl + returnBrl
      : null;

  if (typeof roundTripBrl === 'number' && separate !== null) {
    if (roundTripBrl <= separate) {
      return { bestTotalBrl: roundTripBrl, bestLabel: 'Ida + Volta juntos' };
    }
    return { bestTotalBrl: separate, bestLabel: 'Só Ida + Só Volta' };
  }
  if (typeof roundTripBrl === 'number') {
    return { bestTotalBrl: roundTripBrl, bestLabel: 'Ida + Volta juntos' };
  }
  if (separate !== null) {
    return { bestTotalBrl: separate, bestLabel: 'Só Ida + Só Volta' };
  }
  return { bestTotalBrl: null, bestLabel: null };
}

async function scrapeKayakPage(context, url, requiredTimes) {
  const page = await context.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    if (resp && resp.status() >= 400) {
      return { blocked: true, price: null, reason: `HTTP ${resp.status()}` };
    }

    const timePatterns = requiredTimes.map((t) => buildTimeRegex(t).source);

    // Aguarda carregamento progressivo do Kayak (máx. 15s)
    await page
      .waitForFunction(
        (patterns) => {
          const regexes = patterns.map((p) => new RegExp(p));
          const nodes = Array.from(document.querySelectorAll('.nrc6, [role="group"]'));
          return nodes.some((el) => {
            const txt = (el.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
            return /R\$\s*[\d.]+/.test(txt) && regexes.every((rx) => rx.test(txt));
          });
        },
        timePatterns,
        { timeout: 15000 }
      )
      .catch(() => {});

    await page.waitForTimeout(1500);
    const title = await page.title().catch(() => '');
    const bodyText = await page.evaluate(() => document.body?.innerText || '');
    if (hasAntiBotGate(title, bodyText)) {
      return { blocked: true, price: null, reason: 'Bloqueio anti-bot no IP atual' };
    }

    const cards = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('.nrc6, [role="group"]'))
        .map((el) => (el.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
        .filter((t) => /R\$\s*[\d.]+/.test(t));
    });

    const regexes = requiredTimes.map(buildTimeRegex);
    const matchedPrices = [];
    for (const card of cards) {
      if (regexes.every((rx) => rx.test(card))) {
        const m = card.match(/R\$\s*([\d.]+)/);
        const val = m ? parseBrlInt(m[1]) : null;
        if (val !== null) matchedPrices.push(val);
      }
    }

    return {
      blocked: false,
      price: matchedPrices.length > 0 ? Math.min(...matchedPrices) : null,
      reason: matchedPrices.length > 0 ? 'ok' : 'Voo não listado na janela',
    };
  } catch (err) {
    return { blocked: false, price: null, reason: err.message };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function checkKayak(context, config) {
  const siteCfg = config.sites.kayak;
  const out = config.outbound;
  const ret = config.return;

  const [rtRes, outRes, retRes] = await Promise.all([
    scrapeKayakPage(context, siteCfg.roundTripUrl, [
      out.departureTime,
      out.arrivalTime,
      ret.departureTime,
      ret.arrivalTime,
    ]),
    scrapeKayakPage(context, siteCfg.outboundUrl, [out.departureTime, out.arrivalTime]),
    scrapeKayakPage(context, siteCfg.returnUrl, [ret.departureTime, ret.arrivalTime]),
  ]);

  const { bestTotalBrl, bestLabel } = computeBestForSite(rtRes.price, outRes.price, retRes.price);
  const available = bestTotalBrl !== null || outRes.price !== null || retRes.price !== null;

  let note = 'Consulta direta no Kayak (pré-filtrado GOL)';
  if (!available) {
    note =
      rtRes.blocked || outRes.blocked
        ? 'Bloqueio anti-bot no IP atual (abra pelo link direto)'
        : 'Sem preço na rodada atual (abra pelo link direto)';
  }

  return {
    id: 'kayak',
    name: siteCfg.name,
    available,
    roundTripBrl: rtRes.price,
    outboundBrl: outRes.price,
    returnBrl: retRes.price,
    bestTotalBrl,
    bestLabel,
    url: siteCfg.roundTripUrl,
    outboundUrl: siteCfg.outboundUrl,
    returnUrl: siteCfg.returnUrl,
    note,
  };
}

async function scrapeVoeGolOneWay(context, url, depTime, arrTime) {
  const page = await context.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    if (resp && resp.status() >= 400) {
      return { blocked: true, price: null };
    }

    await page
      .waitForFunction(
        (dep) => {
          const txt = document.body?.innerText || '';
          return txt.includes(dep) && /BRL\s*[\d.,]+/i.test(txt);
        },
        depTime,
        { timeout: 15000 }
      )
      .catch(() => {});

    await page.waitForTimeout(1500);
    const title = await page.title().catch(() => '');
    const rawText = await page.evaluate(() => document.body?.innerText || '');
    if (hasAntiBotGate(title, rawText)) {
      return { blocked: true, price: null };
    }

    const text = rawText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const depRx = new RegExp(
      `${depTime}[\\s\\S]{0,220}?${arrTime}[\\s\\S]{0,160}?BRL\\s*([\\d.]+,\\d{2})`,
      'i'
    );
    const match = text.match(depRx);
    if (match) {
      return { blocked: false, price: parseBrlInt(match[1]) };
    }

    return { blocked: false, price: null };
  } catch {
    return { blocked: false, price: null };
  } finally {
    await page.close().catch(() => {});
  }
}

export async function checkVoeGol(context, config, googleSnapshot) {
  const siteCfg = config.sites.voegol;
  const out = config.outbound;
  const ret = config.return;

  const [outDirect, retDirect] = await Promise.all([
    scrapeVoeGolOneWay(context, siteCfg.outboundUrl, out.departureTime, out.arrivalTime),
    scrapeVoeGolOneWay(context, siteCfg.returnUrl, ret.departureTime, ret.arrivalTime),
  ]);

  const googleGolRt = googleSnapshot.roundTrip?.golDirectPriceBrl ?? null;
  const googleGolOut = googleSnapshot.outbound?.golDirectPriceBrl ?? null;
  const googleGolRet = googleSnapshot.returnFlight?.golDirectPriceBrl ?? null;

  const directHit = outDirect.price !== null || retDirect.price !== null;
  const outboundBrl = outDirect.price ?? googleGolOut;
  const returnBrl = retDirect.price ?? googleGolRet;
  const roundTripBrl = googleGolRt;

  const { bestTotalBrl, bestLabel } = computeBestForSite(roundTripBrl, outboundBrl, returnBrl);
  const available = bestTotalBrl !== null;

  const note = directHit
    ? 'Site oficial b2c.voegol.com.br (+ tarifa direta GOL)'
    : 'Tarifa oficial GOL (via integração direta no Google Voos)';

  return {
    id: 'voegol',
    name: siteCfg.name,
    available,
    roundTripBrl,
    outboundBrl,
    returnBrl,
    bestTotalBrl,
    bestLabel,
    url: siteCfg.roundTripUrl,
    outboundUrl: siteCfg.outboundUrl,
    returnUrl: siteCfg.returnUrl,
    note,
  };
}

export async function checkDecolar(context, config, googleSnapshot) {
  const siteCfg = config.sites.decolar;
  let roundTripBrl = findPartnerPrice(googleSnapshot.roundTrip, /decolar/i);
  const outboundBrl = findPartnerPrice(googleSnapshot.outbound, /decolar/i);
  const returnBrl = findPartnerPrice(googleSnapshot.returnFlight, /decolar/i);
  let directHit = false;

  // Se o Google Voos não trouxe o preço Ida+Volta da Decolar, tenta consulta direta rápida
  if (roundTripBrl === null) {
    const page = await context.newPage();
    try {
      const resp = await page.goto(siteCfg.roundTripUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      if (resp && resp.status() < 400) {
        await page.waitForTimeout(5000);
        const title = await page.title().catch(() => '');
        const text = (await page.evaluate(() => document.body?.innerText || ''))
          .replace(/\u00a0/g, ' ')
          .replace(/\s+/g, ' ');
        if (!hasAntiBotGate(title, text) && text.includes('05:45') && text.includes('17:50')) {
          const m = text.match(/05:45[\s\S]{0,400}?17:50[\s\S]{0,250}?R\$\s*([\d.]+)/);
          if (m) {
            roundTripBrl = parseBrlInt(m[1]);
            directHit = roundTripBrl !== null;
          }
        }
      }
    } catch {
      // Ignora bloqueio/timeout e usa o feed oficial da Decolar via Google Voos
    } finally {
      await page.close().catch(() => {});
    }
  }

  const { bestTotalBrl, bestLabel } = computeBestForSite(roundTripBrl, outboundBrl, returnBrl);
  const available = bestTotalBrl !== null || outboundBrl !== null || returnBrl !== null;

  const note = directHit
    ? 'Consulta direta Decolar'
    : available
    ? 'Tarifa Decolar (via parceiros do Google Voos)'
    : 'Site com proteção WAF (abra pelo link direto)';

  return {
    id: 'decolar',
    name: siteCfg.name,
    available,
    roundTripBrl,
    outboundBrl,
    returnBrl,
    bestTotalBrl,
    bestLabel,
    url: siteCfg.roundTripUrl,
    outboundUrl: siteCfg.outboundUrl,
    returnUrl: siteCfg.returnUrl,
    note,
  };
}

export async function checkVaiDePromo(context, config, googleSnapshot) {
  const siteCfg = config.sites.vaidepromo;
  const fromGoogleRt = findPartnerPrice(googleSnapshot.roundTrip, /vai\s*de\s*promo/i);
  const fromGoogleOut = findPartnerPrice(googleSnapshot.outbound, /vai\s*de\s*promo/i);
  const fromGoogleRet = findPartnerPrice(googleSnapshot.returnFlight, /vai\s*de\s*promo/i);

  let roundTripBrl = fromGoogleRt;
  let finalUrl = siteCfg.roundTripUrl;
  let note = 'Consulta manual no site (1 clique)';

  if (roundTripBrl === null) {
    const page = await context.newPage();
    try {
      const resp = await page.goto(siteCfg.roundTripUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 18000,
      });
      if (resp && resp.status() < 400) {
        await page.waitForTimeout(2000);
        const title = await page.title().catch(() => '');
        const body0 = await page.evaluate(() => document.body?.innerText || '');
        if (!hasAntiBotGate(title, body0)) {
          const dep = page.locator('input[name="departure"]:visible').first();
          await dep.click({ timeout: 3000 });
          await dep.fill('POA');
          await page.waitForTimeout(1000);
          await page
            .locator('button[id^="option-"]:visible')
            .filter({ hasText: /POA|Salgado/i })
            .first()
            .click({ timeout: 3000 });

          const arr = page.locator('input[name="arrival"]:visible').first();
          await arr.click({ timeout: 3000 });
          await arr.fill('MCZ');
          await page.waitForTimeout(1000);
          await page
            .locator('button[id^="option-"]:visible')
            .filter({ hasText: /MCZ|Zumbi/i })
            .first()
            .click({ timeout: 3000 });

          await page.locator('input[name="departureDate"]:visible').first().click({ timeout: 3000 });
          await page.waitForTimeout(500);

          for (let step = 0; step < 5; step++) {
            const hasMarch = await page.evaluate(() =>
              /Março\s*2027/i.test(document.body?.innerText || '')
            );
            if (hasMarch) break;
            const nextBtn = page.locator('[class*="rightButton"]:visible').first();
            if (!(await nextBtn.count())) break;
            await nextBtn.click({ timeout: 2000 }).catch(() => {});
            await page.waitForTimeout(350);
          }

          const marchMonth = page
            .locator('div')
            .filter({ hasText: /Março\s*2027/i })
            .filter({ hasText: /\b25\b/ })
            .last();

          const day9 = marchMonth.locator('button:visible', { hasText: /^9$/ }).first();
          const day25 = marchMonth.locator('button:visible', { hasText: /^25$/ }).first();
          if ((await day9.count()) && (await day25.count())) {
            await day9.click({ timeout: 2000 });
            await page.waitForTimeout(250);
            await day25.click({ timeout: 2000 });
            await page.waitForTimeout(350);

            const newPagePromise = context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
            await page.getByRole('button', { name: /Encontrar voos/i }).first().click({ timeout: 3000 });
            await page.waitForTimeout(900);

            const contBtn = page.getByText(/Continuar sem benef/i).first();
            if (await contBtn.count()) {
              await contBtn.click({ timeout: 2500 }).catch(() => {});
            }

            const newTab = await newPagePromise;
            const resultPage = newTab || page;
            await resultPage.waitForTimeout(7000);

            const resUrl = resultPage.url();
            if (resUrl && resUrl !== siteCfg.roundTripUrl) {
              finalUrl = resUrl;
            }
            const resText = (await resultPage.evaluate(() => document.body?.innerText || ''))
              .replace(/\u00a0/g, ' ')
              .replace(/\s+/g, ' ');

            if (resText.includes('05:45') && resText.includes('17:50')) {
              const m = resText.match(/05:45[\s\S]{0,450}?17:50[\s\S]{0,300}?R\$\s*([\d.]+)/);
              if (m) {
                roundTripBrl = parseBrlInt(m[1]);
                if (roundTripBrl !== null) {
                  note = 'Consulta direta no Vai de Promo';
                }
              }
            }
            if (newTab) await newTab.close().catch(() => {});
          }
        } else {
          note = 'Bloqueio anti-bot no IP atual (abra pelo link direto)';
        }
      }
    } catch {
      note = 'Consulta manual no site (1 clique)';
    } finally {
      await page.close().catch(() => {});
    }
  } else {
    note = 'Tarifa Vai de Promo (via parceiros do Google Voos)';
  }

  const { bestTotalBrl, bestLabel } = computeBestForSite(
    roundTripBrl,
    fromGoogleOut,
    fromGoogleRet
  );
  const available = bestTotalBrl !== null;

  return {
    id: 'vaidepromo',
    name: siteCfg.name,
    available,
    roundTripBrl,
    outboundBrl: fromGoogleOut,
    returnBrl: fromGoogleRet,
    bestTotalBrl,
    bestLabel,
    url: finalUrl,
    outboundUrl: finalUrl,
    returnUrl: finalUrl,
    note,
  };
}

export async function collectAllSitePrices(context, config, googleSnapshot) {
  const googleRt = googleSnapshot.roundTrip.lowestPriceBrl;
  const googleOut = googleSnapshot.outbound.lowestPriceBrl;
  const googleRet = googleSnapshot.returnFlight.lowestPriceBrl;
  const googleBest = computeBestForSite(googleRt, googleOut, googleRet);

  const googleSite = {
    id: 'google',
    name: config.sites.google.name,
    available: true,
    roundTripBrl: googleRt,
    outboundBrl: googleOut,
    returnBrl: googleRet,
    bestTotalBrl: googleBest.bestTotalBrl,
    bestLabel: googleBest.bestLabel,
    url: googleSnapshot.roundTrip.bookingUrl,
    outboundUrl: googleSnapshot.outbound.bookingUrl,
    returnUrl: googleSnapshot.returnFlight.bookingUrl,
    note: 'Google Voos (voos já selecionados)',
  };

  const [kayak, voegol, decolar, vaidepromo] = await Promise.all([
    checkKayak(context, config),
    checkVoeGol(context, config, googleSnapshot),
    checkDecolar(context, config, googleSnapshot),
    checkVaiDePromo(context, config, googleSnapshot),
  ]);

  return {
    google: googleSite,
    kayak,
    voegol,
    decolar,
    vaidepromo,
  };
}
