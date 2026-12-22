/**
 * microchess.js (Production 1-Hour Interval Daemon Engine — Enhanced TD & Telemetry)
 *
 * Runs a deep evaluation chess simulation once every 1 hour.
 * Works completely offline / keyless using atomic local JSON storage + SQLite,
 * with optional JSONBin cloud sync when credentials are provided.
 */
const path = require('path');
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const { promisify } = require('util');
const writeFile = promisify(fs.writeFile);
const rename = promisify(fs.rename);
const readFile = promisify(fs.readFile);
const winston = require('winston');
const crypto = require('crypto');
const { Chess } = require('../dist/cjs/chess.js');

const convnetjs = require('./core/convnet.js');

// ═══════════════════════════════════════════════════════════════════════════
// ─── CONFIGURATION & MATRIX PATH MAPPINGS
// ═══════════════════════════════════════════════════════════════════════════
const OUTPUT_FILE = process.env.MICROCHESS_OUTPUT_FILE
  ? path.resolve(process.env.MICROCHESS_OUTPUT_FILE)
  : path.join(__dirname, 'randomchess.json');

const MIRROR_FILE = process.env.MICROCHESS_MIRROR_FILE
  ? path.resolve(process.env.MICROCHESS_MIRROR_FILE)
  : null;

const LOG_FILE = path.join(__dirname, 'microchess.log');

const SQLITE_ENABLED = !['false', '0', 'off', 'disabled'].includes(
  String(process.env.MICROCHESS_SQLITE_ENABLED ?? 'true').toLowerCase()
);
const TELEMETRY_SOURCE = process.env.MICROCHESS_SOURCE || 'local';
const RUN_ONCE_ONLY =
  process.argv.includes('--once') ||
  ['true', '1', 'yes'].includes(String(process.env.MICROCHESS_ONCE ?? '').toLowerCase());

const MAX_HISTORY_GAMES = Math.max(1, parseInt(process.env.MICROCHESS_MAX_HISTORY, 10) || 30);
const MAX_MOVES = Math.max(1, parseInt(process.env.MICROCHESS_MAX_MOVES, 10) || 60);
const GENERATOR_INTERVAL = parseInt(process.env.MICROCHESS_GENERATOR_INTERVAL, 10) || 3600000; // 1 Hour
const JSONBIN_SYNC_MODE = (process.env.MICROCHESS_JSONBIN_SYNC || 'auto').toLowerCase(); // auto | true | false
const JSONBIN_TIMEOUT_MS = parseInt(process.env.MICROCHESS_JSONBIN_TIMEOUT_MS, 10) || 10000;

// TD & Exploration Hyperparameters
const TD_GAMMA = parseFloat(process.env.MICROCHESS_TD_GAMMA) || 0.95;
const TD_CLIP_DELTA = parseFloat(process.env.MICROCHESS_TD_CLIP) || 0.5;
const EPSILON_START = parseFloat(process.env.MICROCHESS_EPSILON_START) || 0.25;
const EPSILON_MIN = parseFloat(process.env.MICROCHESS_EPSILON_MIN) || 0.05;
const EPSILON_DECAY = parseFloat(process.env.MICROCHESS_EPSILON_DECAY) || 0.98;
const INPUT_DEPTH = 73; // 64 squares + 9 scalar tactical/state features

fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

// Setup Logger Pipeline
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} [${level}] ${message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: LOG_FILE, maxsize: 10 * 1024 * 1024 })
  ],
});

