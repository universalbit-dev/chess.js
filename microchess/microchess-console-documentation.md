# MicroChess Console — Technical & Functional Documentation

**Repository:** `universalbit-dev/chess.js` (branches: `microchess` for source code, `cdn` for published telemetry and bundle artifacts)\
**Live Dashboard:** <https://universalbit-dev.github.io/chess.js/>\
**Runtime:** Node.js 22.x (with built-in `node:sqlite`)\
**Last Updated:** December 22, 2026

---

## 1. Overview & Purpose

MicroChess Console is an automated chess simulation, neural evaluation telemetry, and live web dashboard system built as a sub-module inside the `universalbit-dev/chess.js` fork. It executes deterministic chess games using a `mulberry32` pseudo-random number generator (PRNG) paired with a ConvNetJS-based Temporal Difference (TD) evaluator, persists every game in a SQLite database (`data/microchess.sqlite`), exports a rolling 30-game JSON snapshot (`randomchess.json`), and publishes both the dashboard UI and live data via GitHub Pages and jsDelivr CDN.

The system separates **source code** (`microchess` branch) from **runtime data/artifacts** (`cdn` branch) so automated hourly telemetry updates never pollute the main development branch with bot commits.

---

## 2. System Architecture

The application consists of four core layers:

| Layer | Key Files / Components | Responsibility |
| :--- | :--- | :--- |
| **Chess Engine Core** | Root `chess.js` (`src/`, `peggy.config.mjs`, `rollup.config.mjs`) | TypeScript chess library for legal move generation, FEN/PGN parsing, and check/checkmate/draw detection. Must be installed and built (`dist/`) before `microchess` runs. |
| **Simulation & Persistence** | `microchess/microchess.js`, `microchess/db/schema.sql`, `microchess/db/write-game.mjs` | Plays simulated games (`--once` in CI or continuous loop locally), computes TD loss and evaluation metrics, writes records to `node:sqlite` (`data/microchess.sqlite`), and exports the rolling 30-game `randomchess.json`. |
| **CI/CD & CDN Pipeline** | `.github/workflows/microchess-pages.yml` | Restores `data/microchess.sqlite` from `origin/cdn`, runs hourly scheduled or manual telemetry ticks (`MICROCHESS_SOURCE=ci`), builds the production bundle, deploys GitHub Pages, commits updated artifacts to `origin/cdn`, and purges the jsDelivr cache. |
| **Web Dashboard UI** | `microchess/microchess.html`, `microchess/dist/bundle.js` | Browser-based console displaying Live Sync status, KPI metrics, active board evaluation ply, PGN activity terminal, and rolling 30-game trend charts. |

---

## 3. Dashboard UI & Metrics Reference

### Top Control Bar & Sync Status

* **Sync Badge (`Live Sync` / `Stale`):** Indicates whether the fetched `randomchess.json` snapshot is recent. `Stale` appears when no new telemetry tick has been published within the freshness window; `Live Sync` appears after an hourly scheduled or manual `workflow_dispatch` tick completes.
* **Last sync:** Relative age of the latest game timestamp in the snapshot (e.g., `33s ago`, `4m ago`).
* **Track:** Activates live tracking/polling of the telemetry stream and clears any reset placeholder state.
* **Pause:** Pauses live UI updates without affecting the backend CI schedule.
* **Reset View:** Resets the current dashboard view state.

### Telemetry KPI Cards

* **RNG (`mulberry32`):** Deterministic seeded PRNG driving reproducible move selection. Each game has a unique hex `Seed` (shown beneath the board).
* **TD LOSS:** Temporal Difference learning delta loss (absolute error $|\delta|$ between consecutive board evaluations). Lower, stabilizing values indicate smoother evaluation convergence.
* **SCORE:** Final outcome of the game (`1-0`, `0-1`, or `1/2-1/2` draw).
* **MOVES:** Total move count (e.g., `60`) for the displayed game.
* **EPSILON:** Exploration rate used during move selection (e.g., `0.136`). Higher values favor random exploration; lower values favor greedy neural evaluation.
* **WIN RATE:** Rolling positional advantage / win percentage tracked across the 30-game window (e.g., `48.4%`).
* **NODES / S:** Simulation throughput in nodes evaluated per second (e.g., `1182` to `3175`).

### Board, Terminal & Charts

* **Active FEN Vector:** Standard Forsyth–Edwards Notation (FEN) string representing the current board position, active turn, castling rights, en passant square, halfmove clock, and fullmove number.
* **Active Evaluation Ply:** Interactive chessboard rendering the final/active position alongside the game's `Seed`, model (`ConvNetJS`), and $|\delta|$ value.
* **Live PGN Activity Terminal:** Chronological log of recent telemetry stream entries showing timestamps and truncated PGN move sequences. New hourly CI runs stack on top of previous games.
* **TD Loss Convergence Chart:** Dual-axis rolling 30-game line chart comparing Positional Advantage (Win %) against TD Learning Delta Loss.
* **Eval Advantage Score Trend Chart:** Rolling 30-game trend line tracking the evaluation advantage score over time (normalized scale `0.0` to `1.0`).

---

## 4. Data Persistence (SQLite & Rolling JSON)

