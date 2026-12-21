import { Chessboard } from "https://cdn.jsdelivr.net/npm/cm-chessboard@4/src/cm-chessboard/Chessboard.js";

// ═══════════════════════════════════════════════════════════════════════════
// ─── STATE ARCHITECTURE & INITIALIZATION
// ═══════════════════════════════════════════════════════════════════════════
let telemetryTicks = 0;
let lastRenderedSeed = null;
let lossChart = null;
let evalChart = null;
let isStreamTrackingActive = true;

const board = new Chessboard(document.getElementById("live-board"), {
  position: "start",
  orientation: "white",
  sprite: { url: "https://cdn.jsdelivr.net/npm/cm-chessboard@4/assets/images/chessboard-sprite-staunty.svg" }
});

const ctxLoss = document.getElementById('lossChart').getContext('2d');
lossChart = new Chart(ctxLoss, {
  type: 'line',
  data: {
    labels: [],
    datasets: [
      {
        label: 'Positional Advantage (Win %)',
        data: [],
        borderColor: '#00b0ff',
        backgroundColor: 'rgba(0, 176, 255, 0.04)',
        yAxisID: 'yWin',
        borderWidth: 2.5,
        pointRadius: 1,
        tension: 0.25,
        fill: true
      },
      {
        label: 'TD Learning Delta Loss',
        data: [],
        borderColor: '#ff1744',
        backgroundColor: 'transparent',
        yAxisID: 'yLoss',
        borderWidth: 1.5,
        borderDash: [3, 3],
        pointRadius: 0,
        tension: 0.35,
        fill: false
      }
    ]
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        display: true,
        labels: { color: '#8b92b6', font: { size: 9, family: 'monospace' } }
      }
    },
    scales: {
      x: { display: false },
      yWin: {
        type: 'linear',
        position: 'left',
        min: 0,
        max: 1,
        grid: { color: '#1e2235' },
        ticks: { color: '#00b0ff', callback: (val) => `${(val * 100).toFixed(0)}%` }
      },
      yLoss: {
        type: 'linear',
        position: 'right',
        grid: { drawOnChartArea: false },
        ticks: { color: '#ff1744', callback: (val) => val.toFixed(3) }
      }
    }
  }
});