// Lazy ESM bridge for Node's SQLite writer module
let dbModulePromise = null;
function getDbModule() {
  if (!dbModulePromise) {
    dbModulePromise = import('./db/write-game.mjs');
  }
  return dbModulePromise;
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── DETERMINISTIC SEEDED PRNG (MULBERRY32)
// ═══════════════════════════════════════════════════════════════════════════
function createMulberry32(seedHex) {
  let a = parseInt(seedHex.slice(0, 8), 16) >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── NEURAL NETWORK MATRIX SETUP (CONVNETJS)
// ═══════════════════════════════════════════════════════════════════════════
const netLayerDefs = [
  { type: 'input', out_sx: 1, out_sy: 1, out_depth: INPUT_DEPTH },
  { type: 'fc', num_neurons: 48, activation: 'relu' },
  { type: 'fc', num_neurons: 24, activation: 'relu' },
  { type: 'regression', num_neurons: 1 }
];

const neuralEvaluator = new convnetjs.Net();
neuralEvaluator.makeLayers(netLayerDefs);

const networkTrainer = new convnetjs.Trainer(neuralEvaluator, {
  method: 'adadelta',
  l2_decay: 0.001,
  batch_size: 1
});

/**
 * Transforms an 8x8 board + tactical state into a normalized 73-dim ConvNetJS Vol.
 * Channels 0..63: signed piece weights normalized to [-1, 1]
 * Channels 64..72: turn, castling rights (KQkq), material tanh, mobility, inCheck, ply progress
 */
function boardToVolumeInput(chess, moveCount = 0) {
  const inputSequence = new Array(INPUT_DEPTH).fill(0);
  const numericWeights = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 10 };
  const board = chess.board();

  let counter = 0;
  let materialDiff = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = board[r][f];
      if (sq) {
        const w = numericWeights[sq.type] || 0;
        const signed = sq.color === 'w' ? w : -w;
        inputSequence[counter] = signed / 10;
        if (sq.type !== 'k') materialDiff += signed;
      }
      counter++;
    }
  }

  const fenParts = chess.fen().split(' ');
  const castling = fenParts[2] || '-';
  const legalCount = chess.moves().length;

  inputSequence[64] = chess.turn() === 'w' ? 1 : -1;
  inputSequence[65] = castling.includes('K') ? 1 : 0;
  inputSequence[66] = castling.includes('Q') ? 1 : 0;
  inputSequence[67] = castling.includes('k') ? 1 : 0;
  inputSequence[68] = castling.includes('q') ? 1 : 0;
  inputSequence[69] = Math.tanh(materialDiff / 12);
  inputSequence[70] = Math.min(legalCount / 40, 1);
  inputSequence[71] = chess.inCheck() ? 1 : 0;
  inputSequence[72] = Math.min(moveCount / MAX_MOVES, 1);

  const vol = new convnetjs.Vol(1, 1, INPUT_DEPTH);
  vol.w = inputSequence;
  return vol;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function evaluateBoard(chess, moveCount) {
  const vol = boardToVolumeInput(chess, moveCount);
  const raw = neuralEvaluator.forward(vol).w[0];
  return { vol, value: Number.isFinite(raw) ? clamp(raw, -1, 1) : 0 };
}

function computeClampedTdTarget(vCurrent, vNext, reward, done) {
  const target = done ? reward : clamp(reward + TD_GAMMA * vNext, -1, 1);
  const rawDelta = target - vCurrent;
  const clippedDelta = clamp(rawDelta, -TD_CLIP_DELTA, TD_CLIP_DELTA);
  const clampedTarget = clamp(vCurrent + clippedDelta, -1, 1);
  return { clampedTarget, absError: Math.abs(rawDelta) };
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── ATOMIC DISK & OPTIONAL CLOUD STORAGE SYNCHRONIZATION
// ═══════════════════════════════════════════════════════════════════════════
async function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${Date.now()}.${process.pid}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + os.EOL, 'utf8');
  await rename(tmpPath, filePath);
}

async function loadLogs() {
  if (!fs.existsSync(OUTPUT_FILE)) return [];
  try {
    const data = await readFile(OUTPUT_FILE, 'utf8');
    const parsed = JSON.parse(data);
    if (Array.isArray(parsed)) return parsed;
    logger.warn(`Existing ${OUTPUT_FILE} is not a JSON array; resetting history buffer.`);
    return [];
  } catch (e) {
    logger.warn(`Failed to parse ${OUTPUT_FILE} (${e.message}); starting fresh history buffer.`);
    return [];
  }
}

function isJsonBinConfigured() {
  return Boolean(process.env.JSONBIN_BIN_ID && process.env.JSONBIN_ACCESS_KEY);
}