* **Database Engine:** Node.js 22 built-in `node:sqlite` (`DatabaseSync`), requiring no native C++ compilation or external SQLite binary.
* **Database Path:** `microchess/data/microchess.sqlite` (ignored by Git on the `microchess` branch via `.gitignore` entry `microchess/data/*.sqlite*`).
* **Rolling Snapshot:** `microchess/randomchess.json` contains the latest 30 games exported from SQLite via `exportRollingJson('randomchess.json', 30)`.
* **Deduplication:** Historical records are inserted using the game `seed` as a unique key (`INSERT OR IGNORE`), preventing duplicate rows during backfills or re-runs.
* **Why SQLite lives on `cdn`:** GitHub Actions runners are ephemeral. At the start of each workflow run, CI restores `data/microchess.sqlite` from `origin/cdn:data/microchess.sqlite`, appends the new game (if triggered by `schedule` or `workflow_dispatch`), re-exports `randomchess.json`, and pushes both back to `origin/cdn`.

---

## 5. CI/CD Automation (`.github/workflows/microchess-pages.yml`)

### Workflow Triggers

1. **`push` (to `microchess` branch):** Runs only when files under `microchess/**` or `.github/workflows/microchess-pages.yml` change. Rebuilds and deploys the UI/bundle but **skips** the synthetic CI telemetry tick to avoid redundant writes.
2. **`schedule` (`0 * * * *`):** Runs every hour at minute 0 UTC. Executes one game simulation (`node microchess.js --once`), updates SQLite and `randomchess.json`, publishes to `cdn`, deploys Pages, and purges jsDelivr.
3. **`workflow_dispatch`:** Allows manual triggering from the GitHub Actions UI to immediately run a telemetry tick and verify end-to-end persistence.

### Build Order Requirement (Critical)

Because `microchess` depends on the root `chess.js` build output (`dist/`), **both** dependency installations must run in strict order:

1. Root (`chess.js`): `npm ci || npm install && npm run build` (runs `peggy`, `tsc`, and `rollup`).
2. Sub-module (`microchess/`): `npm ci || npm install`.

Installing `microchess` before the root package causes `sh: 1: peggy: not found` (exit code `127`).

### CI Environment Variables

| Variable | Value in CI | Purpose |
| :--- | :--- | :--- |
| `MICROCHESS_SOURCE` | `ci` | Tags game records generated by GitHub Actions. |
| `MICROCHESS_SQLITE_ENABLED` | `'true'` | Enables writing to `data/microchess.sqlite`. |
| `MICROCHESS_ONCE` | `'true'` | Runs exactly one game and exits cleanly instead of looping infinitely. |
| `MICROCHESS_JSONBIN_SYNC` | `'false'` | Disables legacy external JSONBin syncing during CI runs. |
| `NODE_NO_WARNINGS` | `'1'` | Suppresses Node.js experimental `node:sqlite` warnings in logs. |

### jsDelivr Cache Purging

After pushing to `origin/cdn`, the workflow runs `if: success()` curl requests to:

* `https://purge.jsdelivr.net/gh/universalbit-dev/chess.js@cdn/randomchess.json`
* `https://purge.jsdelivr.net/gh/universalbit-dev/chess.js@cdn/dist/bundle.js`

This ensures browsers receive fresh telemetry immediately rather than waiting for CDN TTL expiration.

---

## 6. Operational Runbook

### Local Development Setup

```bash
cd ~/chess.js
npm ci || npm install
npm run build
cd microchess
npm ci || npm install
```

### Checking Local SQLite Status

```bash
cd ~/chess.js/microchess
node --input-type=module -e "
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('data/microchess.sqlite');
console.log(db.prepare('SELECT COUNT(*) AS total, MIN(timestamp) AS oldest, MAX(timestamp) AS newest FROM games').get());
"
ls -lh data/microchess.sqlite randomchess.json
```

### Continuous Local Execution vs. CI Execution

* **CI (GitHub Actions):** Always use `--once` with `schedule:`. Continuous `while (true)` loops are unsuitable for GitHub-hosted runners due to hard job timeout limits, ephemeral disk state, and Actions minute consumption.
* **Local / VPS:** For continuous sub-hourly simulation, run `microchess.js` under a process manager (such as PM2) on your local Linux machine or an always-on host where `data/microchess.sqlite` stays resident.

### Common Troubleshooting

* **`sh: 1: peggy: not found` (exit code 127):** Ensure root `chess.js` dependencies are installed and built before running `npm install` in `microchess/`. Also verify you are viewing a **new** Actions run for the latest commit rather than re-running an old workflow run (GitHub re-runs execute the old commit's YAML).
* **Charts reset to 1 data point:** Happens if `origin/cdn:data/microchess.sqlite` is missing when a CI tick runs. Seed `origin/cdn` once with your backed-up local `data/microchess.sqlite` using a temporary git worktree, then `--force-with-lease` push to `cdn`.
* **Dashboard shows `Stale` briefly:** Scheduled GitHub Actions cron jobs can start a few minutes past the top of the hour. Wait 1–2 minutes and hard-refresh the browser (`Ctrl+Shift+R`).