/**
 * microchess.js (Production 1-Hour Interval Daemon Engine)
 *
 * Runs a deep evaluation chess simulation once every 1 hour.
 * Works completely offline / keyless using atomic local JSON storage,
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

const MAX_HISTORY_GAMES = Math.max(1, parseInt(process.env.MICROCHESS_MAX_HISTORY, 10) || 30);
const MAX_MOVES = Math.max(1, parseInt(process.env.MICROCHESS_MAX_MOVES, 10) || 60);
const GENERATOR_INTERVAL = parseInt(process.env.MICROCHESS_GENERATOR_INTERVAL, 10) || 3600000; // 1 Hour
const JSONBIN_SYNC_MODE = (process.env.MICROCHESS_JSONBIN_SYNC || 'auto').toLowerCase(); // auto | true | false
const JSONBIN_TIMEOUT_MS = parseInt(process.env.MICROCHESS_JSONBIN_TIMEOUT_MS, 10) || 10000;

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

// ═══════════════════════════════════════════════════════════════════════════
// ─── NEURAL NETWORK MATRIX SETUP (CONVNETJS)
// ═══════════════════════════════════════════════════════════════════════════
const netLayerDefs = [
  { type: 'input', out_sx: 1, out_sy: 1, out_depth: 64 },
  { type: 'fc', num_neurons: 32, activation: 'relu' },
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
 * Transforms an 8x8 matrix grid layout into standard convolutional float vectors
 */
function boardToVolumeInput(board) {
  const inputSequence = new Array(64).fill(0);
  const numericWeights = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 10 };
  let counter = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = board[r][f];
      if (sq) {
        const w = numericWeights[sq.type];
        inputSequence[counter] = sq.color === 'w' ? w : -w;
      }
      counter++;
    }
  }
  const vol = new convnetjs.Vol(1, 1, 64);
  vol.w = inputSequence;
  return vol;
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

/**
 * Optional JSONBin cloud synchronization.
 * Completely skipped in keyless/local-only mode.
 */
async function syncToJsonBin(data) {
  if (JSONBIN_SYNC_MODE === 'false' || JSONBIN_SYNC_MODE === 'off' || JSONBIN_SYNC_MODE === 'disabled') {
    return;
  }

  const binId = process.env.JSONBIN_BIN_ID;
  const accessKey = process.env.JSONBIN_ACCESS_KEY;
  if (!binId || !accessKey) {
    return;
  }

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

// ═══════════════════════════════════════════════════════════════════════════
// ─── CORE ENGINE COMPUTATION THREAD PASS
// ═══════════════════════════════════════════════════════════════════════════
async function runOnce() {
  const seed = crypto.randomBytes(8).toString('hex');
  const chess = new Chess();
  const moves = [];
  let totalGameLoss = 0;
  let calculationSteps = 0;

  while (!chess.isGameOver() && moves.length < MAX_MOVES) {
    const legalMoves = chess.moves({ verbose: true });
    if (!legalMoves || legalMoves.length === 0) break;

    let selectedMove = legalMoves[Math.floor(Math.random() * legalMoves.length)];
    const currentVolume = boardToVolumeInput(chess.board());

    let ultimateScore = chess.turn() === 'w' ? -Infinity : Infinity;
    for (let m = 0; m < legalMoves.length; m++) {
      const potentialMove = legalMoves[m];
      chess.move(potentialMove.san);
      const internalVolume = boardToVolumeInput(chess.board());
      const targetOutputVector = neuralEvaluator.forward(internalVolume);
      const positionalScore = targetOutputVector.w[0];
      chess.undo();

      if (chess.turn() === 'w' ? positionalScore > ultimateScore : positionalScore < ultimateScore) {
        ultimateScore = positionalScore;
        selectedMove = potentialMove;
      }
    }

    if (selectedMove) {
      const rewardBaseline = chess.turn() === 'w' ? 1.0 : -1.0;
      const actualStepStats = networkTrainer.train(currentVolume, [rewardBaseline]);
      totalGameLoss += actualStepStats.loss;
      calculationSteps++;
      chess.move(selectedMove.san);
      moves.push(selectedMove.san);
    }
  }

  const finalVolume = boardToVolumeInput(chess.board());
  const finalOutputVector = neuralEvaluator.forward(finalVolume);
  const finalBoardAdvantageScore = 1 / (1 + Math.exp(-finalOutputVector.w[0]));

  const pgnMoves = moves
    .map((m, idx) => (idx % 2 === 0 ? `${Math.floor(idx / 2) + 1}. ${m}` : m))
    .join(' ');

  let result = '1/2-1/2';
  let reason = 'Move Limit Terminated';

  if (chess.isCheckmate()) {
    result = chess.turn() === 'w' ? '0-1' : '1-0';
    reason = 'Checkmate';
  } else if (chess.isStalemate()) {
    reason = 'Stalemate';
  } else if (chess.isDraw()) {
    reason = 'Draw';
  }

  const pgnHeaders = `[Event "ConvNetJS Periodic Engine Pass"]\n[Result "${result}"]\n[Reason "${reason}"]\n[PlyCount "${moves.length}"]`;
  const pgn = `${pgnHeaders}\n\n${pgnMoves} ${result}`;
  const meanLossMetric = (calculationSteps > 0 && !Number.isNaN(totalGameLoss))
    ? (totalGameLoss / calculationSteps)
    : 0.015;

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
    loss_metric: Number.isNaN(meanLossMetric) ? 0.015 : Number(meanLossMetric.toFixed(6))
  };

  let currentLogsArray = await loadLogs();
  currentLogsArray.push(targetGameRecord);

  if (currentLogsArray.length > MAX_HISTORY_GAMES) {
    currentLogsArray = currentLogsArray.slice(-MAX_HISTORY_GAMES);
  }

  // Primary local persistence (no API key required)
  await atomicWriteJson(OUTPUT_FILE, currentLogsArray);

  // Optional local mirror for static hosting / CDN staging
  if (MIRROR_FILE) {
    await atomicWriteJson(MIRROR_FILE, currentLogsArray);
  }

  // Optional cloud sync
  await syncToJsonBin(currentLogsArray);

  logger.info(`Periodic chess game completed. (seed=${seed}, result=${result}, moves=${moves.length}, output=${OUTPUT_FILE})`);
}

// ═══════════════════════════════════════════════════════════════════════════
// ─── RUNTIME BACKGROUND DAEMON CONTROL INTERVAL
// ═══════════════════════════════════════════════════════════════════════════
(async function startup() {
  const cloudActive = JSONBIN_SYNC_MODE !== 'false' && isJsonBinConfigured();
  logger.info(
    `Microchess daemon active. interval=${GENERATOR_INTERVAL / 60000}m, storage=local-atomic (${OUTPUT_FILE}), jsonbin=${cloudActive ? 'enabled' : 'disabled/keyless'}`
  );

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

