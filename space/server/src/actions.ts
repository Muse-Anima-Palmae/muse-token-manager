import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const HISTORY_LIMIT = 30;

const categorySchema = z.enum(["auto", "oneshot"]);
type Category = z.infer<typeof categorySchema>;

/** Legacy rows (and old-format imports) have no category; infer it from the bucket key. */
function inferCategory(bucket: string): Category {
  if (
    bucket.startsWith("chat:") ||
    bucket.startsWith("spaces_builder") ||
    bucket === "browser_task" ||
    bucket === "space_task"
  ) {
    return "oneshot";
  }
  return "auto";
}

const importRowSchema = z.object({
  bucket: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
  category: categorySchema.optional(),
  calls: z.number().int().min(0),
  agents: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  medianCallTokens: z.number().int().min(0).nullable().optional(),
  avgCallTokens: z.number().min(0).nullable().optional(),
  maxCallTokens: z.number().int().min(0).nullable().optional(),
});

const rowSchema = z.object({
  bucket: z.string(),
  /** Display name: the user's override when set, otherwise the imported label. */
  label: z.string(),
  /** The label as imported by the latest sync, before any display-name override. */
  originalLabel: z.string(),
  hasDisplayNameOverride: z.boolean(),
  labelIds: z.array(z.number()),
  category: categorySchema,
  calls: z.number(),
  agents: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  medianCallTokens: z.number().nullable(),
  avgCallTokens: z.number().nullable(),
  maxCallTokens: z.number().nullable(),
});

/** Auto-assign condition on the display name (override applied), mailer-filter style. */
const labelConditionSchema = z.object({
  text: z.string().trim().min(1).max(60),
  mode: z.enum(["include", "exclude"]),
});
type LabelCondition = z.infer<typeof labelConditionSchema>;

const labelSchema = z.object({
  id: z.number(),
  name: z.string(),
  color: z.string().nullable(),
  conditions: z.array(labelConditionSchema),
  /** Assignments among the tasks in the latest snapshot. */
  assignedCount: z.number(),
});
type LabelInfo = z.infer<typeof labelSchema>;

function parseConditions(conditionsJson: string): LabelCondition[] {
  try {
    const parsed = z.array(labelConditionSchema).max(8).safeParse(JSON.parse(conditionsJson));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * All conditions must hold against the display name. A label with no
 * conditions never auto-assigns (it is manual-only).
 */
function matchesConditions(displayName: string, conditions: LabelCondition[]): boolean {
  if (conditions.length === 0) return false;
  const haystack = displayName.toLowerCase();
  return conditions.every((condition) => {
    const needle = condition.text.trim().toLowerCase();
    if (!needle) return true;
    return condition.mode === "include" ? haystack.includes(needle) : !haystack.includes(needle);
  });
}

/**
 * Widget filter. Flat shape so legacy stored filters ({text, mode}) parse
 * with defaults: kind "text" matches the display name, "label" requires
 * the given label, "unlabeled" requires no labels at all.
 */
const widgetFilterSchema = z.object({
  kind: z.enum(["text", "label", "unlabeled"]).default("text"),
  text: z.string().trim().max(60).default(""),
  mode: z.enum(["include", "exclude"]).default("include"),
  labelId: z.number().int().positive().nullable().default(null),
});

const widgetSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(["auto", "oneshot"]),
  title: z.string().trim().max(60).optional(),
  filters: z.array(widgetFilterSchema).max(8),
});

/** Column layout: columns side by side, each holding 1–2 stacked task widgets. */
const layoutSchema = z.object({
  columns: z.array(z.array(widgetSchema).min(1).max(2)).max(24),
  maximizedIds: z.array(z.string().min(1).max(64)).max(24),
});
type LayoutConfig = z.infer<typeof layoutSchema>;

