import { Chessboard } from "https://cdn.jsdelivr.net/npm/cm-chessboard@4/src/cm-chessboard/Chessboard.js";

// ═══════════════════════════════════════════════════════════════════════════
// ─── STATE ARCHITECTURE & INITIALIZATION
// ═══════════════════════════════════════════════════════════════════════════
let telemetryTicks = 0;
let lastRenderedSeed = null;
let lossChart = null;
let evalChart = null;
let isStreamTrackingActive = true;

const SEED_ZERO = "0000000000000000";
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours for 1h daemon cadence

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
        pointHoverRadius: 4,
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
        pointHoverRadius: 3,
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
        labels: { color: '#9aa3c2', font: { size: 9, family: 'monospace' } }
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
          pointHoverRadius: 4,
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
          labels: { color: '#9aa3c2', font: { size: 9, family: 'monospace' } }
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

function applyPointRadius(count) {
  const isSingle = count <= 1;
  lossChart.data.datasets[0].pointRadius = isSingle ? 4 : 1;
  lossChart.data.datasets[1].pointRadius = isSingle ? 3 : 0;
  if (evalChart) {
    evalChart.data.datasets[0].pointRadius = isSingle ? 4 : 1.5;
  }
}

function setSyncBadge(state, labelText) {
  const badge = document.getElementById("sync-badge");
  if (!badge) return;

  if (state === "live") {
    badge.className = "badge bg-success text-dark px-2 py-1 rounded-pill fw-bold d-flex align-items-center";
    badge.innerHTML = `<i class="bi bi-activity me-1 animate-pulse"></i> ${labelText || "Live Sync"}`;
  } else if (state === "stale") {
    badge.className = "badge bg-warning text-dark px-2 py-1 rounded-pill fw-bold d-flex align-items-center";
    badge.innerHTML = `<i class="bi bi-clock-history me-1"></i> ${labelText || "Stale"}`;
  } else if (state === "paused") {
    badge.className = "badge bg-secondary text-white px-2 py-1 rounded-pill fw-bold d-flex align-items-center";
    badge.innerHTML = `<i class="bi bi-pause-circle me-1"></i> ${labelText || "Paused"}`;
  } else {
    badge.className = "badge bg-danger text-white px-2 py-1 rounded-pill fw-bold d-flex align-items-center";
    badge.innerHTML = `<i class="bi bi-wifi-off me-1"></i> ${labelText || "Offline"}`;
  }
}

