import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Row = Dashboard["rows"][number];
type Snapshot = NonNullable<Dashboard["latest"]>;
type LabelInfo = Dashboard["labels"][number];
type LabelCondition = LabelInfo["conditions"][number];

/** Only task widgets are placeable; overview/estimate/history stack in the leftmost column. */
type WidgetKind = "auto" | "oneshot";
type WidgetFilter = {
  kind: "text" | "label" | "unlabeled";
  text: string;
  mode: "include" | "exclude";
  labelId: number | null;
};
type Widget = {
  id: string;
  kind: WidgetKind;
  title?: string;
  filters: WidgetFilter[];
};
type WidgetColumn = Widget[];
type LayoutConfig = { columns: WidgetColumn[]; maximizedIds: string[] };

const WIDGET_KIND_LABEL: Record<WidgetKind, string> = {
  auto: "自動タスク",
  oneshot: "ワンショット",
};

const WIDGET_KIND_SUBTITLE: Record<WidgetKind, string> = {
  auto: "定刻実行・監視実行",
  oneshot: "チャット・ボタンなど、人が叩いて起きるもの",
};

const DEFAULT_LAYOUT: LayoutConfig = {
  columns: [
    [{ id: "default-auto", kind: "auto", filters: [] }],
    [{ id: "default-oneshot", kind: "oneshot", filters: [] }],
  ],
  maximizedIds: [],
};

const LABEL_COLORS: { name: string; value: string }[] = [
  { name: "青", value: "#2563eb" },
  { name: "緑", value: "#16a34a" },
  { name: "橙", value: "#d97706" },
  { name: "赤", value: "#dc2626" },
  { name: "紫", value: "#7c3aed" },
  { name: "桃", value: "#db2777" },
  { name: "青緑", value: "#0d9488" },
  { name: "灰", value: "#64748b" },
];

