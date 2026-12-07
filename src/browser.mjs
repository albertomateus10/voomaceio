import { chromium } from 'playwright';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

/**
 * Inicializa o navegador Chromium tentando primeiro o binário do Playwright
 * (usado no GitHub Actions) e fazendo fallback para Chrome ou Edge instalados no Windows.
 */
export async function launchBrowser(options = {}) {
  const headless = options.headless ?? true;
  const launchArgs = [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--disable-dev-shm-usage',
  ];

  const attempts = [
    { headless, args: launchArgs },
    { channel: 'chrome', headless, args: launchArgs },
    { channel: 'msedge', headless, args: launchArgs },
  ];

  let lastError;
  for (const attempt of attempts) {
    try {
      return await chromium.launch(attempt);
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Não foi possível iniciar Chromium, Chrome ou Edge: ${lastError?.message || lastError}`
  );
}

/**
 * Cria um contexto limpo configurado para o Google Flights em pt-BR / BRL / São Paulo
 * já com o cookie SOCS para evitar bloqueio por banner de consentimento.
 */
export async function createCleanContext(browser) {
  const context = await browser.newContext({
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    userAgent: DEFAULT_USER_AGENT,
    viewport: { width: 1366, height: 900 },
    extraHTTPHeaders: {
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    },
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  await context.addCookies([
    {
      name: 'SOCS',
      value: 'CAISHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg',
      domain: '.google.com',
      path: '/',
    },
    {
      name: 'CONSENT',
      value: 'PENDING+987',
      domain: '.google.com',
      path: '/',
    },
  ]);

  return context;
}

/**
 * Caso o Google redirecione para a tela de consentimento (comum em IPs de nuvem),
 * clica automaticamente no botão de aceitar ou rejeitar tudo.
 */
export async function dismissConsentIfNeeded(page) {
  const url = page.url();
  if (!url.includes('consent.google.com') && !(await page.locator('form[action*="consent"]').count())) {
    return false;
  }

  const buttonPatterns = [
    /aceitar tudo/i,
    /accept all/i,
    /rejeitar tudo/i,
    /reject all/i,
    /concordo/i,
    /i agree/i,
  ];

  for (const pattern of buttonPatterns) {
    const btn = page.getByRole('button', { name: pattern }).first();
    if (await btn.count().catch(() => 0)) {
      await btn.click({ timeout: 5000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await page.waitForTimeout(1500);
      return true;
    }
  }

  return false;
}
