import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = path.resolve('data/microchess.sqlite');
const SCHEMA_PATH = path.resolve('db/schema.sql');

export function openDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  return db;
}

export function insertGame(game) {
  const db = openDb();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO games (
      seed, timestamp, rng, result, move_count, final_fen, pgn,
      evaluation_score, loss_metric, td_error, epsilon, win_rate, nodes_per_sec, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    game.seed,
    game.timestamp ?? new Date().toISOString(),
    game.rng ?? 'mulberry32',
    game.result ?? '*',
    game.move_count ?? 0,
    game.final_fen,
    game.pgn ?? '',
    game.evaluation_score ?? 0.5,
    game.loss_metric ?? 0,
    game.td_error ?? 0,
    game.epsilon ?? 0,
    game.win_rate ?? 0.5,
    game.nodes_per_sec ?? 0,
    game.source ?? 'local'
  );
  db.close();
}

export function exportRollingJson(outPath = 'randomchess.json', limit = 50) {
  const db = openDb();
  const rows = db.prepare(`
    SELECT seed, timestamp, rng, result, move_count, final_fen, pgn,
           evaluation_score, loss_metric, td_error, epsilon, win_rate, nodes_per_sec
    FROM games
    ORDER BY id DESC
    LIMIT ?
  `).all(limit).reverse();
  fs.writeFileSync(outPath, JSON.stringify(rows, null, 2));
  db.close();
}
