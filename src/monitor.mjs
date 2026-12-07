import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchAlerts, evaluatePriceDrop } from './notifier.mjs';
import {
  readHistory,
  saveDataFiles,
  updateReadmeStatus,
  writeDashboardHtml,
  writeGitHubSummary,
} from './reporter.mjs';
import { fetchAllFlightPrices } from './scraper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  return {
    openAfter: args.has('--open'),
    openOnly: args.has('--open-only'),
    renderOnly: args.has('--render-only'),
    forceAlert: args.has('--force-alert') || process.env.FORCE_ALERT === 'true',
  };
}

function openUrlInBrowser(url) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], () => resolve());
      return;
    }
    if (process.platform === 'darwin') {
      execFile('open', [url], () => resolve());
      return;
    }
    execFile('xdg-open', [url], () => resolve());
  });
}

function parseOptionalInt(raw) {
  if (!raw || !String(raw).trim()) return null;
  const n = parseInt(String(raw).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function fmtBrl(n) {
  return typeof n === 'number' ? `R$ ${n.toLocaleString('pt-BR')}` : '—';
}

async function main() {
  const flags = parseArgs(process.argv);
  const configPath = path.join(ROOT_DIR, 'config.json');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));

  if (flags.openOnly) {
    console.log('Abrindo voos já selecionados no navegador...');
    console.log('Ida + Volta:', config.roundTrip.bookingUrl);
    await openUrlInBrowser(config.roundTrip.bookingUrl);
    return;
  }

  const historyPath = path.join(ROOT_DIR, 'data', 'history.json');
  const previousHistory = await readHistory(historyPath);

  if (flags.renderOnly) {
    const latestPath = path.join(ROOT_DIR, 'data', 'latest.json');
    const latestSnapshot = JSON.parse(await fs.readFile(latestPath, 'utf8'));
    const historyForRender =
      previousHistory.length > 0
        ? previousHistory
        : [
            {
              checkedAt: latestSnapshot.checkedAt,
              roundTripBrl: latestSnapshot.roundTrip.lowestPriceBrl,
              roundTripGolBrl: latestSnapshot.roundTrip.golDirectPriceBrl,
              outboundBrl: latestSnapshot.outbound.lowestPriceBrl,
              outboundGolBrl: latestSnapshot.outbound.golDirectPriceBrl,
              returnBrl: latestSnapshot.returnFlight.lowestPriceBrl,
              returnGolBrl: latestSnapshot.returnFlight.golDirectPriceBrl,
              separateTotalBrl: latestSnapshot.separateTotalBrl,
              bestTotalBrl: latestSnapshot.bestTotalBrl,
              bestMode: latestSnapshot.bestMode,
            },
          ];
    await writeDashboardHtml(ROOT_DIR, latestSnapshot, historyForRender, config);
    await updateReadmeStatus(ROOT_DIR, latestSnapshot, historyForRender, config);
    console.log('HTML atualizado em voos-maceio.html e docs/index.html.');
    if (flags.openAfter) {
      await openUrlInBrowser(path.join(ROOT_DIR, 'voos-maceio.html'));
    }
    return;
  }

  console.log('Consultando Google Voos para os 2 voos fixos (GOL POA <-> MCZ)...');
  const snapshot = await fetchAllFlightPrices(config);

  const targetTotalBrl = parseOptionalInt(process.env.TARGET_TOTAL_BRL);
  const evaluation = evaluatePriceDrop(snapshot, previousHistory, config, {
    targetTotalBrl,
    forceAlert: flags.forceAlert,
  });

  // Se o fallback atualizou alguma bookingUrl, persiste no config.json
  let configChanged = false;
  if (snapshot.roundTrip.bookingUrl !== config.roundTrip.bookingUrl) {
    config.roundTrip.bookingUrl = snapshot.roundTrip.bookingUrl;
    configChanged = true;
  }
  if (snapshot.outbound.bookingUrl !== config.outbound.bookingUrl) {
    config.outbound.bookingUrl = snapshot.outbound.bookingUrl;
    configChanged = true;
  }
  if (snapshot.returnFlight.bookingUrl !== config.return.bookingUrl) {
    config.return.bookingUrl = snapshot.returnFlight.bookingUrl;
    configChanged = true;
  }
  if (configChanged) {
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }

  const updatedHistory = await saveDataFiles(ROOT_DIR, snapshot, previousHistory);
  await writeDashboardHtml(ROOT_DIR, snapshot, updatedHistory, config);
  await updateReadmeStatus(ROOT_DIR, snapshot, updatedHistory, config);
  await writeGitHubSummary(snapshot, evaluation, updatedHistory);

  const alertOutcome = await dispatchAlerts(snapshot, evaluation, config);

  console.log('\n=== RESULTADO DA VERIFICAÇÃO ===');
  console.log(
    `Ida + Volta juntos : ${fmtBrl(snapshot.roundTrip.lowestPriceBrl)} (GOL direto: ${fmtBrl(snapshot.roundTrip.golDirectPriceBrl)})`
  );
  console.log(
    `Só Ida (09/03)     : ${fmtBrl(snapshot.outbound.lowestPriceBrl)} (GOL direto: ${fmtBrl(snapshot.outbound.golDirectPriceBrl)} | print: ${fmtBrl(config.outbound.referencePriceBrl)})`
  );
  console.log(
    `Só Volta (25/03)   : ${fmtBrl(snapshot.returnFlight.lowestPriceBrl)} (GOL direto: ${fmtBrl(snapshot.returnFlight.golDirectPriceBrl)})`
  );
  console.log(`Soma separados     : ${fmtBrl(snapshot.separateTotalBrl)}`);
  console.log(`Melhor opção agora : ${snapshot.bestMode} (${fmtBrl(snapshot.bestTotalBrl)})`);
  console.log('\nLink direto (Ida + Volta já selecionados):');
  console.log(snapshot.roundTrip.bookingUrl);

  if (alertOutcome.alerted) {
    console.log('\n🚨 ALERTA DISPARADO:');
    for (const reason of evaluation.reasons) {
      console.log(`  - ${reason}`);
    }
    console.log('Canais:', JSON.stringify(alertOutcome.results));
  } else {
    console.log('\n✅ Sem queda suficiente para disparar alerta agora.');
  }

  if (flags.openAfter) {
    console.log('\nAbrindo os dois voos já selecionados no navegador...');
    await openUrlInBrowser(snapshot.roundTrip.bookingUrl);
  }
}

main().catch((err) => {
  console.error('❌ Erro ao monitorar voos:', err);
  process.exit(1);
});