function formatAge(isoTimestamp) {
  if (!isoTimestamp) return "--";
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "--";
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ago`;
}

function clearPgnPlaceholders(logContainer) {
  if (!logContainer) return;
  const rows = Array.from(logContainer.querySelectorAll("tr"));
  for (const row of rows) {
    const txt = row.textContent || "";
    if (
      txt.includes("Dashboard layout reset") ||
      txt.includes("Awaiting") ||
      txt.includes("Initial state payload") ||
      txt.includes("Resyncing latest telemetry cycle")
    ) {
      row.remove();
    }
  }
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
  applyPointRadius(backfillSlice.length);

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
    clearPgnPlaceholders(document.getElementById("log-stream-body"));
    processLivePgnDisplay(currentActiveGame.pgn, currentActiveGame.seed);
    board.setPosition(currentActiveGame.final_fen || START_FEN, false);
    lastRenderedSeed = currentActiveGame.seed;
  }
}

function updateDashboardDomElements(targetRecord) {
  if (!targetRecord) return;

  const result = targetRecord.result || "*";
  const rng = targetRecord.rng || "mulberry32";
  const fen = targetRecord.final_fen || START_FEN;
  const displayLoss = Number.isFinite(Number(targetRecord.loss_metric))
    ? Number(targetRecord.loss_metric).toFixed(4)
    : "0.0000";

  const movesCount = Number.isFinite(Number(targetRecord.move_count))
    ? String(Number(targetRecord.move_count))
    : "0";
  const epsilonStr = Number.isFinite(Number(targetRecord.epsilon))
    ? Number(targetRecord.epsilon).toFixed(3)
    : "N/A";
  const winRateStr = Number.isFinite(Number(targetRecord.win_rate))
    ? `${(Number(targetRecord.win_rate) * 100).toFixed(1)}%`
    : "N/A";
  const npsStr = Number.isFinite(Number(targetRecord.nodes_per_sec))
    ? String(Math.round(Number(targetRecord.nodes_per_sec)))
    : "0";

  const setText = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.innerText = value;
  };

  setText("game-result", result);
  setText("avg-loss", displayLoss);
  setText("epsilon-val", rng);
  setText("fen-string", fen);

  setText("metric-moves", movesCount);
  setText("metric-epsilon", epsilonStr);
  setText("metric-winrate", winRateStr);
  setText("metric-nps", npsStr);

  const seed = targetRecord.seed || "N/A";
  const seedTag = seed === SEED_ZERO ? `${seed} (init)` : seed;
  const tdErrPart = Number.isFinite(Number(targetRecord.td_error))
    ? ` | |δ| ${Number(targetRecord.td_error).toFixed(4)}`
    : "";
  setText("game-meta", `Seed: ${seedTag} | ConvNetJS${tdErrPart}`);

  const updatedEl = document.getElementById("last-updated");
  if (updatedEl) {
    updatedEl.innerText = `Last sync: ${formatAge(targetRecord.timestamp)}`;
  }

  const tsMs = Date.parse(targetRecord.timestamp || "");
  if (Number.isFinite(tsMs) && (Date.now() - tsMs) > STALE_THRESHOLD_MS) {
    setSyncBadge("stale", "Stale");
  } else {
    setSyncBadge("live", "Live Sync");
  }
}

function processLivePgnDisplay(pgnText, seed = "") {
  const logContainer = document.getElementById("log-stream-body");
  if (!logContainer) return;

  const pgnLines = (pgnText || "").split("\n\n");
  const movesOnly = (pgnLines[1] || pgnLines[0] || "").trim();

  if (!movesOnly && seed === SEED_ZERO) {
    logContainer.innerHTML = `
      <tr class="font-monospace" style="font-size: 0.72rem;">
        <td class="text-secondary">seed</td>
        <td class="text-secondary">Initial state payload — awaiting first completed game.</td>
      </tr>
    `;
    return;
  }

  if (!movesOnly) return;

  clearPgnPlaceholders(logContainer);

  const cleanDisplay = movesOnly.length > 80 ? `${movesOnly.substring(0, 80)}...` : movesOnly;
  const timestamp = new Date().toLocaleTimeString();

  const newRowHTML = `
    <tr class="border-bottom border-secondary-subtle font-monospace" style="--bs-border-opacity: .05; font-size: 0.72rem;">
      <td class="text-secondary">${timestamp}</td>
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
  applyPointRadius(lossChart.data.labels.length);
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
  if (!dataPayload) {
    setSyncBadge("offline", "Offline");
    return;
  }

  if (Array.isArray(dataPayload)) {
    const latestGame = dataPayload[dataPayload.length - 1];
    if (!latestGame) return;

    if (latestGame.seed !== lastRenderedSeed) {
      seedHistoricalTimelineData(dataPayload);
    } else {
      updateDashboardDomElements(latestGame);
    }
  } else if (dataPayload.final_fen) {
    if (dataPayload.seed !== lastRenderedSeed) {
      lastRenderedSeed = dataPayload.seed;
      updateDashboardDomElements(dataPayload);
      processLivePgnDisplay(dataPayload.pgn, dataPayload.seed);
      appendLiveChartPoint(dataPayload.evaluation_score, dataPayload.loss_metric);
      await board.setPosition(dataPayload.final_fen, true);
    } else {
      updateDashboardDomElements(dataPayload);
    }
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

      const logBody = document.getElementById("log-stream-body");
      if (logBody) {
        clearPgnPlaceholders(logBody);
        if (logBody.children.length === 0) {
          logBody.innerHTML = `
            <tr class="font-monospace" style="font-size: 0.72rem;">
              <td colspan="2" class="text-center text-info py-3">
                <i class="bi bi-arrow-repeat me-2"></i>Resyncing latest telemetry cycle...
              </td>
            </tr>
          `;
        }
      }

      checkEngineUpdateCycle();
    });

    pauseBtn.addEventListener("click", () => {
      isStreamTrackingActive = false;
      if (statusLabel) {
        statusLabel.innerText = "Status: Pipeline tracking suspended.";
        statusLabel.className = "small text-warning font-monospace";
      }
      pauseBtn.classList.add("active");
      startBtn.classList.remove("active");
      setSyncBadge("paused", "Paused");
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
            <td colspan="2" class="text-center text-secondary py-4">
              <i class="bi bi-trash me-2"></i>Dashboard layout reset. Waiting for active handshake tick...
            </td>
          </tr>
        `;
      }

      const resetText = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.innerText = val;
      };
      resetText("epsilon-val", "Loading...");
      resetText("game-result", "*");
      resetText("avg-loss", "0.0000");
      resetText("fen-string", START_FEN);
      resetText("game-meta", "Awaiting system generation iterations...");
      resetText("metric-moves", "0");
      resetText("metric-epsilon", "0.000");
      resetText("metric-winrate", "0.0%");
      resetText("metric-nps", "0");
      resetText("last-updated", "Last sync: --");
      board.setPosition("start", true);
    });
  }

  checkEngineUpdateCycle();
  setInterval(checkEngineUpdateCycle, 30000);
});