/** Pre-fixed-column layout formats: flat list or columns including overview/estimate/history. */
const legacyWidgetSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(["overview", "estimate", "auto", "oneshot", "history"]),
  title: z.string().trim().max(60).optional(),
  filters: z.array(widgetFilterSchema).max(8),
});
const legacyColumnsSchema = z.array(z.array(legacyWidgetSchema).min(1).max(2)).min(1).max(24);
const legacyFlatSchema = z.array(legacyWidgetSchema).min(1).max(24);

type LegacyWidget = z.infer<typeof legacyWidgetSchema>;

/**
 * Overview/estimate/history moved into the leftmost column; drop those
 * widgets from a legacy layout and keep the task widgets (with their
 * titles and filters) in their column grouping.
 */
function legacyToLayout(columns: LegacyWidget[][]): LayoutConfig {
  const kept = columns
    .map((column) =>
      column
        .filter(
          (w): w is LegacyWidget & { kind: "auto" | "oneshot" } =>
            w.kind === "auto" || w.kind === "oneshot",
        )
        .map((w) => ({ id: w.id, kind: w.kind, title: w.title, filters: w.filters })),
    )
    .filter((column) => column.length > 0);
  return { columns: kept, maximizedIds: [] };
}

const DEFAULT_LAYOUT: LayoutConfig = {
  columns: [
    [{ id: "default-auto", kind: "auto", filters: [] }],
    [{ id: "default-oneshot", kind: "oneshot", filters: [] }],
  ],
  maximizedIds: [],
};

function parseLayout(configJson: string): LayoutConfig | null {
  let raw: unknown;
  try {
    raw = JSON.parse(configJson);
  } catch {
    return null;
  }
  const current = layoutSchema.safeParse(raw);
  if (current.success) return current.data;
  const legacyColumns = legacyColumnsSchema.safeParse(raw);
  if (legacyColumns.success) {
    const layout = legacyToLayout(legacyColumns.data);
    return layout.columns.length > 0 ? layout : DEFAULT_LAYOUT;
  }
  const legacyFlat = legacyFlatSchema.safeParse(raw);
  if (legacyFlat.success) {
    const layout = legacyToLayout(legacyFlat.data.map((w) => [w]));
    return layout.columns.length > 0 ? layout : DEFAULT_LAYOUT;
  }
  return null;
}

const snapshotSchema = z.object({
  id: z.number(),
  capturedAt: z.string(),
  periodLabel: z.string(),
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
  weeklyUsedPercent: z.number().nullable(),
  weeklyFrameEstimate: z.number().nullable(),
  weeklyResetLabel: z.string().nullable(),
  extraUsedPercent: z.number().nullable(),
  extraRemainingLabel: z.string().nullable(),
  totalInputTokens: z.number(),
  totalOutputTokens: z.number(),
  totalCalls: z.number(),
});

type Db = ReturnType<Ctx["db"]>;

async function loadLabels(db: Db, currentBuckets: Set<string>): Promise<LabelInfo[]> {
  const labelRows = await db.select().from(schema.labels).orderBy(asc(schema.labels.id));
  if (labelRows.length === 0) return [];
  const assignments = await db.select().from(schema.taskLabels);
  const counts = new Map<number, number>();
  for (const assignment of assignments) {
    if (!currentBuckets.has(assignment.bucket)) continue;
    counts.set(assignment.labelId, (counts.get(assignment.labelId) ?? 0) + 1);
  }
  return labelRows.map((row) => ({
    id: row.id,
    name: row.name,
    color: row.color,
    conditions: parseConditions(row.conditionsJson),
    assignedCount: counts.get(row.id) ?? 0,
  }));
}

/** Display name per bucket: override wins over the imported label. */
async function loadDisplayNames(db: Db): Promise<Map<string, string>> {
  const overrides = await db.select().from(schema.taskDisplayNames);
  return new Map(overrides.map((row) => [row.bucket, row.displayName]));
}

/**
 * Assign a label to every current task whose display name matches the
 * label's conditions. Returns how many tasks matched and how many were
 * newly assigned.
 */