async function syncToJsonBin(data) {
  if (JSONBIN_SYNC_MODE === 'false' || JSONBIN_SYNC_MODE === 'off' || JSONBIN_SYNC_MODE === 'disabled') {
    return;
  }

  const binId = process.env.JSONBIN_BIN_ID;
  const accessKey = process.env.JSONBIN_ACCESS_KEY;
  if (!binId || !accessKey) return;

  try {
    const url = `https://api.jsonbin.io/v3/b/${binId}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Master-Key': accessKey
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(JSONBIN_TIMEOUT_MS)
    });

    if (!res.ok) {
      if (res.status === 429 || res.status === 403) {
        logger.warn(`JSONBin quota or rate limit reached (${res.status}). Local-only storage remains active.`);
      } else {
        logger.warn(`JSONBin sync returned non-OK status: ${res.status}`);
      }
    } else {
      logger.info('Successfully synced game records to JSONBin cloud storage.');
    }
  } catch (err) {
    logger.warn(`JSONBin network/sync error: ${err.message}. Local file storage remains fully operational.`);
  }
}

async function persistSqliteAndExport(record) {
  if (!SQLITE_ENABLED) return;
  try {
    const { insertGame, exportRollingJson } = await getDbModule();
    insertGame({ ...record, source: TELEMETRY_SOURCE });
    exportRollingJson(OUTPUT_FILE, MAX_HISTORY_GAMES);
  } catch (dbErr) {
    logger.warn(`SQLite write failed (${dbErr.message}). JSON output remains active.`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── CORE ENGINE COMPUTATION THREAD PASS
// ═══════════════════════════════════════════════════════════════════════════
async function runOnce() {
  const startTime = Date.now();
  const currentHistory = await loadLogs();
  const gameIndex = currentHistory.length;
  const epsilon = Math.max(EPSILON_MIN, EPSILON_START * Math.pow(EPSILON_DECAY, gameIndex));

  const seed = crypto.randomBytes(8).toString('hex');
  const rng = createMulberry32(seed);
  const chess = new Chess();
  const moves = [];
  const stateBuffer = [];

  let totalGameLoss = 0;
  let totalAbsTdError = 0;
  let calculationSteps = 0;
  let nodesEvaluated = 0;

  while (!chess.isGameOver() && moves.length < MAX_MOVES) {
    const legalMoves = chess.moves({ verbose: true });
    if (!legalMoves || legalMoves.length === 0) break;

    const currentEval = evaluateBoard(chess, moves.length);
    nodesEvaluated++;

    let selectedMove = null;
    let nextValue = currentEval.value;

    if (rng() < epsilon) {
      selectedMove = legalMoves[Math.floor(rng() * legalMoves.length)];
      chess.move(selectedMove.san);
      nextValue = evaluateBoard(chess, moves.length + 1).value;
      nodesEvaluated++;
      chess.undo();
    } else {
      let bestScore = chess.turn() === 'w' ? -Infinity : Infinity;
      for (let m = 0; m < legalMoves.length; m++) {
        const potentialMove = legalMoves[m];
        chess.move(potentialMove.san);
        const evalResult = evaluateBoard(chess, moves.length + 1);
        nodesEvaluated++;
        chess.undo();

        const isBetter = chess.turn() === 'w'
          ? evalResult.value > bestScore
          : evalResult.value < bestScore;

        if (isBetter) {
          bestScore = evalResult.value;
          selectedMove = potentialMove;
          nextValue = evalResult.value;
        }
      }
    }

    if (selectedMove) {
      // Immediate small shaping reward for captures/checks; full reward applied at terminal step
      const stepReward = selectedMove.captured ? (chess.turn() === 'w' ? 0.05 : -0.05) : 0;
      const { clampedTarget, absError } = computeClampedTdTarget(
        currentEval.value,
        nextValue,
        stepReward,
        false
      );

      const stepStats = networkTrainer.train(currentEval.vol, [clampedTarget]);
      totalGameLoss += Number.isFinite(stepStats.loss) ? stepStats.loss : 0;
      totalAbsTdError += absError;
      calculationSteps++;
      stateBuffer.push(currentEval.vol);

      chess.move(selectedMove.san);
      moves.push(selectedMove.san);
    }
  }

  let result = '1/2-1/2';
  let reason = 'Move Limit Terminated';
  let terminalReward = 0;

  if (chess.isCheckmate()) {
    result = chess.turn() === 'w' ? '0-1' : '1-0';
    terminalReward = result === '1-0' ? 1.0 : -1.0;
    reason = 'Checkmate';
  } else if (chess.isStalemate()) {
    reason = 'Stalemate';
  } else if (chess.isDraw()) {
    reason = 'Draw';
  }

  // Brief terminal anchor pass on the final position
  const finalEval = evaluateBoard(chess, moves.length);
  nodesEvaluated++;
  if (stateBuffer.length > 0) {
    const lastVol = stateBuffer[stateBuffer.length - 1];
    const termStats = networkTrainer.train(lastVol, [terminalReward]);
    totalGameLoss += Number.isFinite(termStats.loss) ? termStats.loss : 0;
    calculationSteps++;
  }

  const finalBoardAdvantageScore = 1 / (1 + Math.exp(-finalEval.value));
  const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
  const nodesPerSec = Math.round(nodesEvaluated / elapsedSec);

  const pgnMoves = moves
    .map((m, idx) => (idx % 2 === 0 ? `${Math.floor(idx / 2) + 1}. ${m}` : m))
    .join(' ');
  const pgnHeaders = `[Event "ConvNetJS Periodic Engine Pass"]\n[Result "${result}"]\n[Reason "${reason}"]\n[PlyCount "${moves.length}"]`;
  const pgn = `${pgnHeaders}\n\n${pgnMoves} ${result}`;

  const meanLossMetric = (calculationSteps > 0 && !Number.isNaN(totalGameLoss))
    ? (totalGameLoss / calculationSteps)
    : 0.015;
  const meanTdError = (calculationSteps > 0 && !Number.isNaN(totalAbsTdError))
    ? (totalAbsTdError / calculationSteps)
    : 0;

  // Rolling win rate over history (White win = 1, Draw = 0.5, Black win = 0)
  let scoreSum = result === '1-0' ? 1 : (result === '1/2-1/2' ? 0.5 : 0);
  let totalGames = 1;
  for (const g of currentHistory) {
    if (!g || !g.result) continue;
    scoreSum += g.result === '1-0' ? 1 : (g.result === '1/2-1/2' ? 0.5 : 0);
    totalGames++;
  }
  const winRate = Number((scoreSum / totalGames).toFixed(4));

  const targetGameRecord = {
    process: 'microchess-nn',
    timestamp: new Date().toISOString(),
    move_count: moves.length,
    result,
    reason,
    final_fen: chess.fen(),
    pgn,
    rng: 'mulberry32',
    seed,
    evaluation_score: Number.isNaN(finalBoardAdvantageScore) ? 0.5 : Number(finalBoardAdvantageScore.toFixed(4)),
    loss_metric: Number.isNaN(meanLossMetric) ? 0.015 : Number(meanLossMetric.toFixed(6)),
    epsilon: Number(epsilon.toFixed(4)),
    win_rate: winRate,
    nodes_per_sec: nodesPerSec,
    td_error: Number(meanTdError.toFixed(5))
  };

  let currentLogsArray = currentHistory;
  currentLogsArray.push(targetGameRecord);

  if (currentLogsArray.length > MAX_HISTORY_GAMES) {
    currentLogsArray = currentLogsArray.slice(-MAX_HISTORY_GAMES);
  }

  await atomicWriteJson(OUTPUT_FILE, currentLogsArray);
  await persistSqliteAndExport(targetGameRecord);

  if (MIRROR_FILE) {
    await atomicWriteJson(MIRROR_FILE, currentLogsArray);
  }

  await syncToJsonBin(currentLogsArray);

  logger.info(
    `Periodic chess game completed. (seed=${seed}, result=${result}, moves=${moves.length}, nps=${nodesPerSec}, eps=${epsilon.toFixed(3)}, sqlite=${SQLITE_ENABLED ? 'on' : 'off'}, output=${OUTPUT_FILE})`
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── RUNTIME BACKGROUND DAEMON CONTROL INTERVAL
// ═══════════════════════════════════════════════════════════════════════════
(async function startup() {
  const cloudActive = JSONBIN_SYNC_MODE !== 'false' && isJsonBinConfigured();
  logger.info(
    `Microchess daemon active. mode=${RUN_ONCE_ONLY ? 'once' : 'loop'}, interval=${GENERATOR_INTERVAL / 60000}m, sqlite=${SQLITE_ENABLED ? 'enabled' : 'disabled'}, source=${TELEMETRY_SOURCE}, storage=local-atomic (${OUTPUT_FILE}), jsonbin=${cloudActive ? 'enabled' : 'disabled/keyless'}`
  );

  if (RUN_ONCE_ONLY) {
    await runOnce();
    return;
  }

  while (true) {
    try {
      await runOnce();

      logger.info(`Sleeping for ${(GENERATOR_INTERVAL / 3600000).toFixed(2)} hour(s) before next pass...`);
      await new Promise((resolve) => setTimeout(resolve, GENERATOR_INTERVAL));
    } catch (err) {
      logger.error(`Error encountered in calculation loop frame: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 10000));
    }
  }
})();