const evalCanvas = document.getElementById('evalChart');
if (evalCanvas) {
  evalChart = new Chart(evalCanvas.getContext('2d'), {
    type: 'line',
    data: {
      labels: [],
      datasets: [
        {
          label: 'Eval Advantage Score',
          data: [],
          borderColor: '#00e676',
          backgroundColor: 'rgba(0, 230, 118, 0.08)',
          borderWidth: 2,
          pointRadius: 1.5,
          tension: 0.25,
          fill: true
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: true,
          labels: { color: '#8b92b6', font: { size: 9, family: 'monospace' } }
        }
      },
      scales: {
        x: { display: false },
        y: {
          min: 0,
          max: 1,
          grid: { color: '#1e2235' },
          ticks: { color: '#00e676' }
        }
      }
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── DATA RENDERING & BACKFILL IMPLEMENTATION
// ═══════════════════════════════════════════════════════════════════════════
function seedHistoricalTimelineData(historyArray) {
  if (!Array.isArray(historyArray) || historyArray.length === 0) return;

  lossChart.data.labels = [];
  lossChart.data.datasets[0].data = [];
  lossChart.data.datasets[1].data = [];
  if (evalChart) {
    evalChart.data.labels = [];
    evalChart.data.datasets[0].data = [];
  }
  telemetryTicks = 0;

  const backfillSlice = historyArray.slice(-30);
  backfillSlice.forEach((record) => {
    if (!record) return;
    telemetryTicks++;

    const winScore = Number.isFinite(Number(record.evaluation_score))
      ? Number(record.evaluation_score)
      : 0.50;
    const lossValue = Number.isFinite(Number(record.loss_metric))
      ? Number(record.loss_metric)
      : 0.015;

    lossChart.data.labels.push(telemetryTicks);
    lossChart.data.datasets[0].data.push(winScore);
    lossChart.data.datasets[1].data.push(lossValue);

    if (evalChart) {
      evalChart.data.labels.push(telemetryTicks);
      evalChart.data.datasets[0].data.push(winScore);
    }
  });

  lossChart.update();
  if (evalChart) evalChart.update();

  const currentActiveGame = historyArray[historyArray.length - 1];
  if (currentActiveGame) {
    updateDashboardDomElements(currentActiveGame);
    processLivePgnDisplay(currentActiveGame.pgn);
    board.setPosition(currentActiveGame.final_fen, false);
    lastRenderedSeed = currentActiveGame.seed;
  }
}

function updateDashboardDomElements(targetRecord) {
  if (!targetRecord) return;

  const result = targetRecord.result || "*";
  const rng = targetRecord.rng || "mulberry32";
  const fen = targetRecord.final_fen || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const displayLoss = Number.isFinite(Number(targetRecord.loss_metric))
    ? Number(targetRecord.loss_metric).toFixed(4)
    : "0.0000";

  document.getElementById("game-result").innerText = result;
  document.getElementById("avg-loss").innerText = displayLoss;
  document.getElementById("epsilon-val").innerText = rng;
  document.getElementById("fen-string").innerText = fen;

  const metaContainer = document.getElementById("game-meta");
  if (metaContainer) {
    metaContainer.innerText = `Seed Context: ${targetRecord.seed || 'N/A'} | Framework: ConvNetJS`;
  }
}

function processLivePgnDisplay(pgnText) {
  const logContainer = document.getElementById("log-stream-body");
  if (!logContainer || !pgnText) return;

  if (logContainer.innerText.includes("Awaiting")) {
    logContainer.innerHTML = "";
  }

  const pgnLines = pgnText.split("\n\n");
  const movesOnly = pgnLines[1] || pgnLines[0] || "";
  const cleanDisplay = movesOnly.length > 70 ? `${movesOnly.substring(0, 70)}...` : movesOnly;
  const timestamp = new Date().toLocaleTimeString();

  const newRowHTML = `
    <tr class="border-bottom border-secondary-subtle font-monospace" style="--bs-border-opacity: .05; font-size: 0.72rem;">
      <td class="text-muted">${timestamp}</td>
      <td class="text-info">Telemetry Stream: <span class="text-white">${cleanDisplay}</span></td>
    </tr>
  `;

  logContainer.insertAdjacentHTML('afterbegin', newRowHTML);
  while (logContainer.children.length > 6) {
    logContainer.removeChild(logContainer.lastChild);
  }
}

function appendLiveChartPoint(evaluationScore, lossMetric) {
  telemetryTicks++;

  const winScore = Number.isFinite(Number(evaluationScore)) ? Number(evaluationScore) : 0.50;
  const lossValue = Number.isFinite(Number(lossMetric)) ? Number(lossMetric) : 0.015;

  lossChart.data.labels.push(telemetryTicks);
  lossChart.data.datasets[0].data.push(winScore);
  lossChart.data.datasets[1].data.push(lossValue);

  if (lossChart.data.labels.length > 35) {
    lossChart.data.labels.shift();
    lossChart.data.datasets[0].data.shift();
    lossChart.data.datasets[1].data.shift();
  }
  lossChart.update('none');

  if (evalChart) {
    evalChart.data.labels.push(telemetryTicks);
    evalChart.data.datasets[0].data.push(winScore);
    if (evalChart.data.labels.length > 35) {
      evalChart.data.labels.shift();
      evalChart.data.datasets[0].data.shift();
    }
    evalChart.update('none');
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── KEYLESS PAGES/CDN SYNC WITH OPTIONAL JSONBIN FALLBACK
// ═══════════════════════════════════════════════════════════════════════════
async function fetchJsonPayload(url, headers = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const cacheBustedUrl = headers['X-Access-Key'] ? url : `${url}${sep}t=${Date.now()}`;
  const response = await fetch(cacheBustedUrl, {
    method: 'GET',
    cache: 'no-store',
    headers
  });
  if (!response.ok) return null;
  const json = await response.json();
  if (json && typeof json === 'object' && 'record' in json) return json.record;
  return json;
}

async function loadTelemetryPayload() {
  // 1. Keyless static JSON served locally, from GitHub Pages, or from the cdn branch
  const localCandidates = [
    './randomchess.json',
    '../randomchess.json',
    'https://cdn.jsdelivr.net/gh/universalbit-dev/chess.js@cdn/randomchess.json'
  ];

  for (const url of localCandidates) {
    try {
      const payload = await fetchJsonPayload(url);
      if (Array.isArray(payload) && payload.length > 0) return payload;
      if (payload && payload.final_fen) return payload;
    } catch (_) {
      // Try next source
    }
  }

  // 2. Optional JSONBin fallback if credentials were injected at build time
  const BIN_ID = process.env.JSONBIN_BIN_ID;
  const ACCESS_KEY = process.env.JSONBIN_ACCESS_KEY;
  if (BIN_ID && ACCESS_KEY) {
    try {
      return await fetchJsonPayload(`https://api.jsonbin.io/v3/b/${BIN_ID}/latest`, {
        'X-Access-Key': ACCESS_KEY
      });
    } catch (err) {
      console.warn('[Dashboard Sync] JSONBin fetch failed:', err.message);
    }
  }

  return null;
}

async function checkEngineUpdateCycle() {
  if (!isStreamTrackingActive) return;

  const dataPayload = await loadTelemetryPayload();
  if (!dataPayload) return;

  if (Array.isArray(dataPayload)) {
    const latestGame = dataPayload[dataPayload.length - 1];
    if (latestGame && latestGame.seed !== lastRenderedSeed) {
      seedHistoricalTimelineData(dataPayload);
    }
  } else if (dataPayload.final_fen && dataPayload.seed !== lastRenderedSeed) {
    lastRenderedSeed = dataPayload.seed;
    updateDashboardDomElements(dataPayload);
    processLivePgnDisplay(dataPayload.pgn);
    appendLiveChartPoint(dataPayload.evaluation_score, dataPayload.loss_metric);
    await board.setPosition(dataPayload.final_fen, true);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const startBtn = document.getElementById("btn-engine-start");
  const pauseBtn = document.getElementById("btn-engine-pause");
  const resetBtn = document.getElementById("btn-engine-reset");
  const statusLabel = document.getElementById("stream-control-status");

  if (startBtn && pauseBtn && resetBtn) {
    startBtn.addEventListener("click", () => {
      isStreamTrackingActive = true;
      if (statusLabel) {
        statusLabel.innerText = "Status: Active calculation tracking...";
        statusLabel.className = "small text-success font-monospace animate-pulse";
      }
      startBtn.classList.add("active");
      pauseBtn.classList.remove("active");
    });

    pauseBtn.addEventListener("click", () => {
      isStreamTrackingActive = false;
      if (statusLabel) {
        statusLabel.innerText = "Status: Pipeline tracking suspended.";
        statusLabel.className = "small text-warning font-monospace";
      }
      pauseBtn.classList.add("active");
      startBtn.classList.remove("active");
    });

    resetBtn.addEventListener("click", () => {
      if (!confirm("Are you sure you want to clear your local dashboard analytics history?")) return;

      telemetryTicks = 0;
      lastRenderedSeed = null;
      lossChart.data.labels = [];
      lossChart.data.datasets[0].data = [];
      lossChart.data.datasets[1].data = [];
      lossChart.update();
      if (evalChart) {
        evalChart.data.labels = [];
        evalChart.data.datasets[0].data = [];
        evalChart.update();
      }

      const logBody = document.getElementById("log-stream-body");
      if (logBody) {
        logBody.innerHTML = `
          <tr class="font-monospace" style="font-size: 0.72rem;">
            <td colspan="2" class="text-center text-muted py-4">
              <i class="bi bi-trash me-2"></i>Dashboard layout reset. Waiting for active handshake tick...
            </td>
          </tr>
        `;
      }
      document.getElementById("game-result").innerText = "*";
      document.getElementById("avg-loss").innerText = "0.0000";
      board.setPosition("start", true);
    });
  }

  checkEngineUpdateCycle();
  setInterval(checkEngineUpdateCycle, 30000);
});