async function applyLabelToCurrentTasks(
  db: Db,
  labelId: number,
  conditions: LabelCondition[],
): Promise<{ matched: number; assigned: number }> {
  const [latest] = await db
    .select()
    .from(schema.snapshots)
    .orderBy(desc(schema.snapshots.capturedAt), desc(schema.snapshots.id))
    .limit(1);
  if (!latest || conditions.length === 0) return { matched: 0, assigned: 0 };
  const rows = await db
    .select()
    .from(schema.snapshotRows)
    .where(eq(schema.snapshotRows.snapshotId, latest.id));
  const displayNames = await loadDisplayNames(db);
  const matched = rows.filter((row) =>
    matchesConditions(displayNames.get(row.bucket) ?? row.label, conditions),
  );
  if (matched.length === 0) return { matched: 0, assigned: 0 };
  const existing = await db
    .select()
    .from(schema.taskLabels)
    .where(eq(schema.taskLabels.labelId, labelId));
  const existingBuckets = new Set(existing.map((row) => row.bucket));
  const fresh = matched.filter((row) => !existingBuckets.has(row.bucket));
  if (fresh.length > 0) {
    await db.insert(schema.taskLabels).values(
      fresh.map((row) => ({ bucket: row.bucket, labelId })),
    );
  }
  return { matched: matched.length, assigned: fresh.length };
}

