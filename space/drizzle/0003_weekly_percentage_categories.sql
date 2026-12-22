ALTER TABLE snapshots ADD COLUMN weekly_frame_estimate REAL;
--> statement-breakpoint
ALTER TABLE snapshots ADD COLUMN period_start INTEGER;
--> statement-breakpoint
ALTER TABLE snapshots ADD COLUMN period_end INTEGER;
--> statement-breakpoint
ALTER TABLE snapshot_rows ADD COLUMN category TEXT;
--> statement-breakpoint
ALTER TABLE snapshot_rows ADD COLUMN median_call_tokens INTEGER;
--> statement-breakpoint
ALTER TABLE snapshot_rows ADD COLUMN avg_call_tokens REAL;
--> statement-breakpoint
ALTER TABLE snapshot_rows ADD COLUMN max_call_tokens INTEGER;