function newWidgetId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `w-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function widgetTitle(widget: Widget): string {
  const custom = widget.title?.trim();
  return custom ? custom : WIDGET_KIND_LABEL[widget.kind];
}

function filterChipText(filter: WidgetFilter, labels: LabelInfo[]): string {
  if (filter.kind === "unlabeled") return "ラベル未割当";
  if (filter.kind === "label") {
    const label = labels.find((l) => l.id === filter.labelId);
    return label ? `ラベル「${label.name}」` : "ラベル（削除済み）";
  }
  return `「${filter.text}」を${filter.mode === "include" ? "含む" : "含まない"}`;
}

/**
 * All conditions must hold. Text conditions match the display name
 * (override applied), label conditions the task's assignments.
 */
function applyFilters(rows: Row[], filters: WidgetFilter[]): Row[] {
  if (filters.length === 0) return rows;
  return rows.filter((row) =>
    filters.every((filter) => {
      if (filter.kind === "unlabeled") return row.labelIds.length === 0;
      if (filter.kind === "label") {
        return filter.labelId !== null && row.labelIds.includes(filter.labelId);
      }
      const needle = filter.text.trim().toLowerCase();
      if (!needle) return true;
      const hit = row.label.toLowerCase().includes(needle);
      return filter.mode === "include" ? hit : !hit;
    }),
  );
}

const DAY_SECONDS = 86_400;

/** Auxiliary token counts in 億/万 notation; exact values ride in `title`. */
function formatTokens(value: number): string {
  if (value >= 100_000_000) return `${trim(value / 100_000_000)}億`;
  if (value >= 10_000) return `${trim(value / 10_000)}万`;
  return value.toLocaleString("ja-JP");
}

function trim(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return rounded.toLocaleString("ja-JP", { maximumFractionDigits: 2 });
}

function exact(value: number): string {
  return `${value.toLocaleString("ja-JP")} トークン`;
}

/**
 * Main percentage display: three decimal places (e.g. 22.487%).
 * Anything positive below the display resolution reads as <0.001%.
 */
function formatMainPercent(value: number): string {
  if (value > 0 && value < 0.001) return "<0.001%";
  return `${value.toLocaleString("ja-JP", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  })}%`;
}

function formatPercent(value: number | null): string {
  if (value === null) return "—";
  return `${value.toLocaleString("ja-JP", { maximumFractionDigits: 1 })}%`;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(seconds / DAY_SECONDS);
  const hours = Math.floor((seconds % DAY_SECONDS) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `${days}日${hours}時間${minutes}分${secs}秒`;
  if (hours > 0) return `${hours}時間${minutes}分${secs}秒`;
  if (minutes > 0) return `${minutes}分${secs}秒`;
  return `${secs}秒`;
}

function formatExactEstimate(value: number): string {
  return Math.round(value).toLocaleString("ja-JP");
}

type Estimate = {
  elapsedSeconds: number;
  periodElapsedSeconds: number | null;
  addedAutoInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCalls: number;
  weeklyUsedPercent: number | null;
  weeklyCapped: boolean;
  autoRowFactor: number;
};

/**
 * Linear extrapolation from the measured weekly-cumulative snapshot.
 * Only auto (scheduled/monitored) tasks accumulate.
 */
function estimateNow(snapshot: Snapshot, rows: Row[], nowMs: number): Estimate {
  const capturedMs = new Date(snapshot.capturedAt).getTime();
  const elapsedSeconds = Number.isNaN(capturedMs)
    ? 0
    : Math.max(0, (nowMs - capturedMs) / 1000);

  const periodStartMs = snapshot.periodStart
    ? new Date(snapshot.periodStart).getTime()
    : Number.NaN;
  const periodElapsedSeconds =
    Number.isNaN(periodStartMs) || Number.isNaN(capturedMs)
      ? null
      : Math.max(0, (capturedMs - periodStartMs) / 1000);
  const rateBaseSeconds =
    periodElapsedSeconds !== null && periodElapsedSeconds > 0
      ? periodElapsedSeconds
      : DAY_SECONDS;

  const autoRows = rows.filter((r) => r.category === "auto");
  const autoInput = autoRows.reduce((sum, r) => sum + r.inputTokens, 0);
  const autoOutput = autoRows.reduce((sum, r) => sum + r.outputTokens, 0);
  const autoCalls = autoRows.reduce((sum, r) => sum + r.calls, 0);
  const growth = elapsedSeconds / rateBaseSeconds;
  const addedAutoInputTokens = autoInput * growth;

  const weekly = snapshot.weeklyUsedPercent;
  const frame = snapshot.weeklyFrameEstimate;
  let weeklyRaw: number | null = null;
  if (weekly !== null && frame !== null && frame > 0) {
    weeklyRaw = weekly + (addedAutoInputTokens / frame) * 100;
  } else if (weekly !== null) {
    const autoShare =
      snapshot.totalInputTokens > 0 ? autoInput / snapshot.totalInputTokens : 0;
    weeklyRaw = weekly + (weekly / (7 * DAY_SECONDS)) * elapsedSeconds * autoShare;
  }

  return {
    elapsedSeconds,
    periodElapsedSeconds,
    addedAutoInputTokens,
    totalInputTokens: snapshot.totalInputTokens + addedAutoInputTokens,
    totalOutputTokens: snapshot.totalOutputTokens + autoOutput * growth,
    totalCalls: snapshot.totalCalls + autoCalls * growth,
    weeklyUsedPercent: weeklyRaw === null ? null : Math.min(100, weeklyRaw),
    weeklyCapped: weeklyRaw !== null && weeklyRaw > 100,
    autoRowFactor: 1 + growth,
  };
}

export function App() {
  const queryClient = useQueryClient();
  const dashboard = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => api.getDashboard({}),
  });
  const [notice, setNotice] = useState("");
  const [labelManagerOpen, setLabelManagerOpen] = useState(false);
  const sync = useMutation({
    mutationFn: () => api.requestSync({}),
    onSuccess: (result) => setNotice(result.message),
    onError: () => setNotice("同期を開始できませんでした。時間をおいて再度お試しください。"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });

  const data = dashboard.data;
  const latest = data?.latest ?? null;
  const labels = data?.labels ?? [];

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, []);
  const estimate = latest && data ? estimateNow(latest, data.rows, nowMs) : null;

  const frame = latest?.weeklyFrameEstimate ?? null;
  const denominator =
    frame !== null && frame > 0 ? frame : (latest?.totalInputTokens ?? 0);
  const percentOf = (tokens: number) =>
    denominator > 0 ? (tokens / denominator) * 100 : 0;

  // Layout: local edits win over the saved layout so a refetch never
  // clobbers an in-flight edit. Every change saves immediately (no
  // debounce window to lose on reload), serialized so a slow save can
  // never overwrite a newer one; only the latest pending layout is sent.
  const [localLayout, setLocalLayout] = useState<LayoutConfig | null>(null);
  const layout: LayoutConfig = localLayout ?? data?.layout ?? DEFAULT_LAYOUT;
  const columns = layout.columns;
  const maximizedIds = layout.maximizedIds;
  const [editMode, setEditMode] = useState(false);
  const [showNote, setShowNote] = useState(false);
  // Saving itself is silent; only a failure is surfaced (with a retry).
  const [saveError, setSaveError] = useState(false);
  const saveInFlight = useRef(false);
  const pendingSave = useRef<LayoutConfig | null>(null);

  const queueSave = (payload: LayoutConfig) => {
    pendingSave.current = payload;
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    void (async () => {
      while (pendingSave.current !== null) {
        const next = pendingSave.current;
        pendingSave.current = null;
        try {
          await api.saveLayout(next);
          queryClient.setQueryData<Dashboard>(["dashboard"], (old) =>
            old ? { ...old, layout: next } : old,
          );
          setSaveError(false);
        } catch {
          setSaveError(true);
          break;
        }
      }
      saveInFlight.current = false;
    })();
  };

  const updateLayout = (nextColumns: WidgetColumn[], nextMaximized: string[]) => {
    const cleaned = nextColumns.filter((column) => column.length > 0);
    // Maximized only means something inside a two-widget column.
    const pairedIds = new Set(
      cleaned.filter((column) => column.length === 2).flatMap((c) => c.map((w) => w.id)),
    );
    const next: LayoutConfig = {
      columns: cleaned,
      maximizedIds: nextMaximized.filter((id) => pairedIds.has(id)),
    };
    setLocalLayout(next);
    queueSave(next);
  };

  const toggleMaximize = (widget: Widget) => {
    if (maximizedIds.includes(widget.id)) {
      updateLayout(columns, maximizedIds.filter((id) => id !== widget.id));
      return;
    }
    const column = columns.find((c) => c.some((w) => w.id === widget.id)) ?? [];
    const mateIds = new Set(column.map((w) => w.id));
    updateLayout(columns, [
      ...maximizedIds.filter((id) => !mateIds.has(id)),
      widget.id,
    ]);
  };

  // Horizontal paging. Page 0 is the overview/estimate/history column;
  // task columns are pages 1..N. Every column lives inside the same
  // horizontal scroll area — nothing is pinned beside it — so the left
  // column scrolls away with the rest at any viewport width.
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const leftColumnEl = useRef<HTMLDivElement | null>(null);
  const columnEls = useRef(new Map<number, HTMLElement>());
  const indexBarRef = useRef<HTMLElement | null>(null);
  const chipEls = useRef(new Map<string, HTMLButtonElement>());
  const [activePage, setActivePage] = useState(0);
  const activePageRef = useRef(0);
  activePageRef.current = activePage;
  const totalPages = columns.length + 1;
  // Page-turn emulation only while a single column is on screen; with
  // two or more columns visible, wheel input is plain horizontal scroll.
  const [pageTurnMode, setPageTurnMode] = useState(true);
  const pageTurnModeRef = useRef(true);
  pageTurnModeRef.current = pageTurnMode;
  // While a page-turn animation runs, further swipe input is ignored so
  // one wheel gesture (many line events) turns exactly one page.
  const swipeLockUntil = useRef(0);
  const swipeTargetLeft = useRef<number | null>(null);

  const measureVisibleColumns = (): number => {
    const container = columnsRef.current;
    if (!container) return 1;
    const containerRect = container.getBoundingClientRect();
    let visible = 0;
    const els: (HTMLElement | null)[] = [
      leftColumnEl.current,
      ...columnEls.current.values(),
    ];
    for (const el of els) {
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      const overlap =
        Math.min(rect.right, containerRect.right) - Math.max(rect.left, containerRect.left);
      if (overlap > 40) visible += 1;
    }
    return Math.max(1, visible);
  };

  useEffect(() => {
    const container = columnsRef.current;
    if (!container) return;
    const measure = () => setPageTurnMode(measureVisibleColumns() < 2);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
    // measureVisibleColumns reads refs; re-run when layout shape changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns.length, data, latest]);

  useEffect(() => {
    chipEls.current
      .get(String(activePage))
      ?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [activePage, columns]);

  /**
   * Scroll position that parks each column with the container's left
   * padding preserved in front of it (the column never sticks to the
   * screen edge). Derived from live rects plus the actual computed
   * padding, so it stays correct at any breakpoint. The container's
   * scroll-padding-left is set to the same padding, which makes
   * scroll-snap land on exactly these positions instead of aligning
   * the column flush with the snapport edge.
   */
  const pageTargetLefts = (): (number | null)[] => {
    const container = columnsRef.current;
    if (!container) return [];
    const paddingLeft = parseFloat(getComputedStyle(container).paddingLeft) || 0;
    const containerLeft = container.getBoundingClientRect().left;
    const targetFor = (el: HTMLElement | null | undefined): number | null =>
      el
        ? Math.max(
            0,
            container.scrollLeft + el.getBoundingClientRect().left - containerLeft - paddingLeft,
          )
        : null;
    return [
      targetFor(leftColumnEl.current),
      ...columns.map((_, index) => targetFor(columnEls.current.get(index))),
    ];
  };

  const scrollToPage = (page: number) => {
    const container = columnsRef.current;
    if (!container) return;
    const clamped = Math.max(0, Math.min(totalPages - 1, page));
    const targetLeft = pageTargetLefts()[clamped];
    if (targetLeft === null || targetLeft === undefined) return;
    swipeTargetLeft.current = targetLeft;
    swipeLockUntil.current = Date.now() + 700;
    container.scrollTo({ left: targetLeft, behavior: "smooth" });
    setActivePage(clamped);
  };
  const scrollRaf = useRef<number | null>(null);
  const onColumnsScroll = () => {
    if (scrollRaf.current !== null) return;
    scrollRaf.current = window.requestAnimationFrame(() => {
      scrollRaf.current = null;
      const container = columnsRef.current;
      if (!container) return;
      // Unlock as soon as the page-turn animation lands.
      if (
        swipeTargetLeft.current !== null &&
        Math.abs(container.scrollLeft - swipeTargetLeft.current) < 2
      ) {
        swipeTargetLeft.current = null;
        swipeLockUntil.current = 0;
      }
      if (
        container.scrollLeft > 2 &&
        container.scrollLeft + container.clientWidth >= container.scrollWidth - 2
      ) {
        setActivePage(Math.max(0, totalPages - 1));
        return;
      }
      // Current page = the column whose parked position (padding
      // preserved) is nearest the current scroll position.
      let best = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      pageTargetLefts().forEach((targetLeft, page) => {
        if (targetLeft === null) return;
        const distance = Math.abs(targetLeft - container.scrollLeft);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = page;
        }
      });
      setActivePage(best);
    });
  };

  // Horizontal scroll intent, from two sources: vertical wheel over
  // the index bar, and horizontal wheel / trackpad swipe over a widget
  // body (vertical input there stays inside the widget; only the
  // horizontal part is forwarded to the column area). Either way the
  // same rules apply: one page per gesture while a single column is
  // visible (locked during the animation), otherwise plain horizontal
  // scrolling. Registered non-passively so the page itself never moves.
  useEffect(() => {
    const bar = indexBarRef.current;
    const columnsEl = columnsRef.current;
    if (!bar && !columnsEl) return;
    const forwardHorizontal = (event: WheelEvent, delta: number) => {
      const container = columnsRef.current;
      if (!container) return;
      event.preventDefault();
      // Normalize line/page deltas (e.g. Firefox mouse wheel) to pixels.
      const factor =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? container.clientWidth : 1;
      const pixels = delta * factor;
      if (!pageTurnModeRef.current) {
        container.scrollLeft += pixels;
        return;
      }
      // Ignore the decaying tail of a trackpad gesture so momentum
      // alone never turns a second page.
      if (Math.abs(pixels) < 8) return;
      if (Date.now() < swipeLockUntil.current) return;
      const direction = pixels > 0 ? 1 : -1;
      const target = activePageRef.current + direction;
      if (target < 0 || target > columns.length) return;
      scrollToPage(target);
    };
    const onIndexWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      forwardHorizontal(event, event.deltaY);
    };
    const onColumnsWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      forwardHorizontal(event, event.deltaX);
    };
    bar?.addEventListener("wheel", onIndexWheel, { passive: false });
    columnsEl?.addEventListener("wheel", onColumnsWheel, { passive: false });
    return () => {
      bar?.removeEventListener("wheel", onIndexWheel);
      columnsEl?.removeEventListener("wheel", onColumnsWheel);
    };
    // scrollToPage reads refs/state captured here; re-register on shape change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, latest, columns.length]);

  // Unlock on native scrollend too (animation may end off-target).
  useEffect(() => {
    const container = columnsRef.current;
    if (!container) return;
    const onScrollEnd = () => {
      swipeTargetLeft.current = null;
      swipeLockUntil.current = 0;
    };
    container.addEventListener("scrollend", onScrollEnd);
    return () => container.removeEventListener("scrollend", onScrollEnd);
  }, [data, latest]);

  const locate = (id: string): { column: number; slot: number } => {
    for (let column = 0; column < columns.length; column += 1) {
      const slot = (columns[column] ?? []).findIndex((w) => w.id === id);
      if (slot >= 0) return { column, slot };
    }
    return { column: -1, slot: -1 };
  };

  const addWidget = (kind: WidgetKind) => {
    const widget: Widget = { id: newWidgetId(), kind, filters: [] };
    updateLayout([...columns, [widget]], maximizedIds);
    window.setTimeout(() => scrollToPage(columns.length + 1), 60);
  };
  const removeWidget = (id: string) =>
    updateLayout(
      columns.map((column) => column.filter((w) => w.id !== id)),
      maximizedIds,
    );
  const swapInColumn = (id: string, direction: -1 | 1) => {
    const { column, slot } = locate(id);
    const target = slot + direction;
    const current = columns[column];
    if (!current || target < 0 || target >= current.length) return;
    const nextColumn = [...current];
    const a = nextColumn[slot];
    const b = nextColumn[target];
    if (!a || !b) return;
    nextColumn[slot] = b;
    nextColumn[target] = a;
    updateLayout(
      columns.map((c, i) => (i === column ? nextColumn : c)),
      maximizedIds,
    );
  };
  const moveToColumn = (id: string, direction: -1 | 1) => {
    const { column, slot } = locate(id);
    const targetIndex = column + direction;
    const source = columns[column];
    const target = columns[targetIndex];
    const widget = source?.[slot];
    if (!source || !target || !widget || target.length >= 2) return;
    updateLayout(
      columns.map((c, i) => {
        if (i === column) return c.filter((w) => w.id !== id);
        if (i === targetIndex) return [...c, widget];
        return c;
      }),
      maximizedIds,
    );
    window.setTimeout(() => scrollToPage(targetIndex + 1), 60);
  };
  const splitToNewColumn = (id: string) => {
    const { column, slot } = locate(id);
    const source = columns[column];
    const widget = source?.[slot];
    if (!source || !widget || source.length < 2) return;
    const next = columns.map((c, i) =>
      i === column ? c.filter((w) => w.id !== id) : c,
    );
    next.splice(column + 1, 0, [widget]);
    updateLayout(next, maximizedIds);
    window.setTimeout(() => scrollToPage(column + 2), 60);
  };
  const moveColumn = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    const a = next[index];
    const b = next[target];
    if (!a || !b) return;
    next[index] = b;
    next[target] = a;
    updateLayout(next, maximizedIds);
    window.setTimeout(() => scrollToPage(target + 1), 60);
  };
  const patchWidget = (id: string, patch: Partial<Widget>) =>
    updateLayout(
      columns.map((column) =>
        column.map((w) => (w.id === id ? { ...w, ...patch } : w)),
      ),
      maximizedIds,
    );

  const setTaskLabel = useMutation({
    mutationFn: (args: { bucket: string; labelId: number; assigned: boolean }) =>
      api.setTaskLabel(args),
    onMutate: (args) => {
      queryClient.setQueryData<Dashboard>(["dashboard"], (old) =>
        old
          ? {
              ...old,
              rows: old.rows.map((row) =>
                row.bucket === args.bucket
                  ? {
                      ...row,
                      labelIds: args.assigned
                        ? [...new Set([...row.labelIds, args.labelId])]
                        : row.labelIds.filter((id) => id !== args.labelId),
                    }
                  : row,
              ),
            }
          : old,
      );
    },
    onError: () => setNotice("ラベルの変更に失敗しました。"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });
  const setDisplayName = useMutation({
    mutationFn: (args: { bucket: string; displayName: string | null }) =>
      api.setDisplayName(args),
    onSuccess: (_result, args) =>
      setNotice(
        args.displayName === null
          ? "表示名を元の名前に戻しました。"
          : `表示名を「${args.displayName}」に変更しました。`,
      ),
    onError: () => setNotice("表示名の変更に失敗しました。"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });

  const rowsFor = (widget: Widget): Row[] => {
    if (!data) return [];
    return applyFilters(
      data.rows.filter((r) => r.category === widget.kind),
      widget.filters,
    );
  };
  const categoryTotal = (widget: Widget): number =>
    data ? data.rows.filter((r) => r.category === widget.kind).length : 0;

  const widgetSummary = (widget: Widget): { summary: string; sub?: string } => {
    if (!latest || !data) return { summary: "—" };
    const rows = rowsFor(widget);
    const tokens = rows.reduce((sum, r) => sum + r.inputTokens, 0);
    const filtered = widget.filters.length > 0;
    return {
      summary: formatMainPercent(percentOf(tokens)),
      sub: `入力 ${formatTokens(tokens)}${filtered ? ` ・ ${rows.length}/${categoryTotal(widget)}件` : ""}`,
    };
  };

  /** Index entries are per column: "A" for a single widget, "A＋B" when stacked. */
  const columnTitle = (column: Widget[]): string =>
    column.map((widget) => widgetTitle(widget)).join("＋");

  /**
   * Column total for the index: the union of the tasks its widgets show
   * (a task matched by two stacked widgets counts once), as a share of
   * the weekly frame.
   */
  const columnSummary = (column: Widget[]): string => {
    const seen = new Set<string>();
    let tokens = 0;
    for (const widget of column) {
      for (const row of rowsFor(widget)) {
        const key = `${row.category}:${row.bucket}`;
        if (seen.has(key)) continue;
        seen.add(key);
        tokens += row.inputTokens;
      }
    }
    return formatMainPercent(percentOf(tokens));
  };

  const overviewSummary = latest ? formatPercent(latest.weeklyUsedPercent) : "—";
  const estimateSummary =
    latest && estimate
      ? frame !== null
        ? formatMainPercent(percentOf(estimate.totalInputTokens))
        : formatTokens(Math.round(estimate.totalInputTokens))
      : "—";
  const historySummary = data ? `${data.history.length}件` : "—";

  const renderOverviewColumn = () => {
    if (!data || !latest || !estimate) return null;
    return (
      <div className="widget-scroll flex h-full min-h-0 flex-col gap-4 overflow-y-auto overscroll-y-contain">
        <Panel
          title="概要"
          subtitle="週間上限（実測）"
          summary={overviewSummary}
          sizing="natural"
        >
          <Gauge
            snapshot={latest}
            totalPercent={percentOf(latest.totalInputTokens)}
            hasFrame={frame !== null}
            nowMs={nowMs}
          />
        </Panel>
        <Panel
          title="現在地の推測値"
          subtitle="自動タスクのみ線形外挿"
          summary={estimateSummary}
          summaryAccent
          dashed
          sizing="natural"
        >
          <EstimatePanel
            snapshot={latest}
            estimate={estimate}
            percentOf={percentOf}
            hasFrame={frame !== null}
          />
        </Panel>
        <Panel
          title="同期履歴"
          subtitle={`直近${data.history.length}件`}
          summary={historySummary}
          sizing="fill"
          scrollable
          minHeight={160}
        >
          <History history={data.history} />
        </Panel>
      </div>
    );
  };

  const renderWidget = (widget: Widget, columnIndex: number, slot: number) => {
    if (!data || !latest || !estimate) return null;
    const { summary, sub } = widgetSummary(widget);
    const column = columns[columnIndex] ?? [];
    const paired = column.length === 2;
    const isMaximized = paired && maximizedIds.includes(widget.id);
    const mateMaximized =
      paired && column.some((w) => w.id !== widget.id && maximizedIds.includes(w.id));
    const sizing = !paired
      ? "fill"
      : isMaximized
        ? "fill"
        : mateMaximized
          ? "minimized"
          : "split";
    const prevColumn = columns[columnIndex - 1];
    const nextColumn = columns[columnIndex + 1];
    return (
      <WidgetShell
        key={widget.id}
        widget={widget}
        labels={labels}
        summary={summary}
        summarySub={sub}
        sizing={sizing}
        paired={paired}
        isMaximized={isMaximized}
        onToggleMaximize={() => toggleMaximize(widget)}
        editMode={editMode}
        canSwapUp={slot > 0}
        canSwapDown={slot < column.length - 1}
        canMoveLeft={prevColumn !== undefined && prevColumn.length < 2}
        canMoveRight={nextColumn !== undefined && nextColumn.length < 2}
        canSplit={paired}
        canMoveColumnLeft={columnIndex > 0}
        canMoveColumnRight={columnIndex < columns.length - 1}
        onSwap={(direction) => swapInColumn(widget.id, direction)}
        onMoveToColumn={(direction) => moveToColumn(widget.id, direction)}
        onSplit={() => splitToNewColumn(widget.id)}
        onMoveColumn={(direction) => moveColumn(columnIndex, direction)}
        onRemove={() => removeWidget(widget.id)}
        onPatch={(patch) => patchWidget(widget.id, patch)}
        onOpenLabels={() => setLabelManagerOpen(true)}
      >
        <CategorySection
          rows={rowsFor(widget)}
          percentOf={percentOf}
          hasFrame={frame !== null}
          estimate={estimate}
          showPace={widget.kind === "auto"}
          labels={labels}
          editMode={editMode}
          onToggleLabel={(bucket, labelId, assigned) =>
            setTaskLabel.mutate({ bucket, labelId, assigned })
          }
          onSetDisplayName={(bucket, displayName) =>
            setDisplayName.mutate({ bucket, displayName })
          }
          onOpenLabels={() => setLabelManagerOpen(true)}
          emptyMessage={
            widget.filters.length > 0
              ? "フィルターに一致するタスクはありません。"
              : "このカテゴリのデータはありません。"
          }
        />
      </WidgetShell>
    );
  };

  return (
    <div className="relative flex h-[100dvh] flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <header className="flex flex-none flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 pt-3 pb-2 sm:flex-nowrap sm:px-5">
        <p className="min-w-0 basis-full truncate text-sm text-[var(--dim)] sm:basis-auto sm:flex-1">
          {latest
            ? `${latest.periodLabel} ・ 最終同期 ${formatDateTime(latest.capturedAt)}`
            : "まだ同期されていません"}
        </p>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 sm:ml-0">
          <button
            type="button"
            aria-label="表示の説明"
            aria-haspopup="dialog"
            onClick={() => setShowNote(true)}
            className="rounded-full bg-[var(--track)] px-3 py-1.5 text-xs font-medium"
          >
            説明
          </button>
          <button
            type="button"
            aria-label="ラベルを編集"
            onClick={() => setLabelManagerOpen(true)}
            className="rounded-full bg-[var(--track)] px-3 py-1.5 text-xs font-medium"
          >
            ラベル{labels.length > 0 ? ` ${labels.length}` : ""}
          </button>
          {latest && (
            <button
              type="button"
              aria-pressed={editMode}
              onClick={() => setEditMode((prev) => !prev)}
              className={`rounded-full px-3 py-1.5 text-xs font-medium ${
                editMode
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "bg-[var(--track)] text-[var(--text)]"
              }`}
            >
              {editMode ? (
                "編集を終える"
              ) : (
                <>
                  <span className="sm:hidden">編集</span>
                  <span className="hidden sm:inline">配置・フィルターを編集</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            aria-label="今すぐ同期"
            onClick={() => sync.mutate()}
            disabled={sync.isPending}
            className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
          >
            {sync.isPending ? "開始中…" : "今すぐ同期"}
          </button>
        </span>
      </header>

      {dashboard.isPending && (
        <p className="flex-1 px-4 py-10 text-sm text-[var(--dim)]">読み込み中…</p>
      )}
      {dashboard.error && (
        <p className="flex-1 px-4 py-10 text-sm">読み込みに失敗しました。再度開き直してください。</p>
      )}

      {data && !latest && (
        <section className="mx-4 rounded-[var(--radius)] bg-[var(--surface)] px-5 py-8 sm:mx-5">
          <h1 className="text-lg font-semibold">データはまだありません</h1>
          <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
            同期が実行されると、週間期間の累計使用量がタスク別に、週間上限に対するパーセンテージの多い順にここへ表示されます。タスクの登録は不要で、実測で現れたものがそのまま並びます。
          </p>
        </section>
      )}

      {data && latest && estimate && (
        <>
          {saveError && (
            <p
              role="alert"
              className="mx-4 flex flex-none flex-wrap items-center gap-2 text-xs text-[var(--warn)] sm:mx-5"
            >
              ウィジェット設定の保存に失敗しました。
              <button
                type="button"
                onClick={() => queueSave(layout)}
                className="rounded-full bg-[var(--warn)] px-3 py-1.5 text-xs font-medium text-white"
              >
                再保存
              </button>
            </p>
          )}

          {editMode && (
            <section
              aria-label="ウィジェットを追加"
              className="mx-4 mt-2 flex-none rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 sm:mx-5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">新しい列に追加</span>
                {(Object.keys(WIDGET_KIND_LABEL) as WidgetKind[]).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => addWidget(kind)}
                    aria-label={`${WIDGET_KIND_LABEL[kind]}ウィジェットを新しい列に追加`}
                    className="rounded-full bg-[var(--track)] px-3 py-1.5 text-sm font-medium"
                  >
                    ＋ {WIDGET_KIND_LABEL[kind]}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => updateLayout(DEFAULT_LAYOUT.columns, [])}
                  className="ml-auto rounded-full px-3 py-1.5 text-sm text-[var(--dim)] hover:text-[var(--text)]"
                >
                  初期配置に戻す
                </button>
              </div>
              <p className="mt-1.5 text-xs leading-5 text-[var(--dim)]">
                左1列目（概要・推測値・同期履歴）は固定されず、通常の列として横スクロールで一緒に動きます。配置の編集対象はタスクウィジェットのみです。タスクウィジェットは1列に最大2つまで積めます（2つで高さ半々、片方を列内最大化できます）。各ウィジェットの編集欄で、列の移動・列内上下の入れ替え・新しい列への分離・列ごとの並べ替え・名前変更・削除と、フィルター（表示名の文字列／ラベル／ラベル未割当）を設定できます。各タスク行のラベルの付け外し・表示名の上書きもこの編集モードで行えます。設定は変更のたびに自動保存され、再読み込みしても復元されます。
              </p>
            </section>
          )}

          <div
            ref={columnsRef}
            onScroll={onColumnsScroll}
            aria-label="ウィジェットの列"
            className={`columns-scroll flex min-h-0 min-w-0 flex-1 gap-4 overflow-x-auto overflow-y-hidden px-4 pt-3 pb-2 scroll-pl-4 sm:px-5 sm:scroll-pl-5 ${
              pageTurnMode ? "snap-x snap-mandatory" : "snap-x snap-proximity"
            }`}
          >
            <div
              ref={leftColumnEl}
              aria-label="列1（概要・推測値・同期履歴）"
              className="h-full w-full flex-none snap-start sm:w-[500px] xl:w-[540px]"
            >
              {renderOverviewColumn()}
            </div>
            {columns.map((column, columnIndex) => (
              <div
                key={column.map((w) => w.id).join("+")}
                ref={(el) => {
                  if (el) columnEls.current.set(columnIndex, el);
                  else columnEls.current.delete(columnIndex);
                }}
                aria-label={`列${columnIndex + 2}`}
                className="flex h-full w-full flex-none snap-start flex-col gap-4 sm:w-[520px] xl:w-[560px]"
              >
                {column.map((widget, slot) => renderWidget(widget, columnIndex, slot))}
              </div>
            ))}
            {columns.length === 0 && (
              <section className="flex h-full w-full flex-none snap-start flex-col items-start justify-center rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--surface)] px-5 py-8 sm:w-[520px]">
                <h2 className="text-base font-semibold">タスクウィジェットがありません</h2>
                <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
                  自動タスク／ワンショットのウィジェットを追加すると、タスク別の使用量がここに表示されます。
                </p>
                <button
                  type="button"
                  onClick={() => setEditMode(true)}
                  className="mt-4 rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--on-accent)]"
                >
                  配置を編集する
                </button>
              </section>
            )}
            <div aria-hidden="true" className="w-px flex-none" />
          </div>

          <div className="flex-none px-4 pb-safe sm:px-5">
            <nav
              ref={indexBarRef}
              aria-label="列の索引"
              className="mb-3 flex h-[52px] items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2.5 shadow-sm"
            >
              <div className="chips-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1">
                <IndexChip
                  buttonRef={(el) => {
                    if (el) chipEls.current.set("0", el);
                    else chipEls.current.delete("0");
                  }}
                  label="概要"
                  summary={overviewSummary}
                  active={activePage === 0}
                  onClick={() => scrollToPage(0)}
                />
                {columns.map((column, columnIndex) => (
                  <IndexChip
                    key={column.map((w) => w.id).join("+")}
                    buttonRef={(el) => {
                      const key = String(columnIndex + 1);
                      if (el) chipEls.current.set(key, el);
                      else chipEls.current.delete(key);
                    }}
                    label={columnTitle(column)}
                    summary={columnSummary(column)}
                    active={columnIndex + 1 === activePage}
                    onClick={() => scrollToPage(columnIndex + 1)}
                  />
                ))}
              </div>
            </nav>
          </div>
        </>
      )}

      {showNote && (
        <ExplanationModal hasFrame={frame !== null} onClose={() => setShowNote(false)} />
      )}

      {labelManagerOpen && (
        <LabelManager
          labels={labels}
          onClose={() => setLabelManagerOpen(false)}
          onChanged={() => queryClient.invalidateQueries({ queryKey: ["dashboard"] })}
          notify={setNotice}
        />
      )}

      {notice && (
        <p
          role="status"
          className="absolute right-4 bottom-24 left-4 z-30 flex items-start gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm shadow-lg sm:right-5 sm:left-auto sm:max-w-sm"
        >
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            type="button"
            aria-label="通知を閉じる"
            onClick={() => setNotice("")}
            className="shrink-0 rounded-full px-1.5 text-[var(--dim)] hover:text-[var(--text)]"
          >
            ×
          </button>
        </p>
      )}
    </div>
  );
}

/**
 * Explanation as a modal in body text (not the dimmed small print it
 * used to be), at a width the eye can track line by line.
 */
function ExplanationModal({
  hasFrame,
  onClose,
}: {
  hasFrame: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="表示の説明"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="widget-scroll max-h-[92dvh] w-full max-w-[600px] overflow-y-auto rounded-t-2xl bg-[var(--surface)] px-6 py-5 shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">説明</h2>
          <button
            type="button"
            aria-label="説明を閉じる"
            onClick={onClose}
            className="shrink-0 rounded-full bg-[var(--track)] px-3 py-1.5 text-sm font-medium"
          >
            閉じる
          </button>
        </div>
        <div className="mt-3 space-y-4 text-base leading-7">
          <p>
            メインのパーセンテージは、週間上限の推定総量（粗い総量換算）に対する各タスクの週間累計入力の割合で、小数点以下3桁まで表示しています。入力トークンはキャッシュを含む粗い総量で、課金換算そのものではありません。数値にカーソルを合わせる（長押しする）と正確な値が出ます。青い数値は推測（自動タスクのみの平均レートによる線形外挿）で、1日1回の実測同期が来ると実測値に置き換わります。「中央／最大」は直近7日の1回のモデル呼び出しあたり入力トークンの中央値と最大値です。
          </p>
          <p>
            左1列目は概要・推測値・同期履歴を積んだ列で、固定されず他の列と一緒に横スクロールします。タスクウィジェットは横並びの列で、1列に最大2つまで縦に積めます（2つのときは高さ半々、片方を列内最大化もできます）。各ウィジェットは内部で独立してスクロールします。下の索引は列単位で、概要列は「概要」1項目にまとまっています。列が1列しか見えないときは横スワイプ（PCでは下の索引バー上での縦ホイール）で1ページずつ送り、2列以上見えているときは通常の横スクロールになります。配置・フィルター・名前・最大化状態は変更のたびに保存されます。
          </p>
          <p>
            通常表示では割り当て中のラベルがタスク名の横に小さく出るだけです。ラベルの付け外しと表示名の上書きは編集モード（「配置・フィルターを編集」）で各行の「ラベル・表示名」から行えます。自動割り当て条件（表示名に文字列を含む／含まない）を設定すると、新しいタスクを検出したときに自動で付きます。既存タスクへはラベル編集の「この条件で割り当て」で一括割り当てできます。表示名を上書きすると、同期で元の名前が変わっても上書きが優先されます。ラベルの自動割り当て条件とフィルターの文字列は、どちらも表示名（上書き後）に対して判定します。
            {!hasFrame &&
              " 週間枠の推定値がまだないため、パーセンテージは合計に対する構成比で表示しています。次回の同期で週間枠に対する割合に切り替わります。"}
          </p>
        </div>
        <div className="pb-safe" />
      </div>
    </div>
  );
}

function IndexChip({
  label,
  summary,
  accent = false,
  active = false,
  onClick,
  buttonRef,
}: {
  label: string;
  summary: string;
  accent?: boolean;
  active?: boolean;
  onClick: () => void;
  buttonRef?: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      aria-label={`${label}へ移動（${summary}）`}
      aria-current={active ? "true" : undefined}
      className={`shrink-0 rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap ${
        active
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "bg-[var(--track)] text-[var(--text)]"
      }`}
    >
      {label}
      <span
        className={`ml-1.5 font-mono text-xs tabular-nums ${
          active ? "opacity-80" : accent ? "text-[var(--accent)]" : "text-[var(--dim)]"
        }`}
      >
        {summary}
      </span>
    </button>
  );
}

function LabelChip({
  label,
  onRemove,
  compact = false,
}: {
  label: LabelInfo;
  onRemove?: () => void;
  /** Small inline chip beside the task name in normal (non-edit) display. */
  compact?: boolean;
}) {
  return (
    <span
      title={label.name}
      className={
        compact
          ? "inline-flex max-w-[9rem] items-center gap-1 rounded-full px-1.5 py-px align-middle text-[11px] leading-4 font-medium whitespace-nowrap"
          : "inline-flex items-center gap-1 rounded-full px-2 py-0.5 align-middle text-xs font-medium"
      }
      style={{
        backgroundColor: label.color
          ? `color-mix(in srgb, ${label.color} 16%, transparent)`
          : "var(--track)",
      }}
    >
      <span
        aria-hidden="true"
        className={`${compact ? "h-1.5 w-1.5" : "h-2 w-2"} flex-none rounded-full`}
        style={{ backgroundColor: label.color ?? "var(--dim)" }}
      />
      <span className={compact ? "truncate" : undefined}>{label.name}</span>
      {onRemove && (
        <button
          type="button"
          aria-label={`ラベル「${label.name}」を外す`}
          onClick={onRemove}
          className="min-h-0 rounded-full px-0.5 text-[var(--dim)] hover:text-[var(--text)]"
        >
          ×
        </button>
      )}
    </span>
  );
}

type PanelSizing = "natural" | "fill" | "split" | "minimized";

/**
 * Framed panel with a pinned header. Scrollable bodies show an inset
 * shadow at the bottom inner edge while more content sits below, and a
 * header shadow while content is scrolled up — the bottom shadow is the
 * exact mirror of the header shadow (same offset magnitude, blur,
 * spread, and color, inset from the bottom edge), no text hints. The
 * thin scrollbar stays visible.
 */
function Panel({
  title,
  subtitle,
  summary,
  summarySub,
  summaryAccent = false,
  dashed = false,
  sizing,
  scrollable = false,
  minHeight,
  headerExtra,
  filterChips,
  editor,
  children,
}: {
  title: string;
  subtitle?: string;
  summary: string;
  summarySub?: string;
  summaryAccent?: boolean;
  dashed?: boolean;
  sizing: PanelSizing;
  scrollable?: boolean;
  minHeight?: number;
  headerExtra?: ReactNode;
  filterChips?: string[];
  editor?: ReactNode;
  children: ReactNode;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const measureScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    setCanScrollUp(el.scrollTop > 2);
    setCanScrollDown(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
  };
  useEffect(() => {
    if (!scrollable) return;
    measureScroll();
    const el = bodyRef.current;
    if (!el) return;
    const observer = new ResizeObserver(measureScroll);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  });

  const minimized = sizing === "minimized";
  return (
    <section
      aria-label={title}
      style={minHeight !== undefined ? { minHeight } : undefined}
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--radius)] bg-[var(--surface)] ${
        sizing === "fill" || sizing === "split" ? "flex-1" : "flex-none"
      } ${dashed ? "border border-dashed border-[var(--accent)]" : "border border-[var(--border)]"}`}
    >
      <h2
        className={`relative z-10 flex-none bg-[var(--surface)] transition-shadow ${
          scrollable && !minimized && canScrollUp
            ? "shadow-[0_10px_14px_-10px_rgba(0,0,0,0.45)]"
            : ""
        }`}
      >
        <span className="flex w-full items-baseline gap-2 px-4 py-3 sm:px-5">
          <span className="min-w-0">
            <span className="text-sm font-semibold break-words">{title}</span>
            {subtitle && !minimized && (
              <span className="ml-2 text-xs font-normal text-[var(--dim)]">{subtitle}</span>
            )}
          </span>
          <span className="ml-auto shrink-0 text-right">
            <span
              className={`font-mono text-base font-semibold tabular-nums ${
                summaryAccent ? "text-[var(--accent)]" : ""
              }`}
            >
              {summary}
            </span>
            {summarySub && !minimized && (
              <span className="ml-2 hidden font-mono text-xs text-[var(--dim)] tabular-nums min-[480px]:inline">
                {summarySub}
              </span>
            )}
          </span>
          {headerExtra}
        </span>
        {filterChips && filterChips.length > 0 && !minimized && (
          <span className="flex flex-wrap gap-1.5 px-4 pb-2.5 sm:px-5">
            {filterChips.map((chip, i) => (
              <span
                key={`${chip}-${i}`}
                className="rounded-full bg-[var(--track)] px-2 py-0.5 text-xs text-[var(--dim)]"
              >
                {chip}
              </span>
            ))}
          </span>
        )}
      </h2>
      {!minimized && editor}
      {!minimized &&
        (scrollable ? (
          <div className="relative min-h-0 flex-1">
            <div
              ref={bodyRef}
              onScroll={measureScroll}
              className="widget-scroll absolute inset-0 overflow-y-auto overscroll-y-contain"
            >
              {children}
            </div>
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-x-0 bottom-0 h-10 transition-opacity ${
                canScrollDown ? "opacity-100" : "opacity-0"
              }`}
              style={{
                boxShadow: "inset 0 -10px 14px -10px rgba(0,0,0,0.45)",
              }}
            />
          </div>
        ) : (
          <div className="min-h-0 flex-none">{children}</div>
        ))}
    </section>
  );
}

function WidgetShell({
  widget,
  labels,
  summary,
  summarySub,
  sizing,
  paired,
  isMaximized,
  onToggleMaximize,
  editMode,
  canSwapUp,
  canSwapDown,
  canMoveLeft,
  canMoveRight,
  canSplit,
  canMoveColumnLeft,
  canMoveColumnRight,
  onSwap,
  onMoveToColumn,
  onSplit,
  onMoveColumn,
  onRemove,
  onPatch,
  onOpenLabels,
  children,
}: {
  widget: Widget;
  labels: LabelInfo[];
  summary: string;
  summarySub?: string;
  sizing: PanelSizing;
  paired: boolean;
  isMaximized: boolean;
  onToggleMaximize: () => void;
  editMode: boolean;
  canSwapUp: boolean;
  canSwapDown: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  canSplit: boolean;
  canMoveColumnLeft: boolean;
  canMoveColumnRight: boolean;
  onSwap: (direction: -1 | 1) => void;
  onMoveToColumn: (direction: -1 | 1) => void;
  onSplit: () => void;
  onMoveColumn: (direction: -1 | 1) => void;
  onRemove: () => void;
  onPatch: (patch: Partial<Widget>) => void;
  onOpenLabels: () => void;
  children: ReactNode;
}) {
  const title = widgetTitle(widget);
  return (
    <Panel
      title={title}
      subtitle={WIDGET_KIND_SUBTITLE[widget.kind]}
      summary={summary}
      summarySub={summarySub}
      sizing={sizing}
      scrollable
      filterChips={widget.filters.map((filter) => filterChipText(filter, labels))}
      headerExtra={
        paired ? (
          <button
            type="button"
            aria-label={
              isMaximized
                ? `${title}の最大化を解除して分割表示に戻す`
                : `${title}を列内で最大化`
            }
            aria-pressed={isMaximized}
            onClick={onToggleMaximize}
            className="shrink-0 self-center rounded-full bg-[var(--track)] px-2.5 py-1 text-xs font-medium"
          >
            {isMaximized ? "分割に戻す" : "最大化"}
          </button>
        ) : undefined
      }
      editor={
        editMode ? (
          <WidgetEditor
            widget={widget}
            labels={labels}
            canSwapUp={canSwapUp}
            canSwapDown={canSwapDown}
            canMoveLeft={canMoveLeft}
            canMoveRight={canMoveRight}
            canSplit={canSplit}
            canMoveColumnLeft={canMoveColumnLeft}
            canMoveColumnRight={canMoveColumnRight}
            onSwap={onSwap}
            onMoveToColumn={onMoveToColumn}
            onSplit={onSplit}
            onMoveColumn={onMoveColumn}
            onRemove={onRemove}
            onPatch={onPatch}
            onOpenLabels={onOpenLabels}
          />
        ) : undefined
      }
    >
      {children}
    </Panel>
  );
}

function EditorButton({
  label,
  ariaLabel,
  disabled = false,
  danger = false,
  onClick,
}: {
  label: string;
  ariaLabel: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-full bg-[var(--track)] px-2.5 py-1 text-xs font-medium disabled:opacity-40 ${
        danger ? "text-[var(--warn)]" : ""
      }`}
    >
      {label}
    </button>
  );
}