export const Actions = {
  getDashboard: defineAction({
    description:
      "Returns the latest token-usage snapshot with per-task rows (display names and label assignments applied) sorted by input tokens descending, past snapshot summaries, label definitions, and the saved widget layout.",
    request: z.object({}),
    response: z.object({
      latest: snapshotSchema.nullable(),
      rows: z.array(rowSchema),
      history: z.array(snapshotSchema),
      layout: layoutSchema.nullable(),
      labels: z.array(labelSchema),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const snaps = await db
        .select()
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.capturedAt), desc(schema.snapshots.id))
        .limit(HISTORY_LIMIT);
      const latest = snaps[0] ?? null;
      const rows = latest
        ? await db
            .select()
            .from(schema.snapshotRows)
            .where(eq(schema.snapshotRows.snapshotId, latest.id))
            .orderBy(desc(schema.snapshotRows.inputTokens), desc(schema.snapshotRows.outputTokens))
        : [];
      const toSnapshot = (s: typeof schema.snapshots.$inferSelect) => ({
        id: s.id,
        capturedAt: s.capturedAt.toISOString(),
        periodLabel: s.periodLabel,
        periodStart: s.periodStart ? s.periodStart.toISOString() : null,
        periodEnd: s.periodEnd ? s.periodEnd.toISOString() : null,
        weeklyUsedPercent: s.weeklyUsedPercent,
        weeklyFrameEstimate: s.weeklyFrameEstimate,
        weeklyResetLabel: s.weeklyResetLabel,
        extraUsedPercent: s.extraUsedPercent,
        extraRemainingLabel: s.extraRemainingLabel,
        totalInputTokens: s.totalInputTokens,
        totalOutputTokens: s.totalOutputTokens,
        totalCalls: s.totalCalls,
      });
      const layoutRow = await db
        .select()
        .from(schema.layoutSettings)
        .where(eq(schema.layoutSettings.id, 1))
        .limit(1);
      const savedLayout = layoutRow[0];
      const layout = savedLayout ? parseLayout(savedLayout.configJson) : null;

      const displayNames = await loadDisplayNames(db);
      const currentBuckets = new Set(rows.map((r) => r.bucket));
      const labels = await loadLabels(db, currentBuckets);
      const assignments = rows.length > 0 ? await db.select().from(schema.taskLabels) : [];
      const labelIdsByBucket = new Map<string, number[]>();
      for (const assignment of assignments) {
        if (!currentBuckets.has(assignment.bucket)) continue;
        const list = labelIdsByBucket.get(assignment.bucket) ?? [];
        list.push(assignment.labelId);
        labelIdsByBucket.set(assignment.bucket, list);
      }

      return {
        layout,
        labels,
        latest: latest ? toSnapshot(latest) : null,
        rows: rows.map((r) => {
          const override = displayNames.get(r.bucket);
          return {
            bucket: r.bucket,
            label: override ?? r.label,
            originalLabel: r.label,
            hasDisplayNameOverride: override !== undefined,
            labelIds: labelIdsByBucket.get(r.bucket) ?? [],
            category: r.category ?? inferCategory(r.bucket),
            calls: r.calls,
            agents: r.agents,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            medianCallTokens: r.medianCallTokens,
            avgCallTokens: r.avgCallTokens,
            maxCallTokens: r.maxCallTokens,
          };
        }),
        history: snaps.map(toSnapshot),
      };
    },
  }),

  importSnapshot: defineAction({
    description:
      "Imports a measured weekly-cumulative token-usage snapshot (per-task rows with category and per-call stats, weekly limit frame estimate and extra-token state), replacing the displayed latest snapshot, auto-assigning labels to newly seen tasks, and keeping the most recent 30 as history.",
    request: z.object({
      capturedAt: z.string().min(1),
      periodLabel: z.string().trim().min(1).max(200),
      periodStart: z.string().min(1).nullable().optional(),
      periodEnd: z.string().min(1).nullable().optional(),
      weeklyUsedPercent: z.number().min(0).max(1000).nullable(),
      weeklyFrameEstimate: z.number().positive().nullable().optional(),
      weeklyResetLabel: z.string().max(200).nullable(),
      extraUsedPercent: z.number().min(0).max(1000).nullable(),
      extraRemainingLabel: z.string().max(200).nullable(),
      rows: z.array(importRowSchema).max(500),
    }),
    response: z.object({
      id: z.number(),
      rowCount: z.number(),
      totalInputTokens: z.number(),
      totalOutputTokens: z.number(),
      totalCalls: z.number(),
      newTaskCount: z.number(),
      autoAssignedCount: z.number(),
    }),
    async handler(ctx, args) {
      const capturedAt = new Date(args.capturedAt);
      if (Number.isNaN(capturedAt.getTime())) {
        throw new Error("capturedAt が日時として解釈できませんでした。");
      }
      const parseOptionalDate = (value: string | null | undefined, field: string) => {
        if (value == null) return null;
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
          throw new Error(`${field} が日時として解釈できませんでした。`);
        }
        return date;
      };
      const periodStart = parseOptionalDate(args.periodStart, "periodStart");
      const periodEnd = parseOptionalDate(args.periodEnd, "periodEnd");
      const db = ctx.db<typeof schema>();
      const totalInputTokens = args.rows.reduce((sum, r) => sum + r.inputTokens, 0);
      const totalOutputTokens = args.rows.reduce((sum, r) => sum + r.outputTokens, 0);
      const totalCalls = args.rows.reduce((sum, r) => sum + r.calls, 0);
      const [inserted] = await db
        .insert(schema.snapshots)
        .values({
          capturedAt,
          periodLabel: args.periodLabel,
          periodStart,
          periodEnd,
          weeklyUsedPercent: args.weeklyUsedPercent,
          weeklyFrameEstimate: args.weeklyFrameEstimate ?? null,
          weeklyResetLabel: args.weeklyResetLabel,
          extraUsedPercent: args.extraUsedPercent,
          extraRemainingLabel: args.extraRemainingLabel,
          totalInputTokens,
          totalOutputTokens,
          totalCalls,
        })
        .returning();
      if (!inserted) throw new Error("スナップショットの保存に失敗しました。");
      if (args.rows.length > 0) {
        await db.insert(schema.snapshotRows).values(
          args.rows.map((r) => ({
            snapshotId: inserted.id,
            bucket: r.bucket,
            label: r.label,
            category: r.category ?? inferCategory(r.bucket),
            calls: r.calls,
            agents: r.agents,
            inputTokens: r.inputTokens,
            outputTokens: r.outputTokens,
            medianCallTokens: r.medianCallTokens ?? null,
            avgCallTokens: r.avgCallTokens ?? null,
            maxCallTokens: r.maxCallTokens ?? null,
          })),
        );
      }

      // New-task detection: buckets never seen in a snapshot get label
      // auto-assignment by display name; already-seen buckets keep their
      // assignments (including manual removals) untouched.
      const seen = await db.select().from(schema.seenBuckets);
      const seenBuckets = new Set(seen.map((row) => row.bucket));
      const newRows = args.rows.filter((r) => !seenBuckets.has(r.bucket));
      let autoAssignedCount = 0;
      if (newRows.length > 0) {
        const labelRows = await db.select().from(schema.labels);
        const displayNames = await loadDisplayNames(db);
        const assignments: { bucket: string; labelId: number }[] = [];
        for (const row of newRows) {
          const displayName = displayNames.get(row.bucket) ?? row.label;
          for (const labelRow of labelRows) {
            if (matchesConditions(displayName, parseConditions(labelRow.conditionsJson))) {
              assignments.push({ bucket: row.bucket, labelId: labelRow.id });
            }
          }
        }
        if (assignments.length > 0) {
          await db.insert(schema.taskLabels).values(assignments).onConflictDoNothing();
          autoAssignedCount = assignments.length;
        }
        await db
          .insert(schema.seenBuckets)
          .values(
            newRows.map((r) => ({
              bucket: r.bucket,
              firstSeenAt: capturedAt,
              lastLabel: r.label,
            })),
          )
          .onConflictDoNothing();
      }
      for (const row of args.rows) {
        if (seenBuckets.has(row.bucket)) {
          await db
            .update(schema.seenBuckets)
            .set({ lastLabel: row.label })
            .where(eq(schema.seenBuckets.bucket, row.bucket));
        }
      }

      // Prune history to the most recent HISTORY_LIMIT snapshots.
      const all = await db
        .select({ id: schema.snapshots.id })
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.capturedAt), desc(schema.snapshots.id));
      const staleIds = all.slice(HISTORY_LIMIT).map((s) => s.id);
      if (staleIds.length > 0) {
        const statements: BatchItem<"sqlite">[] = [
          db.delete(schema.snapshotRows).where(inArray(schema.snapshotRows.snapshotId, staleIds)),
          db.delete(schema.snapshots).where(inArray(schema.snapshots.id, staleIds)),
        ];
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      ctx.invalidateQueries();
      return {
        id: inserted.id,
        rowCount: args.rows.length,
        totalInputTokens,
        totalOutputTokens,
        totalCalls,
        newTaskCount: newRows.length,
        autoAssignedCount,
      };
    },
  }),

  saveLayout: defineAction({
    description:
      "Saves the user's task-widget column layout (columns of 1–2 stacked widgets with custom titles, filters, and maximized widget ids) so it is restored on the next visit.",
    request: layoutSchema,
    response: z.object({
      ok: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const configJson = JSON.stringify(args);
      await db
        .insert(schema.layoutSettings)
        .values({ id: 1, configJson, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.layoutSettings.id,
          set: { configJson, updatedAt: new Date() },
        });
      return { ok: true };
    },
  }),

  saveLabel: defineAction({
    description:
      "Creates or updates a task label (name, optional color, auto-assign conditions on the display name). Does not assign it to existing tasks; use applyLabel for that.",
    request: z.object({
      id: z.number().int().positive().nullable(),
      name: z.string().trim().min(1).max(40),
      color: z.string().trim().max(20).nullable(),
      conditions: z.array(labelConditionSchema).max(8),
    }),
    response: z.object({
      id: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.labels);
      const clash = existing.find(
        (row) => row.name.toLowerCase() === args.name.toLowerCase() && row.id !== args.id,
      );
      if (clash) throw new Error(`ラベル「${args.name}」はすでにあります。`);
      const values = {
        name: args.name,
        color: args.color,
        conditionsJson: JSON.stringify(args.conditions),
        updatedAt: new Date(),
      };
      let id: number;
      if (args.id === null) {
        const [inserted] = await db.insert(schema.labels).values(values).returning();
        if (!inserted) throw new Error("ラベルの保存に失敗しました。");
        id = inserted.id;
      } else {
        const updated = await db
          .update(schema.labels)
          .set(values)
          .where(eq(schema.labels.id, args.id))
          .returning();
        if (updated.length === 0) throw new Error("そのラベルはすでに削除されています。");
        id = args.id;
      }
      ctx.invalidateQueries();
      return { id };
    },
  }),

  deleteLabel: defineAction({
    description: "Deletes a label, its task assignments, and any widget filters referencing it.",
    request: z.object({
      id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.taskLabels).where(eq(schema.taskLabels.labelId, args.id));
      await db.delete(schema.labels).where(eq(schema.labels.id, args.id));
      const layoutRow = await db
        .select()
        .from(schema.layoutSettings)
        .where(eq(schema.layoutSettings.id, 1))
        .limit(1);
      const saved = layoutRow[0];
      if (saved) {
        const layout = parseLayout(saved.configJson);
        if (layout) {
          const cleaned: LayoutConfig = {
            columns: layout.columns.map((column) =>
              column.map((widget) => ({
                ...widget,
                filters: widget.filters.filter(
                  (filter) => !(filter.kind === "label" && filter.labelId === args.id),
                ),
              })),
            ),
            maximizedIds: layout.maximizedIds,
          };
          await db
            .update(schema.layoutSettings)
            .set({ configJson: JSON.stringify(cleaned), updatedAt: new Date() })
            .where(eq(schema.layoutSettings.id, 1));
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  applyLabel: defineAction({
    description:
      "Assigns a label to every current task whose display name matches the label's auto-assign conditions.",
    request: z.object({
      id: z.number().int().positive(),
    }),
    response: z.object({
      matched: z.number(),
      assigned: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [labelRow] = await db
        .select()
        .from(schema.labels)
        .where(eq(schema.labels.id, args.id))
        .limit(1);
      if (!labelRow) throw new Error("そのラベルはすでに削除されています。");
      const conditions = parseConditions(labelRow.conditionsJson);
      if (conditions.length === 0) {
        throw new Error("自動割り当て条件が未設定のため、割り当てできません。");
      }
      const result = await applyLabelToCurrentTasks(db, args.id, conditions);
      ctx.invalidateQueries();
      return result;
    },
  }),

  setTaskLabel: defineAction({
    description: "Manually assigns or removes a label on one task (by bucket).",
    request: z.object({
      bucket: z.string().trim().min(1).max(120),
      labelId: z.number().int().positive(),
      assigned: z.boolean(),
    }),
    response: z.object({
      ok: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.assigned) {
        const [labelRow] = await db
          .select()
          .from(schema.labels)
          .where(eq(schema.labels.id, args.labelId))
          .limit(1);
        if (!labelRow) throw new Error("そのラベルはすでに削除されています。");
        await db
          .insert(schema.taskLabels)
          .values({ bucket: args.bucket, labelId: args.labelId })
          .onConflictDoNothing();
      } else {
        await db
          .delete(schema.taskLabels)
          .where(
            and(
              eq(schema.taskLabels.bucket, args.bucket),
              eq(schema.taskLabels.labelId, args.labelId),
            ),
          );
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setDisplayName: defineAction({
    description:
      "Sets or clears (null) a task's display-name override by bucket; the bucket identity and imported label stay unchanged, and the override wins over future syncs.",
    request: z.object({
      bucket: z.string().trim().min(1).max(120),
      displayName: z.string().trim().min(1).max(120).nullable(),
    }),
    response: z.object({
      ok: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.displayName === null) {
        await db
          .delete(schema.taskDisplayNames)
          .where(eq(schema.taskDisplayNames.bucket, args.bucket));
      } else {
        await db
          .insert(schema.taskDisplayNames)
          .values({ bucket: args.bucket, displayName: args.displayName, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.taskDisplayNames.bucket,
            set: { displayName: args.displayName, updatedAt: new Date() },
          });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestSync: defineAction({
    description:
      "Asks the user's agent to measure current per-task token usage and import a fresh snapshot into this space.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx) {
      const hourBucket = new Date().toISOString().slice(0, 13);
      const result = await ctx.agent.spawnTask(
        [
          "トークンマネージャ（スペース slug: <YOUR_SPACE_SLUG>）のデータを更新してください。",
          "",
          "現在の週間期間（直近のリセットから次のリセットまで）の累計トークン使用量をタスク別（バケツ別）に実測し、artifact の importSnapshot アクション（slug: <YOUR_SPACE_SLUG>）を呼んで投入してください。直近24時間ではなく、期間開始からの累計です。数値は推測せず、実測できた値だけを使ってください。取得できない項目は null にしてください。",
          "",
          "importSnapshot の引数:",
          "- capturedAt: 計測時刻の ISO 文字列",
          "- periodLabel: 対象期間の表示名（例: 「週間期間 1/1 0:00〜1/8 0:00（累計）」）",
          "- periodStart / periodEnd: 週間期間の開始（直近リセット）・終了（次リセット）の ISO 文字列、または null",
          "- weeklyUsedPercent: 週間上限の使用率（%・数値）または null",
          "- weeklyFrameEstimate: 週間上限の推定総量（粗い総量換算）。週間累計の合計入力トークン ÷ (weeklyUsedPercent / 100) で推定してください。weeklyUsedPercent が取れない・0 の場合は null",
          "- weeklyResetLabel: 週間上限のリセット日時表示（例: 「1月8日 0:00」）または null",
          "- extraUsedPercent: 追加トークンの使用率（%・数値）または null",
          "- extraRemainingLabel: 追加トークンの残量表示（例: 「残り約10億」）または null",
          "- rows: [{ bucket: 安定した英字キー, label: 日本語の表示名, category: \"auto\"（定刻実行・監視実行の自動タスク）| \"oneshot\"（チャット・ボタン等のワンショット）, calls: 起床・実行回数, agents: エージェント数, inputTokens: 週間期間累計の入力トークン総量（キャッシュ含む）, outputTokens: 同・出力トークン総量, medianCallTokens: 直近7日の1回のモデル呼び出しあたり入力トークンの中央値または null, avgCallTokens: 同・平均または null, maxCallTokens: 同・最大（最悪）または null }]",
          "",
          "カテゴリ分け: cron・フック・監視などの自動実行は auto、チャット（chat:）・スペース生成（spaces_builder*）・ブラウザタスク（browser_task）・スペースタスク（space_task）など人が叩いて起きるものは oneshot です。",
          "bucket は同一性のキーなので、同じタスクには毎回同じ bucket を使ってください（ラベルと表示名の上書きが bucket に紐付いています）。label は元の表示名で構いません（表示名の上書きがあるタスクはスペース側で優先表示されます）。",
          "タスクの登録・検出は手作業不要です。実測で現れたバケツをそのまま rows に入れてください。投入が終わったら、週間累計の合計入力トークンと最大バケツを短く報告してください。",
        ].join("\n"),
        { dedupeKey: `token-sync-${hourBucket}` },
      );
      if (!result.ok) {
        return { ok: false, message: "同期タスクを開始できませんでした。時間をおいて再度お試しください。" };
      }
      return { ok: true, message: "同期を開始しました。計測が終わると自動で反映されます。" };
    },
  }),
} satisfies ActionsModule;
