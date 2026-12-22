CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seed TEXT NOT NULL UNIQUE,
  timestamp TEXT NOT NULL,
  rng TEXT NOT NULL DEFAULT 'mulberry32',
  result TEXT NOT NULL,
  move_count INTEGER NOT NULL,
  final_fen TEXT NOT NULL,
  pgn TEXT NOT NULL,
  evaluation_score REAL,
  loss_metric REAL,
  td_error REAL,
  epsilon REAL,
  win_rate REAL,
  nodes_per_sec INTEGER,
  source TEXT NOT NULL DEFAULT 'local' -- 'local' | 'ci'
);

CREATE INDEX IF NOT EXISTS idx_games_timestamp ON games(timestamp DESC);

CREATE TABLE IF NOT EXISTS engine_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated_at TEXT NOT NULL,
  epsilon REAL,
  games_played INTEGER DEFAULT 0,
  weights_json TEXT -- optional serialized ConvNetJS/TD(0) state
);
