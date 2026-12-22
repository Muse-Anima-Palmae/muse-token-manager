CREATE TABLE labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT,
  conditions_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE task_labels (
  bucket TEXT NOT NULL,
  label_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bucket, label_id)
);
--> statement-breakpoint
CREATE TABLE seen_buckets (
  bucket TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  last_label TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE task_display_names (
  bucket TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO seen_buckets (bucket, first_seen_at, last_label)
SELECT bucket, CAST(strftime('%s', 'now') AS INTEGER) * 1000, label
FROM snapshot_rows
WHERE snapshot_id = (SELECT MAX(id) FROM snapshots);
