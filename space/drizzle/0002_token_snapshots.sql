DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at INTEGER NOT NULL,
  period_label TEXT NOT NULL,
  weekly_used_percent REAL,
  weekly_reset_label TEXT,
  extra_used_percent REAL,
  extra_remaining_label TEXT,
  total_input_tokens INTEGER NOT NULL,
  total_output_tokens INTEGER NOT NULL,
  total_calls INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE snapshot_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  label TEXT NOT NULL,
  calls INTEGER NOT NULL,
  agents INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX snapshot_rows_snapshot_id ON snapshot_rows (snapshot_id);
