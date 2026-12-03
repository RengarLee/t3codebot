import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { BotActivityDayRun } from "../contracts.ts";

export const MINUTE = 60_000;
export type DayRange = { start: number; end: number };

export function localDayKey(now: number) {
  return DateTime.formatIsoDate(
    DateTime.makeZonedUnsafe(now, { timeZone: DateTime.zoneMakeLocal() }),
  );
}

export function localDayRange(
  date: string,
  zone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): DayRange {
  const civil = DateTime.makeUnsafe(date);
  const midnight = (day: DateTime.Utc) =>
    DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(day, {
        timeZone: zone,
        adjustForTimeZone: true,
      }),
    );
  return { start: midnight(civil), end: midnight(DateTime.add(civil, { days: 1 })) };
}

export function zoomRange(day: DayRange, hours: number, anchor: number): DayRange {
  if (hours === 0) return day;
  const width = Math.min(day.end - day.start, hours * 60 * MINUTE);
  const start = Math.min(day.end - width, Math.max(day.start, anchor - width / 2));
  return { start, end: start + width };
}

export function isOpenRun(run: BotActivityDayRun) {
  return (
    run.completedAt === null &&
    (run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting")
  );
}

export function projectDayRun(source: BotActivityDayRun, now: number) {
  const start = Date.parse(source.requestedAt);
  const completed = source.completedAt === null ? null : Date.parse(source.completedAt);
  const upper = Math.min(now, completed ?? now);
  const withinRun = (value: string | null) => {
    const at = value === null ? NaN : Date.parse(value);
    return at >= start && at <= upper ? at : null;
  };
  const started = withinRun(source.startedAt);
  const firstStart = started ?? withinRun(source.workStartedAt);
  const open = isOpenRun(source);
  const waits = source.waits.map((wait) => ({
    kind: wait.kind,
    start: Date.parse(wait.startAt),
    end: wait.endAt === null ? null : Date.parse(wait.endAt),
  }));
  const lastRecord = waits.reduce(
    (last, wait) => Math.max(last, wait.start, wait.end ?? 0),
    Math.max(start, firstStart ?? start),
  );
  const end = Math.min(now, completed ?? (open ? now : lastRecord));
  return {
    source,
    start,
    end,
    started,
    firstStart,
    completed,
    open,
    incomplete: !!source.waitsTruncated || started === null || (completed === null && !open),
    waits: waits
      .map((wait) => ({
        ...wait,
        start: Math.max(start, wait.start),
        end: Math.min(end, wait.end ?? end),
      }))
      .filter((wait) => wait.start < wait.end),
  };
}
export type DayRun = ReturnType<typeof projectDayRun>;
export type DayPhase = "beforeStart" | "interval" | "unknown" | "approval" | "input";

export function dayPhaseAt(run: DayRun, instant: number): DayPhase {
  const wait = run.waits.findLast((wait) => wait.start <= instant && instant < wait.end);
  if (wait) return wait.kind;
  if (run.started !== null && instant < run.started) return "beforeStart";
  return run.firstStart !== null && instant >= run.firstStart ? "interval" : "unknown";
}

export function clipDayRun(run: DayRange, window: DayRange): DayRange | null {
  if (run.start === run.end)
    return run.start >= window.start && run.start < window.end ? run : null;
  const start = Math.max(window.start, run.start);
  const end = Math.min(window.end, run.end);
  return start < end ? { start, end } : null;
}

export function daySnapshot(runs: readonly DayRun[], instant: number) {
  return runs.filter((run) => run.start <= instant && instant < run.end);
}

interface DayLane {
  id: ThreadId;
  parentId: ThreadId | null;
  title: string;
  runs: DayRun[];
  children: DayLane[];
}

export function dayLanes(runs: readonly DayRun[], collapsed: ReadonlySet<ThreadId>) {
  const byId = new Map<ThreadId, DayLane>();
  for (const run of runs) {
    const { threadId, parentThreadId, title } = run.source;
    const lane = byId.get(threadId);
    if (lane) lane.runs.push(run);
    else
      byId.set(threadId, {
        id: threadId,
        parentId: parentThreadId,
        title,
        runs: [run],
        children: [],
      });
  }
  const roots: DayLane[] = [];
  for (const lane of byId.values()) {
    const parent = lane.parentId && byId.get(lane.parentId);
    if (parent && parent !== lane) parent.children.push(lane);
    else roots.push(lane);
    lane.runs.sort((a, b) => a.start - b.start || a.source.ordinal - b.source.ordinal);
  }
  const visible: { lane: DayLane; depth: number }[] = [];
  const seen = new Set<ThreadId>();
  const visit = (root: DayLane) => {
    const stack = [{ lane: root, depth: 0, hidden: false }];
    while (stack.length) {
      const { lane, depth, hidden } = stack.pop()!;
      if (seen.has(lane.id)) continue;
      seen.add(lane.id);
      if (!hidden) visible.push({ lane, depth });
      for (let i = lane.children.length - 1; i >= 0; i--) {
        stack.push({
          lane: lane.children[i]!,
          depth: depth + 1,
          hidden: hidden || collapsed.has(lane.id),
        });
      }
    }
  };
  for (const root of roots) visit(root);
  for (const lane of byId.values()) if (!seen.has(lane.id)) visit(lane);
  return visible;
}
