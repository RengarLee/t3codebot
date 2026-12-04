// @effect-diagnostics globalTimers:off - The visible day's clock is disposed on unmount.
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { BotActivityDayRun } from "../contracts.ts";
import {
  clipDayRun,
  dayLanes,
  dayPhaseAt,
  daySnapshot,
  isOpenRun,
  localDayKey,
  localDayRange,
  MINUTE,
  projectDayRun,
  zoomRange,
  type DayPhase,
  type DayRange,
  type DayRun,
} from "./activityDay.ts";
import { createBotTranslator, type BotTranslator } from "./i18n.ts";
import type { BotSessionsPanelProps } from "./BotSessionsPanel.tsx";
import { useBotActivityDay } from "./useBotActivityDay.ts";

type DayProps = Pick<BotSessionsPanelProps, "httpBaseUrl" | "locale" | "revision" | "Control"> & {
  picker: ReactNode;
  renderConversation: (thread: { id: ThreadId; title: string }, close: () => void) => ReactNode;
};
const phaseColor = {
  beforeStart: "bg-muted-foreground/55",
  interval: "bg-info-foreground",
  unknown: "bg-muted-foreground/30",
  approval: "bg-warning-foreground",
  input: "bg-primary",
} satisfies Record<DayPhase, string>;

function endLabel(t: BotTranslator, run: BotActivityDayRun) {
  if (run.completedAt === null) return t(isOpenRun(run) ? "bots.day.ongoing" : "bots.day.unknown");
  switch (run.status) {
    case "failed":
      return t("bots.sessions.status.failed");
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return t(`bots.day.${run.status}`);
    default:
      return t("bots.day.ended");
  }
}

function runLabel(t: BotTranslator, run: BotActivityDayRun) {
  return t("bots.day.run", { title: run.title || run.threadId, number: run.ordinal });
}

const dateControl =
  "min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";
const rowGrid = "grid grid-cols-[minmax(4rem,30%)_minmax(0,1fr)] items-center gap-x-2";
const emptyRuns: readonly BotActivityDayRun[] = [];
const clockMillis = () => DateTime.toEpochMillis(DateTime.nowUnsafe());

function initialSelection(day: DayRange, now: number) {
  return now >= day.start && now < day.end
    ? Math.floor(now / MINUTE) * MINUTE
    : day.start + Math.floor((day.end - day.start) / (2 * MINUTE)) * MINUTE;
}

export function BotActivityDay({
  picker,
  locale,
  Control,
  renderConversation,
  ...query
}: DayProps) {
  const t = createBotTranslator(locale);
  const [date, setDate] = useState(() => localDayKey(clockMillis()));
  const day = useMemo(() => localDayRange(date), [date]);
  const [instant, setInstant] = useState(() => initialSelection(day, clockMillis()));
  const [zoom, setZoom] = useState({ hours: 0, anchor: instant });
  const [detail, setDetail] = useState<BotActivityDayRun | null>(null);
  const hours = useMemo(
    () =>
      new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "hour",
        unitDisplay: "short",
      }),
    [locale],
  );
  const changeDate = (next: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(next) || date === next) return;
    const selected = initialSelection(localDayRange(next), clockMillis());
    setDate(next);
    setInstant(selected);
    setZoom({ hours: zoom.hours, anchor: selected });
  };
  if (detail) {
    const back = () => setDetail(null);
    const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="bot-day-detail">
        <header className="shrink-0 border-b border-border p-2">
          <Control kind="back" label={t("bots.sessions.back")} onClick={back} />
          <h3 className="mt-1 break-words text-sm font-medium">{runLabel(t, detail)}</h3>
          <p className="mt-1 text-xs tabular-nums text-muted-foreground">
            <time dateTime={detail.requestedAt}>
              {format.format(Date.parse(detail.requestedAt))}
            </time>
            {" → "}
            {detail.completedAt ? (
              <time dateTime={detail.completedAt}>
                {format.format(Date.parse(detail.completedAt))}
              </time>
            ) : null}{" "}
            {endLabel(t, detail)}
          </p>
          {detail.waitsTruncated ? (
            <p className="text-xs text-muted-foreground">{t("bots.day.incomplete")}</p>
          ) : null}
        </header>
        {detail.threadDeleted ? (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            {t("bots.day.deleted")}
          </p>
        ) : (
          renderConversation({ id: detail.threadId, title: detail.title }, back)
        )}
      </div>
    );
  }
  return (
    <section className="flex min-h-0 min-w-0 flex-col" data-testid="bot-activity-day">
      <header className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
        <h2 className="text-sm font-medium">{t("bots.sessions.title")}</h2>
        {picker}
      </header>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 pb-2">
        <input
          aria-label={t("bots.day.date")}
          className={dateControl}
          type="date"
          value={date}
          onChange={(e) => changeDate(e.currentTarget.value)}
        />
        <button
          type="button"
          className={dateControl}
          onClick={() => changeDate(localDayKey(clockMillis()))}
        >
          {t("bots.day.today")}
        </button>
        <select
          aria-label={t("bots.day.zoom")}
          className={dateControl}
          value={zoom.hours}
          onChange={(e) => setZoom({ hours: Number(e.currentTarget.value), anchor: instant })}
        >
          <option value="0">{t("bots.day.full")}</option>
          <option value="6">{hours.format(6)}</option>
          <option value="1">{hours.format(1)}</option>
        </select>
      </div>
      <DayResults
        key={JSON.stringify([date, query.httpBaseUrl])}
        {...query}
        locale={locale}
        day={day}
        zoom={zoom}
        instant={instant}
        select={setInstant}
        open={setDetail}
        Control={Control}
      />
    </section>
  );
}

