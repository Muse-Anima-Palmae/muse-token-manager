import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const snapshots = sqliteTable("snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  capturedAt: integer("captured_at", { mode: "timestamp_ms" }).notNull(),
  periodLabel: text("period_label").notNull(),
  weeklyUsedPercent: real("weekly_used_percent"),
  /** Estimated weekly-limit frame in gross input tokens (cache included); null when unknown. */
  weeklyFrameEstimate: real("weekly_frame_estimate"),
  periodStart: integer("period_start", { mode: "timestamp_ms" }),
  periodEnd: integer("period_end", { mode: "timestamp_ms" }),
  weeklyResetLabel: text("weekly_reset_label"),
  extraUsedPercent: real("extra_used_percent"),
  extraRemainingLabel: text("extra_remaining_label"),
  totalInputTokens: integer("total_input_tokens").notNull(),
  totalOutputTokens: integer("total_output_tokens").notNull(),
  totalCalls: integer("total_calls").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Single-row store (id = 1) for the user's widget layout configuration JSON. */
export const layoutSettings = sqliteTable("layout_settings", {
  id: integer("id").primaryKey(),
  configJson: text("config_json").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const snapshotRows = sqliteTable("snapshot_rows", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  snapshotId: integer("snapshot_id").notNull(),
  bucket: text("bucket").notNull(),
  label: text("label").notNull(),
  /** "auto" (scheduled/monitored) or "oneshot" (chat/button); null on legacy rows, inferred from bucket. */
  category: text("category", { enum: ["auto", "oneshot"] }),
  medianCallTokens: integer("median_call_tokens"),
  avgCallTokens: real("avg_call_tokens"),
  maxCallTokens: integer("max_call_tokens"),
  calls: integer("calls").notNull(),
  agents: integer("agents").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
});

/** User-defined task labels; conditions_json holds auto-assign title conditions. */
export const labels = sqliteTable("labels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  color: text("color"),
  conditionsJson: text("conditions_json").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Label assignments keyed by task bucket (identity), surviving snapshot imports. */
export const taskLabels = sqliteTable(
  "task_labels",
  {
    bucket: text("bucket").notNull(),
    labelId: integer("label_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.bucket, table.labelId] })],
);

/** Buckets already seen in a snapshot; only unseen buckets get label auto-assignment. */
export const seenBuckets = sqliteTable("seen_buckets", {
  bucket: text("bucket").primaryKey(),
  firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  lastLabel: text("last_label").notNull(),
});

/** Display-name overrides keyed by bucket; the bucket identity itself never changes. */
export const taskDisplayNames = sqliteTable("task_display_names", {
  bucket: text("bucket").primaryKey(),
  displayName: text("display_name").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