function WidgetEditor({
  widget,
  labels,
  canSwapUp,
  canSwapDown,
  canMoveLeft,
  canMoveRight,
  canSplit,
  canMoveColumnLeft,
  canMoveColumnRight,
  onSwap,
  onMoveToColumn,
  onSplit,
  onMoveColumn,
  onRemove,
  onPatch,
  onOpenLabels,
}: {
  widget: Widget;
  labels: LabelInfo[];
  canSwapUp: boolean;
  canSwapDown: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  canSplit: boolean;
  canMoveColumnLeft: boolean;
  canMoveColumnRight: boolean;
  onSwap: (direction: -1 | 1) => void;
  onMoveToColumn: (direction: -1 | 1) => void;
  onSplit: () => void;
  onMoveColumn: (direction: -1 | 1) => void;
  onRemove: () => void;
  onPatch: (patch: Partial<Widget>) => void;
  onOpenLabels: () => void;
}) {
  const title = widgetTitle(widget);
  const [draftKind, setDraftKind] = useState<WidgetFilter["kind"]>("text");
  const [draftText, setDraftText] = useState("");
  const [draftMode, setDraftMode] = useState<"include" | "exclude">("include");
  const [draftLabelId, setDraftLabelId] = useState<number | null>(null);
  const [draftError, setDraftError] = useState("");
  const effectiveLabelId = draftLabelId ?? labels[0]?.id ?? null;

  const addFilter = () => {
    if (widget.filters.length >= 8) {
      setDraftError("フィルターは最大8件までです。");
      return;
    }
    let filter: WidgetFilter;
    if (draftKind === "text") {
      const text = draftText.trim();
      if (!text) {
        setDraftError("フィルターの文字列を入力してください。");
        return;
      }
      filter = { kind: "text", text, mode: draftMode, labelId: null };
    } else if (draftKind === "label") {
      if (effectiveLabelId === null) {
        setDraftError("先にラベルを作成してください。");
        return;
      }
      filter = { kind: "label", text: "", mode: "include", labelId: effectiveLabelId };
    } else {
      filter = { kind: "unlabeled", text: "", mode: "include", labelId: null };
    }
    setDraftError("");
    setDraftText("");
    onPatch({ filters: [...widget.filters, filter] });
  };

  return (
    <div className="widget-scroll max-h-[70%] flex-none overflow-y-auto border-t border-dashed border-[var(--border)] px-4 py-3 sm:px-5">
      <label className="flex min-w-0 items-center gap-2 text-xs text-[var(--dim)]">
        名前
        <input
          {...FIELDS.saveLayout.columns.title}
          aria-label={`${title}の名前`}
          value={widget.title ?? ""}
          placeholder={WIDGET_KIND_LABEL[widget.kind]}
          onChange={(event) => onPatch({ title: event.target.value })}
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
        />
      </label>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <EditorButton
          label="↑ 上と入れ替え"
          ariaLabel={`${title}を列内で上と入れ替え`}
          disabled={!canSwapUp}
          onClick={() => onSwap(-1)}
        />
        <EditorButton
          label="↓ 下と入れ替え"
          ariaLabel={`${title}を列内で下と入れ替え`}
          disabled={!canSwapDown}
          onClick={() => onSwap(1)}
        />
        <EditorButton
          label="← 前の列へ"
          ariaLabel={`${title}を前の列へ移動`}
          disabled={!canMoveLeft}
          onClick={() => onMoveToColumn(-1)}
        />
        <EditorButton
          label="→ 次の列へ"
          ariaLabel={`${title}を次の列へ移動`}
          disabled={!canMoveRight}
          onClick={() => onMoveToColumn(1)}
        />
        <EditorButton
          label="新しい列へ分離"
          ariaLabel={`${title}を新しい列へ分離`}
          disabled={!canSplit}
          onClick={onSplit}
        />
        <EditorButton
          label="列ごと←"
          ariaLabel={`${title}の列を前へ移動`}
          disabled={!canMoveColumnLeft}
          onClick={() => onMoveColumn(-1)}
        />
        <EditorButton
          label="列ごと→"
          ariaLabel={`${title}の列を後へ移動`}
          disabled={!canMoveColumnRight}
          onClick={() => onMoveColumn(1)}
        />
        <EditorButton
          label="削除"
          ariaLabel={`${title}を削除`}
          danger
          onClick={onRemove}
        />
      </div>
      <div className="mt-3">
        <p className="text-xs font-semibold text-[var(--dim)]">
          フィルター（すべて満たすものだけ表示。文字列は表示名に対して判定）
        </p>
        {widget.filters.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {widget.filters.map((filter, i) => (
              <li
                key={`${filter.kind}-${filter.text}-${filter.labelId ?? ""}-${i}`}
                className="flex items-center gap-1 rounded-full bg-[var(--track)] py-0.5 pr-1 pl-2.5 text-xs"
              >
                {filterChipText(filter, labels)}
                <button
                  type="button"
                  aria-label={`フィルター「${filterChipText(filter, labels)}」を削除`}
                  onClick={() =>
                    onPatch({ filters: widget.filters.filter((_, j) => j !== i) })
                  }
                  className="rounded-full px-1.5 py-0.5 text-[var(--dim)] hover:text-[var(--text)]"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select
            aria-label={`${title}のフィルター種別`}
            value={draftKind}
            onChange={(event) => {
              const value = event.target.value;
              setDraftKind(
                value === "label" ? "label" : value === "unlabeled" ? "unlabeled" : "text",
              );
              setDraftError("");
            }}
            className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)]"
          >
            <option value="text">表示名の文字列</option>
            <option value="label">ラベル</option>
            <option value="unlabeled">ラベル未割当</option>
          </select>
          {draftKind === "text" && (
            <>
              <input
                {...FIELDS.saveLayout.columns.filters.text}
                aria-label={`${title}のフィルター文字列`}
                value={draftText}
                placeholder="例: スペース"
                onChange={(event) => {
                  setDraftText(event.target.value);
                  if (draftError) setDraftError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addFilter();
                  }
                }}
                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
              />
              <select
                aria-label={`${title}のフィルター条件`}
                value={draftMode}
                onChange={(event) =>
                  setDraftMode(event.target.value === "exclude" ? "exclude" : "include")
                }
                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)]"
              >
                <option value="include">を含む</option>
                <option value="exclude">を含まない</option>
              </select>
            </>
          )}
          {draftKind === "label" &&
            (labels.length > 0 ? (
              <select
                aria-label={`${title}のフィルターラベル`}
                value={effectiveLabelId ?? ""}
                onChange={(event) => setDraftLabelId(Number(event.target.value))}
                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)]"
              >
                {labels.map((label) => (
                  <option key={label.id} value={label.id}>
                    {label.name}
                  </option>
                ))}
              </select>
            ) : (
              <button
                type="button"
                onClick={onOpenLabels}
                className="rounded-full bg-[var(--track)] px-3 py-1.5 text-sm font-medium"
              >
                ラベルを作成
              </button>
            ))}
          <button
            type="button"
            onClick={addFilter}
            aria-label={`${title}にフィルターを追加`}
            className="rounded-full bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--on-accent)]"
          >
            追加
          </button>
        </div>
        {draftError && (
          <p role="alert" className="mt-1.5 text-xs text-[var(--warn)]">
            {draftError}
          </p>
        )}
      </div>
    </div>
  );
}