function DayResults({
  httpBaseUrl,
  revision,
  locale,
  Control,
  day,
  zoom,
  instant,
  select,
  open,
}: Pick<DayProps, "httpBaseUrl" | "revision" | "locale" | "Control"> & {
  day: DayRange;
  zoom: { hours: number; anchor: number };
  instant: number;
  select: (instant: number) => void;
  open: (run: BotActivityDayRun) => void;
}) {
  const t = useMemo(() => createBotTranslator(locale), [locale]);
  const time = useMemo(
    () => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    [locale],
  );
  const exactTime = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
        hourCycle: "h23",
      }),
    [locale],
  );
  const query = useBotActivityDay(
    DateTime.formatIso(DateTime.makeUnsafe(day.start)),
    DateTime.formatIso(DateTime.makeUnsafe(day.end)),
    httpBaseUrl,
    revision,
  );
  const sources = query.page?.runs ?? emptyRuns;
  const [tick, setTick] = useState(clockMillis);
  const runs = useMemo(() => {
    const clock = Math.max(tick, clockMillis());
    return sources.map((source) => projectDayRun(source, clock));
  }, [sources, tick]);
  const ticking = tick < day.end && sources.some(isOpenRun);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- extend open intervals against the local clock without querying the server
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setTick(clockMillis()), MINUTE);
    return () => clearInterval(timer);
  }, [ticking]);
  const range = useMemo(() => zoomRange(day, zoom.hours, zoom.anchor), [day, zoom]);
  const tickFormat = zoom.hours > 0 && day.end - day.start !== 24 * 60 * MINUTE ? exactTime : time;
  const snapshot = daySnapshot(runs, instant);
  const percent = ((instant - range.start) / (range.end - range.start)) * 100;
  const drag = useRef<{ id: number; x: number; left: number; width: number } | null>(null);
  const dragged = useRef(false);
  const scrubAt = (x: number, left: number, width: number) => {
    if (width <= 0) return;
    const minute = Math.round((((x - left) / width) * (range.end - range.start)) / MINUTE);
    select(Math.max(range.start, Math.min(range.end - MINUTE, range.start + minute * MINUTE)));
  };
  const partial = query.page?.nextCursor != null;
  return (
    <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-4">
      {query.status === "error" ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 py-2 text-xs text-destructive"
        >
          {t("bots.day.error")}
          <Control kind="more" label={t("bots.sessions.retry")} onClick={query.retry} />
        </div>
      ) : null}
      {query.status === "loading" ? (
        <p role="status" className="py-2 text-xs text-muted-foreground">
          {t("bots.sessions.loading")}
        </p>
      ) : null}
      {partial ? (
        <div className="flex items-center justify-between gap-2 py-2 text-xs text-muted-foreground">
          <span>{t("bots.day.partial")}</span>
          <Control
            kind="more"
            label={t("bots.day.loadMore")}
            disabled={query.status !== "ready"}
            onClick={query.loadMore}
          />
        </div>
      ) : null}
      {query.page && !runs.length && !partial ? (
        <p className="py-4 text-sm text-muted-foreground">{t("bots.day.empty")}</p>
      ) : null}
      {runs.length > 0 ? (
        <>
          <div className="mt-3 max-h-[min(22rem,45dvh)] overflow-y-auto overscroll-contain border-b border-border">
            <div
              className={rowGrid + " sticky top-0 z-20 border-b border-border bg-background pb-1"}
            >
              <output className="text-sm font-semibold tabular-nums">{time.format(instant)}</output>
              <div>
                <input
                  type="range"
                  aria-label={t("bots.day.scrub")}
                  aria-valuetext={exactTime.format(instant)}
                  className="block h-6 w-full cursor-ew-resize accent-primary"
                  min={range.start}
                  max={range.end - MINUTE}
                  step={MINUTE}
                  value={instant}
                  onChange={(e) => select(e.currentTarget.valueAsNumber)}
                />
                <div
                  aria-hidden
                  className="flex justify-between text-[10px] tabular-nums text-muted-foreground"
                >
                  {[range.start, (range.start + range.end) / 2, range.end].map((tick) => (
                    <span key={tick}>{tick === day.end ? "24:00" : tickFormat.format(tick)}</span>
                  ))}
                </div>
              </div>
            </div>
            <div
              className="relative"
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element))
                  return;
                const lane = event.target.closest("[data-day-lane]");
                if (!lane) return;
                const { left, width } = lane.getBoundingClientRect();
                const button = event.target.closest("button");
                (button ?? lane).setPointerCapture(event.pointerId);
                dragged.current = false;
                drag.current = { id: event.pointerId, x: event.clientX, left, width };
                if (!button) scrubAt(event.clientX, left, width);
              }}
              onPointerMove={(event) => {
                const active = drag.current;
                if (!active || active.id !== event.pointerId) return;
                if (!dragged.current && Math.abs(event.clientX - active.x) < 4) return;
                dragged.current = true;
                scrubAt(event.clientX, active.left, active.width);
              }}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
              onClickCapture={(event) => {
                if (dragged.current && event.detail > 0) event.stopPropagation();
                dragged.current = false;
              }}
            >
              <DayLanes runs={runs} range={range} open={open} t={t} locale={locale} />
              <div aria-hidden className={rowGrid + " pointer-events-none absolute inset-0"}>
                <div />
                <div className="relative h-full">
                  <i
                    className="absolute inset-y-0 border-l border-foreground/60"
                    style={{ left: `${percent}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
            {(["beforeStart", "interval", "approval", "input", "unknown"] as const).map((phase) => (
              <span key={phase} className="inline-flex items-center gap-1">
                <i aria-hidden className={`h-1.5 w-3 rounded-sm ${phaseColor[phase]}`} />
                {t(`bots.day.${phase}`)}
              </span>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t("bots.day.waitNote")}</p>
          {runs.some((run) => run.incomplete) ? (
            <p className="mt-1 text-xs text-muted-foreground">{t("bots.day.incomplete")}</p>
          ) : null}
          <section
            className="mt-4"
            aria-label={t("bots.day.at", { time: exactTime.format(instant) })}
          >
            <h3 className="text-sm font-medium">
              {t("bots.day.at", { time: exactTime.format(instant) })}
            </h3>
            {snapshot.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">{t("bots.day.noMatch")}</p>
            ) : (
              snapshot.map((run) => (
                <button
                  key={run.source.runId}
                  type="button"
                  onClick={() => open(run.source)}
                  className="flex w-full items-baseline justify-between gap-2 border-b border-border/50 py-2 text-left text-xs hover:bg-muted/50"
                >
                  <span className="min-w-0 break-words">
                    {runLabel(t, run.source)}
                    {run.source.threadDeleted && (
                      <span className="block text-muted-foreground">{t("bots.day.deleted")}</span>
                    )}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    {t(`bots.day.${dayPhaseAt(run, instant)}`)}
                  </span>
                </button>
              ))
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

const DayLanes = memo(function DayLanes({
  runs,
  range,
  open,
  t,
  locale,
}: {
  runs: readonly DayRun[];
  range: DayRange;
  open: (run: BotActivityDayRun) => void;
  t: BotTranslator;
  locale: string | undefined;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<ThreadId>>(() => new Set());
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const duration = range.end - range.start;
  return dayLanes(runs, collapsed).map(({ lane, depth }) => {
    const ends: number[] = [];
    const bars = lane.runs.flatMap((run) => {
      const clipped = clipDayRun(run, range);
      if (!clipped) return [];
      const { start, end } = clipped;
      let track = ends.findIndex((previous) => previous <= start);
      if (track < 0) track = ends.length;
      ends[track] = end;
      const description = [
        runLabel(t, run.source),
        format.format(run.start),
        run.completed === null
          ? endLabel(t, run.source)
          : format.format(run.completed) + " · " + endLabel(t, run.source),
        ...(run.source.threadDeleted ? [t("bots.day.deleted")] : []),
      ].join(" · ");
      const left = (time: number) =>
        (100 * (Math.min(end, Math.max(start, time)) - start)) / (end - start || 1);
      const slices = [
        ...(run.started === null
          ? []
          : [{ start, end: run.started, kind: "beforeStart" as const }]),
        ...(run.firstStart === null
          ? []
          : [{ start: run.firstStart, end, kind: "interval" as const }]),
        ...run.waits,
      ];
      return [
        <button
          key={run.source.runId}
          type="button"
          aria-label={description}
          onClick={() => open(run.source)}
          className="absolute flex h-5 min-w-px cursor-pointer items-center rounded-sm outline-none before:absolute before:inset-0 before:min-w-1 hover:z-10 hover:ring-1 hover:ring-foreground focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring"
          style={{
            left: `${(100 * (start - range.start)) / duration}%`,
            width: `${(100 * (end - start)) / duration}%`,
            top: 4 + track * 22,
          }}
        >
          <span
            aria-hidden
            className={`@container relative h-3.5 w-full overflow-hidden rounded-sm ${phaseColor.unknown}`}
          >
            {slices.map((span) => {
              const from = left(span.start),
                to = left(span.end);
              return to > from ? (
                <i
                  key={`${span.kind}:${span.start}:${span.end}`}
                  className={`absolute inset-y-0 ${phaseColor[span.kind]}`}
                  style={{ left: `${from}%`, width: `${to - from}%` }}
                />
              ) : null;
            })}
            <span className="pointer-events-none relative hidden w-fit rounded-sm bg-background/90 px-1 text-[9px] leading-3.5 font-medium tabular-nums text-foreground @min-[2rem]:block">
              #{run.source.ordinal}
            </span>
            {run.completed !== null && run.completed < range.end && run.completed >= range.start ? (
              <i
                className={`absolute inset-y-0 right-0 w-[3px] ${run.source.status === "failed" ? "bg-destructive" : "bg-foreground"}`}
              />
            ) : null}
          </span>
        </button>,
      ];
    });
    return (
      <div key={lane.id} className={rowGrid + " border-b border-border/40 last:border-b-0"}>
        <div
          className="flex min-w-0 items-center gap-1 text-xs"
          style={{ paddingInlineStart: Math.min(3, depth) * 6 }}
        >
          {lane.children.length > 0 ? (
            <button
              type="button"
              aria-label={lane.title || lane.id}
              aria-expanded={!collapsed.has(lane.id)}
              className="min-h-7 min-w-4 shrink-0 text-muted-foreground"
              onClick={() =>
                setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (next.has(lane.id)) next.delete(lane.id);
                  else next.add(lane.id);
                  return next;
                })
              }
            >
              {collapsed.has(lane.id) ? "▸" : "▾"}
            </button>
          ) : null}
          <div className="min-w-0 py-0.5">
            <span className="line-clamp-2 wrap-anywhere">{lane.title || lane.id}</span>
            {lane.runs.some((run) => run.source.threadDeleted) && (
              <span className="block text-[10px] text-muted-foreground">
                {t("bots.day.deleted")}
              </span>
            )}
          </div>
        </div>
        <div
          data-day-lane=""
          className="relative min-w-0 touch-pan-y cursor-crosshair overflow-hidden bg-muted/35"
          style={{ height: Math.max(1, ends.length) * 22 + 8 }}
        >
          {bars}
        </div>
      </div>
    );
  });
});