function conditionSummary(conditions: LabelCondition[]): string {
  if (conditions.length === 0) return "条件なし（手動のみ）";
  return conditions
    .map((c) => `「${c.text}」を${c.mode === "include" ? "含む" : "含まない"}`)
    .join(" かつ ");
}

function LabelManager({
  labels,
  onClose,
  onChanged,
  notify,
}: {
  labels: LabelInfo[];
  onClose: () => void;
  onChanged: () => void;
  notify: (message: string) => void;
}) {
  const [editingId, setEditingId] = useState<number | "new" | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftColor, setDraftColor] = useState<string | null>(LABEL_COLORS[0]?.value ?? null);
  const [draftConditions, setDraftConditions] = useState<LabelCondition[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const startNew = () => {
    setEditingId("new");
    setDraftName("");
    setDraftColor(LABEL_COLORS[0]?.value ?? null);
    setDraftConditions([{ text: "", mode: "include" }]);
    setError("");
    setResult("");
  };
  const startEdit = (label: LabelInfo) => {
    setEditingId(label.id);
    setDraftName(label.name);
    setDraftColor(label.color);
    setDraftConditions(label.conditions.map((c) => ({ ...c })));
    setError("");
    setResult("");
  };
  const cleanConditions = (): LabelCondition[] | null => {
    const cleaned = draftConditions
      .map((c) => ({ text: c.text.trim(), mode: c.mode }))
      .filter((c) => c.text.length > 0);
    if (cleaned.length !== draftConditions.length && draftConditions.some((c) => !c.text.trim())) {
      // Empty condition rows are dropped, not an error.
    }
    return cleaned;
  };

  const save = async (): Promise<number | null> => {
    const name = draftName.trim();
    if (!name) {
      setError("ラベル名を入力してください。");
      return null;
    }
    const conditions = cleanConditions() ?? [];
    setBusy(true);
    setError("");
    try {
      const saved = await api.saveLabel({
        id: editingId === "new" ? null : editingId,
        name,
        color: draftColor,
        conditions,
      });
      onChanged();
      return saved.id;
    } catch (e) {
      setError(e instanceof Error ? e.message : "ラベルの保存に失敗しました。");
      return null;
    } finally {
      setBusy(false);
    }
  };

  const saveAndClose = async () => {
    const id = await save();
    if (id !== null) {
      notify(`ラベル「${draftName.trim()}」を保存しました。`);
      setEditingId(null);
    }
  };

  /** Save the draft, then assign it to every current task matching the conditions. */
  const saveAndApply = async () => {
    const conditions = cleanConditions() ?? [];
    if (conditions.length === 0) {
      setError("自動割り当て条件を1つ以上入力してください。");
      return;
    }
    const id = await save();
    if (id === null) return;
    setBusy(true);
    try {
      const applied = await api.applyLabel({ id });
      onChanged();
      setResult(
        `条件に一致 ${applied.matched}件、うち ${applied.assigned}件に新規割り当てしました。`,
      );
      setEditingId(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "割り当てに失敗しました。");
    } finally {
      setBusy(false);
    }
  };

  const applyExisting = async (label: LabelInfo) => {
    setBusy(true);
    setError("");
    setResult("");
    try {
      const applied = await api.applyLabel({ id: label.id });
      onChanged();
      setResult(
        `「${label.name}」: 条件に一致 ${applied.matched}件、うち ${applied.assigned}件に新規割り当てしました。`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "割り当てに失敗しました。");
    } finally {
      setBusy(false);
    }
  };

  const deleteLabel = async (label: LabelInfo) => {
    setBusy(true);
    setError("");
    try {
      await api.deleteLabel({ id: label.id });
      onChanged();
      setConfirmDeleteId(null);
      if (editingId === label.id) setEditingId(null);
      notify(`ラベル「${label.name}」を削除しました。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "ラベルの削除に失敗しました。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="ラベル編集"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div className="widget-scroll max-h-[92dvh] w-full max-w-xl overflow-y-auto rounded-t-2xl bg-[var(--surface)] px-5 py-4 shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold">ラベル</h2>
          <button
            type="button"
            aria-label="ラベル編集を閉じる"
            onClick={onClose}
            className="rounded-full bg-[var(--track)] px-3 py-1.5 text-sm font-medium"
          >
            閉じる
          </button>
        </div>
        <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
          自動割り当て条件は表示名（上書き後）に対して判定します。条件を設定したラベルは、新しいタスクを検出したときに自動で付きます。既存タスクへは「この条件で割り当て」で一括割り当てできます。条件なしのラベルは手動付け外し専用です。
        </p>

        {labels.length === 0 && editingId === null && (
          <p className="mt-4 text-sm text-[var(--dim)]">ラベルはまだありません。</p>
        )}
        <ul className="mt-3 divide-y divide-[var(--border)]">
          {labels.map((label) => (
            <li key={label.id} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <LabelChip label={label} />
                <span className="text-xs text-[var(--dim)]">
                  現在 {label.assignedCount}件に割当
                </span>
                <span className="ml-auto flex flex-wrap gap-1.5">
                  <EditorButton
                    label="この条件で割り当て"
                    ariaLabel={`ラベル「${label.name}」をこの条件で現在のタスクへ割り当て`}
                    disabled={busy || label.conditions.length === 0}
                    onClick={() => void applyExisting(label)}
                  />
                  <EditorButton
                    label="編集"
                    ariaLabel={`ラベル「${label.name}」を編集`}
                    disabled={busy}
                    onClick={() => startEdit(label)}
                  />
                  {confirmDeleteId === label.id ? (
                    <EditorButton
                      label="本当に削除"
                      ariaLabel={`ラベル「${label.name}」を本当に削除`}
                      disabled={busy}
                      danger
                      onClick={() => void deleteLabel(label)}
                    />
                  ) : (
                    <EditorButton
                      label="削除"
                      ariaLabel={`ラベル「${label.name}」を削除`}
                      disabled={busy}
                      danger
                      onClick={() => setConfirmDeleteId(label.id)}
                    />
                  )}
                </span>
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">{conditionSummary(label.conditions)}</p>
            </li>
          ))}
        </ul>

        {editingId === null ? (
          <button
            type="button"
            onClick={startNew}
            className="mt-3 rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--on-accent)]"
          >
            ＋ 新しいラベル
          </button>
        ) : (
          <div className="mt-4 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-4 py-3">
            <h3 className="text-sm font-semibold">
              {editingId === "new" ? "新しいラベル" : "ラベルを編集"}
            </h3>
            <label className="mt-3 flex items-center gap-2 text-xs text-[var(--dim)]">
              名前
              <input
                {...FIELDS.saveLabel.name}
                aria-label="ラベル名"
                value={draftName}
                placeholder="例: Discord関連"
                onChange={(event) => setDraftName(event.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
              />
            </label>
            <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="ラベルの色">
              <span className="text-xs text-[var(--dim)]">色</span>
              {LABEL_COLORS.map((color) => (
                <button
                  key={color.value}
                  type="button"
                  aria-label={`色 ${color.name}`}
                  aria-pressed={draftColor === color.value}
                  onClick={() => setDraftColor(color.value)}
                  className={`h-7 w-7 min-h-0 rounded-full ${
                    draftColor === color.value
                      ? "ring-2 ring-[var(--text)] ring-offset-2 ring-offset-[var(--surface)]"
                      : ""
                  }`}
                  style={{ backgroundColor: color.value }}
                />
              ))}
              <button
                type="button"
                aria-label="色なし"
                aria-pressed={draftColor === null}
                onClick={() => setDraftColor(null)}
                className={`rounded-full bg-[var(--track)] px-2.5 py-1 text-xs font-medium ${
                  draftColor === null ? "ring-2 ring-[var(--text)]" : ""
                }`}
              >
                なし
              </button>
            </div>
            <p className="mt-4 text-xs font-semibold text-[var(--dim)]">
              自動割り当て条件（表示名に対して・すべて満たすもの）
            </p>
            <div className="mt-2 flex flex-col gap-2">
              {draftConditions.map((condition, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <input
                    {...FIELDS.saveLabel.conditions.text}
                    aria-label={`自動割り当て条件${i + 1}の文字列`}
                    value={condition.text}
                    placeholder="例: Discord"
                    onChange={(event) =>
                      setDraftConditions((prev) =>
                        prev.map((c, j) => (j === i ? { ...c, text: event.target.value } : c)),
                      )
                    }
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
                  />
                  <select
                    aria-label={`自動割り当て条件${i + 1}の判定`}
                    value={condition.mode}
                    onChange={(event) =>
                      setDraftConditions((prev) =>
                        prev.map((c, j) =>
                          j === i
                            ? {
                                ...c,
                                mode: event.target.value === "exclude" ? "exclude" : "include",
                              }
                            : c,
                        ),
                      )
                    }
                    className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm text-[var(--text)]"
                  >
                    <option value="include">を含む</option>
                    <option value="exclude">を含まない</option>
                  </select>
                  <button
                    type="button"
                    aria-label={`自動割り当て条件${i + 1}を削除`}
                    onClick={() =>
                      setDraftConditions((prev) => prev.filter((_, j) => j !== i))
                    }
                    className="rounded-full px-2 py-1 text-[var(--dim)] hover:text-[var(--text)]"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            {draftConditions.length < 8 && (
              <button
                type="button"
                onClick={() =>
                  setDraftConditions((prev) => [...prev, { text: "", mode: "include" }])
                }
                className="mt-2 rounded-full bg-[var(--track)] px-3 py-1.5 text-xs font-medium"
              >
                ＋ 条件を追加
              </button>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveAndClose()}
                className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50"
              >
                保存
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveAndApply()}
                className="rounded-full bg-[var(--track)] px-4 py-1.5 text-sm font-medium disabled:opacity-50"
              >
                この条件で割り当て
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setEditingId(null)}
                className="rounded-full px-3 py-1.5 text-sm text-[var(--dim)]"
              >
                キャンセル
              </button>
            </div>
          </div>
        )}
        {result && (
          <p role="status" className="mt-3 text-sm text-[var(--accent)]">
            {result}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-[var(--warn)]">
            {error}
          </p>
        )}
        <div className="pb-safe" />
      </div>
    </div>
  );
}

function Gauge({
  snapshot,
  totalPercent,
  hasFrame,
  nowMs,
}: {
  snapshot: Snapshot;
  totalPercent: number;
  hasFrame: boolean;
  nowMs: number;
}) {
  const weekly = snapshot.weeklyUsedPercent;
  const warn = weekly !== null && weekly >= 80;

  const periodStartMs = snapshot.periodStart ? new Date(snapshot.periodStart).getTime() : Number.NaN;
  const periodEndMs = snapshot.periodEnd ? new Date(snapshot.periodEnd).getTime() : Number.NaN;
  const hasPeriod = !Number.isNaN(periodStartMs) && !Number.isNaN(periodEndMs) && periodEndMs > periodStartMs;
  const elapsedRate = hasPeriod
    ? Math.min(100, Math.max(0, ((nowMs - periodStartMs) / (periodEndMs - periodStartMs)) * 100))
    : null;
  const remainingSeconds = hasPeriod ? Math.max(0, (periodEndMs - nowMs) / 1000) : null;

  return (
    <div className="border-t border-[var(--border)] px-4 pt-4 pb-5 sm:px-5">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
        <div>
          <p className="text-xs text-[var(--dim)]">週間上限の使用率（実測）</p>
          <p className={`font-mono text-4xl font-semibold tabular-nums ${warn ? "text-[var(--warn)]" : ""}`}>
            {formatPercent(weekly)}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-xs text-[var(--dim)]">リセット</dt>
            <dd className="font-medium">{snapshot.weeklyResetLabel ?? "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--dim)]">期間の経過率</dt>
            <dd className="font-mono font-medium tabular-nums">
              {elapsedRate === null ? "—" : formatPercent(elapsedRate)}
              {remainingSeconds !== null && (
                <span className="ml-1 text-xs font-normal text-[var(--dim)]">
                  残り{formatElapsed(remainingSeconds)}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--dim)]">追加トークン残量</dt>
            <dd className="font-medium">
              {snapshot.extraRemainingLabel ?? "—"}
              {snapshot.extraUsedPercent !== null && (
                <span className="ml-1 font-mono text-xs text-[var(--dim)] tabular-nums">
                  使用{formatPercent(snapshot.extraUsedPercent)}
                </span>
              )}
            </dd>
          </div>
        </dl>
      </div>
      {weekly !== null && (
        <div
          className="mt-4 h-2 overflow-hidden rounded-full bg-[var(--track)]"
          role="img"
          aria-label={`週間上限の使用率 ${formatPercent(weekly)}`}
        >
          <div
            className={`h-full rounded-full ${warn ? "bg-[var(--warn)]" : "bg-[var(--accent)]"}`}
            style={{ width: `${Math.min(100, Math.max(0, weekly))}%` }}
          />
        </div>
      )}
      <p className="mt-3 text-sm text-[var(--dim)]">
        週間累計 合計{" "}
        <span className="font-mono font-semibold text-[var(--text)] tabular-nums">
          {formatMainPercent(totalPercent)}
        </span>
        <span className="text-xs">{hasFrame ? "（週間枠比）" : "（構成比）"}</span>
        {" ・ 入力 "}
        <span className="font-mono tabular-nums" title={exact(snapshot.totalInputTokens)}>
          {formatTokens(snapshot.totalInputTokens)}
        </span>
        {" ・ 出力 "}
        <span className="font-mono tabular-nums" title={exact(snapshot.totalOutputTokens)}>
          {formatTokens(snapshot.totalOutputTokens)}
        </span>
        {" ・ 起床 "}
        <span className="font-mono tabular-nums">
          {snapshot.totalCalls.toLocaleString("ja-JP")}回
        </span>
        {hasFrame && snapshot.weeklyFrameEstimate !== null && (
          <>
            {" ・ 週間枠推定 "}
            <span className="font-mono tabular-nums" title={exact(Math.round(snapshot.weeklyFrameEstimate))}>
              {formatTokens(Math.round(snapshot.weeklyFrameEstimate))}
            </span>
          </>
        )}
      </p>
    </div>
  );
}

function EstimatePanel({
  snapshot,
  estimate,
  percentOf,
  hasFrame,
}: {
  snapshot: Snapshot;
  estimate: Estimate;
  percentOf: (tokens: number) => number;
  hasFrame: boolean;
}) {
  const stale = estimate.elapsedSeconds > DAY_SECONDS;
  const estimatedTotalPercent = percentOf(estimate.totalInputTokens);
  const addedPercent = percentOf(estimate.addedAutoInputTokens);
  return (
    <div className="border-t border-dashed border-[var(--accent)] px-4 pt-4 pb-5 sm:px-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-[var(--track)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
          推測（自動タスクのみ線形外挿）
        </span>
        <span className="text-xs text-[var(--dim)]">
          実測から{" "}
          <span className="font-mono tabular-nums">{formatElapsed(estimate.elapsedSeconds)}</span>{" "}
          経過
        </span>
      </div>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-8 gap-y-3">
        <div>
          <p className="text-xs text-[var(--dim)]">
            {hasFrame ? "推測 週間累計合計（週間枠比）" : "推測 合計入力トークン"}
          </p>
          <p className="font-mono text-3xl font-semibold text-[var(--accent)] tabular-nums">
            {hasFrame
              ? formatMainPercent(estimatedTotalPercent)
              : formatExactEstimate(estimate.totalInputTokens)}
          </p>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            実測{" "}
            <span className="font-mono tabular-nums" title={exact(snapshot.totalInputTokens)}>
              {hasFrame
                ? formatMainPercent(percentOf(snapshot.totalInputTokens))
                : formatTokens(snapshot.totalInputTokens)}
            </span>
            {" ＋ 推測増加分 "}
            <span className="font-mono text-[var(--accent)] tabular-nums">
              {hasFrame
                ? `${formatMainPercent(addedPercent)}pt`
                : formatExactEstimate(estimate.addedAutoInputTokens)}
            </span>
            {hasFrame && (
              <span className="font-mono tabular-nums">
                {" "}（入力 {formatTokens(Math.round(estimate.totalInputTokens))}）
              </span>
            )}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
          <div>
            <dt className="text-xs text-[var(--dim)]">推測 週間上限の使用率</dt>
            <dd className="font-mono font-medium text-[var(--accent)] tabular-nums">
              {estimate.weeklyUsedPercent === null
                ? "—"
                : formatMainPercent(estimate.weeklyUsedPercent)}
              {estimate.weeklyCapped && <span className="text-xs">（100%で頭打ち）</span>}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--dim)]">推測 出力 / 起床</dt>
            <dd className="font-mono font-medium text-[var(--accent)] tabular-nums">
              <span title={`推測 ${formatExactEstimate(estimate.totalOutputTokens)} トークン`}>
                {formatTokens(Math.round(estimate.totalOutputTokens))}
              </span>
              {" / "}
              {formatExactEstimate(estimate.totalCalls)}回
            </dd>
          </div>
        </dl>
      </div>
      {estimate.weeklyUsedPercent !== null && (
        <div
          className="mt-4 h-2 overflow-hidden rounded-full bg-[var(--track)]"
          role="img"
          aria-label={`推測 週間上限の使用率 ${formatMainPercent(estimate.weeklyUsedPercent)}`}
        >
          <div
            className="h-full rounded-full bg-[var(--accent)] opacity-50"
            style={{ width: `${Math.min(100, Math.max(0, estimate.weeklyUsedPercent))}%` }}
          />
        </div>
      )}
      <p className="mt-3 text-xs leading-5 text-[var(--dim)]">
        自動タスクの週間累計を期間経過分の平均レートとして、実測からの経過時間分を積み増した推測で、1秒ごとに再計算しています。ワンショットは人が叩かないと消費しないため積み増していません。週間使用率の推測も自動タスク分のみで外挿し、100%で頭打ちにしています。
        {stale && " 実測から24時間以上経っているため、推測の誤差は大きくなっています。"}
      </p>
    </div>
  );
}

function CategorySection({
  rows,
  percentOf,
  hasFrame,
  estimate,
  showPace,
  labels,
  editMode,
  onToggleLabel,
  onSetDisplayName,
  onOpenLabels,
  emptyMessage,
}: {
  rows: Row[];
  percentOf: (tokens: number) => number;
  hasFrame: boolean;
  estimate: Estimate;
  showPace: boolean;
  labels: LabelInfo[];
  editMode: boolean;
  onToggleLabel: (bucket: string, labelId: number, assigned: boolean) => void;
  onSetDisplayName: (bucket: string, displayName: string | null) => void;
  onOpenLabels: () => void;
  emptyMessage: string;
}) {
  const sectionTokens = rows.reduce((sum, r) => sum + r.inputTokens, 0);
  const [openBucket, setOpenBucket] = useState<string | null>(null);
  return (
    <div className="border-t border-[var(--border)]">
      {rows.length === 0 ? (
        <p className="px-4 py-4 text-sm text-[var(--dim)] sm:px-5">{emptyMessage}</p>
      ) : (
        <ol className="divide-y divide-[var(--border)] px-4 sm:px-5">
          {rows.map((row, index) => (
            <TaskRow
              key={`${row.bucket}-${row.label}`}
              row={row}
              index={index}
              percentOf={percentOf}
              hasFrame={hasFrame}
              sectionTokens={sectionTokens}
              estimate={estimate}
              showPace={showPace}
              labels={labels}
              editMode={editMode}
              editorOpen={openBucket === row.bucket}
              onToggleEditor={() =>
                setOpenBucket((prev) => (prev === row.bucket ? null : row.bucket))
              }
              onToggleLabel={onToggleLabel}
              onSetDisplayName={onSetDisplayName}
              onOpenLabels={onOpenLabels}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

function TaskRow({
  row,
  index,
  percentOf,
  hasFrame,
  sectionTokens,
  estimate,
  showPace,
  labels,
  editMode,
  editorOpen,
  onToggleEditor,
  onToggleLabel,
  onSetDisplayName,
  onOpenLabels,
}: {
  row: Row;
  index: number;
  percentOf: (tokens: number) => number;
  hasFrame: boolean;
  sectionTokens: number;
  estimate: Estimate;
  showPace: boolean;
  labels: LabelInfo[];
  editMode: boolean;
  editorOpen: boolean;
  onToggleEditor: () => void;
  onToggleLabel: (bucket: string, labelId: number, assigned: boolean) => void;
  onSetDisplayName: (bucket: string, displayName: string | null) => void;
  onOpenLabels: () => void;
}) {
  const percent = percentOf(row.inputTokens);
  const estimatedPercent =
    row.category === "auto" ? percentOf(row.inputTokens * estimate.autoRowFactor) : null;
  const periodElapsedDays =
    estimate.periodElapsedSeconds !== null && estimate.periodElapsedSeconds > 0
      ? estimate.periodElapsedSeconds / DAY_SECONDS
      : null;
  const periodElapsedRate =
    estimate.periodElapsedSeconds !== null && estimate.periodElapsedSeconds > 0
      ? estimate.periodElapsedSeconds / (7 * DAY_SECONDS)
      : null;
  const pacePerDay =
    showPace && periodElapsedDays !== null ? percent / periodElapsedDays : null;
  const projectedEndPercent =
    showPace && periodElapsedRate !== null && periodElapsedRate > 0
      ? percent / periodElapsedRate
      : null;
  const barWidth = hasFrame
    ? Math.min(100, percent)
    : sectionTokens > 0
      ? Math.min(100, (row.inputTokens / sectionTokens) * 100)
      : 0;
  const assignedLabels = labels.filter((label) => row.labelIds.includes(label.id));

  const [draftName, setDraftName] = useState(row.label);
  const [nameError, setNameError] = useState("");
  const saveDisplayName = () => {
    const name = draftName.trim();
    if (!name) {
      setNameError("表示名を入力してください。");
      return;
    }
    setNameError("");
    // Typing the original name back clears the override.
    onSetDisplayName(row.bucket, name === row.originalLabel ? null : name);
  };

  return (
    <li className="py-3">
      <div className="grid gap-x-3 gap-y-0.5 min-[560px]:grid-cols-[minmax(0,1fr)_auto] min-[560px]:items-baseline">
        <span className="min-w-0 text-sm font-medium break-words">
          <span className="mr-2 font-mono text-xs text-[var(--dim)] tabular-nums">{index + 1}</span>
          <span
            title={
              row.hasDisplayNameOverride
                ? `元の名前: ${row.originalLabel}（bucket: ${row.bucket}）`
                : `bucket: ${row.bucket}`
            }
          >
            {row.label}
          </span>
          {/* Normal display: assigned labels only, as small inline chips
              beside the name. Capped at two plus an overflow count so a
              heavily labelled task never wraps the row or squeezes the
              name; assignment controls live in edit mode below. */}
          {!editMode &&
            assignedLabels.slice(0, 2).map((label) => (
              <span key={label.id} className="ml-1.5">
                <LabelChip label={label} compact />
              </span>
            ))}
          {!editMode && assignedLabels.length > 2 && (
            <span
              className="ml-1.5 inline-flex items-center rounded-full bg-[var(--track)] px-1.5 py-px align-middle text-[11px] leading-4 font-medium whitespace-nowrap text-[var(--dim)]"
              title={assignedLabels
                .slice(2)
                .map((label) => label.name)
                .join("、")}
            >
              +{assignedLabels.length - 2}
            </span>
          )}
        </span>
        <span className="shrink-0 min-[560px]:text-right">
          <span className="font-mono text-xl font-semibold tabular-nums">
            {formatMainPercent(percent)}
          </span>
          <span
            className="ml-2 font-mono text-xs text-[var(--dim)] tabular-nums"
            title={exact(row.inputTokens)}
          >
            入力 {formatTokens(row.inputTokens)}
          </span>
        </span>
      </div>
      {editMode && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {assignedLabels.map((label) => (
            <LabelChip
              key={label.id}
              label={label}
              onRemove={() => onToggleLabel(row.bucket, label.id, false)}
            />
          ))}
          <button
            type="button"
            aria-expanded={editorOpen}
            aria-label={`${row.label}のラベルと表示名を編集`}
            onClick={onToggleEditor}
            className="rounded-full bg-[var(--track)] px-2 py-0.5 text-xs font-medium text-[var(--dim)] hover:text-[var(--text)]"
          >
            ラベル・表示名
          </button>
        </div>
      )}
      {editMode && editorOpen && (
        <div className="mt-2.5 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-3.5 py-3">
          <label className="flex min-w-0 items-center gap-2 text-xs text-[var(--dim)]">
            表示名
            <input
              aria-label={`${row.originalLabel}の表示名`}
              value={draftName}
              maxLength={120}
              onChange={(event) => {
                setDraftName(event.target.value);
                if (nameError) setNameError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  saveDisplayName();
                }
              }}
              className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)]"
            />
            <button
              type="button"
              onClick={saveDisplayName}
              aria-label={`${row.label}の表示名を保存`}
              className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--on-accent)]"
            >
              保存
            </button>
            {row.hasDisplayNameOverride && (
              <button
                type="button"
                onClick={() => onSetDisplayName(row.bucket, null)}
                aria-label={`${row.label}の表示名を元の名前に戻す`}
                className="shrink-0 rounded-full bg-[var(--track)] px-3 py-1.5 text-xs font-medium"
              >
                元に戻す
              </button>
            )}
          </label>
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            {row.hasDisplayNameOverride
              ? `元の名前「${row.originalLabel}」。同期で元の名前が変わっても上書きが優先されます。`
              : "上書きすると、同期で元の名前が変わってもこの表示名が優先されます。"}
            ラベルの自動割り当て条件とフィルターの文字列は表示名に対して判定します。
          </p>
          {nameError && (
            <p role="alert" className="mt-1.5 text-xs text-[var(--warn)]">
              {nameError}
            </p>
          )}
          <p className="mt-3 text-xs font-semibold text-[var(--dim)]">ラベル</p>
          {labels.length === 0 ? (
            <p className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-[var(--dim)]">
              ラベルはまだありません。
              <button
                type="button"
                onClick={onOpenLabels}
                className="rounded-full bg-[var(--track)] px-2.5 py-1 text-xs font-medium text-[var(--text)]"
              >
                ラベルを作成
              </button>
            </p>
          ) : (
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
              {labels.map((label) => (
                <label key={label.id} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    aria-label={`${row.label}にラベル「${label.name}」を付ける`}
                    checked={row.labelIds.includes(label.id)}
                    onChange={(event) =>
                      onToggleLabel(row.bucket, label.id, event.target.checked)
                    }
                    className="h-4 w-4"
                  />
                  <LabelChip label={label} />
                </label>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--track)]">
        <div
          className="h-full rounded-full bg-[var(--accent)]"
          style={{ width: `${barWidth}%` }}
        />
      </div>
      <dl className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2.5">
        <div className="min-w-0">
          <dt className="text-xs text-[var(--dim)]">出力 / 起床</dt>
          <dd className="mt-0.5 font-mono text-sm tabular-nums">
            <span title={exact(row.outputTokens)}>{formatTokens(row.outputTokens)}</span>
            {" / "}
            {row.calls.toLocaleString("ja-JP")}回
            {row.agents > 0 && (
              <span className="block text-xs text-[var(--dim)]">
                エージェント {row.agents.toLocaleString("ja-JP")}
              </span>
            )}
          </dd>
        </div>
        {(row.medianCallTokens !== null || row.maxCallTokens !== null) && (
          <div className="min-w-0">
            <dt className="text-xs text-[var(--dim)]">1回あたり 中央 / 最大</dt>
            <dd
              className="mt-0.5 font-mono text-sm tabular-nums"
              title={
                row.avgCallTokens !== null
                  ? `1回あたり 平均 ${exact(Math.round(row.avgCallTokens))}`
                  : undefined
              }
            >
              {row.medianCallTokens !== null ? formatTokens(row.medianCallTokens) : "—"}
              {" / "}
              {row.maxCallTokens !== null ? formatTokens(row.maxCallTokens) : "—"}
            </dd>
          </div>
        )}
        {pacePerDay !== null && projectedEndPercent !== null && (
          <div className="min-w-0">
            <dt className="text-xs text-[var(--dim)]">ペース / 期間終了時</dt>
            <dd className="mt-0.5 font-mono text-sm tabular-nums">
              {formatMainPercent(pacePerDay)}/日
              <span className="block text-xs text-[var(--dim)]">
                終了時 {formatMainPercent(projectedEndPercent)}
              </span>
            </dd>
          </div>
        )}
        {estimatedPercent !== null && (
          <div className="min-w-0">
            <dt className="text-xs text-[var(--dim)]">現在地の推測</dt>
            <dd className="mt-0.5 font-mono text-sm font-medium text-[var(--accent)] tabular-nums">
              {formatMainPercent(estimatedPercent)}
            </dd>
          </div>
        )}
      </dl>
    </li>
  );
}

function History({ history }: { history: Snapshot[] }) {
  return (
    <div className="border-t border-[var(--border)]">
      <ol className="divide-y divide-[var(--border)] px-4 sm:px-5">
        {history.map((snap) => (
          <li key={snap.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5 text-sm">
            <span className="text-[var(--dim)]">
              {formatDateTime(snap.capturedAt)} ・ {snap.periodLabel}
            </span>
            <span className="font-mono tabular-nums">
              入力{" "}
              <span title={exact(snap.totalInputTokens)}>{formatTokens(snap.totalInputTokens)}</span>
              {snap.weeklyUsedPercent !== null && (
                <span className="text-[var(--dim)]"> ・ 週間 {formatPercent(snap.weeklyUsedPercent)}</span>
              )}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
