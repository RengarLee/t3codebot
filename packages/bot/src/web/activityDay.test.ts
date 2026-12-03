import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import type { BotActivityDayRun } from "../contracts.ts";
import {
  clipDayRun,
  dayLanes,
  dayPhaseAt,
  daySnapshot,
  localDayRange,
  projectDayRun,
  zoomRange,
} from "./activityDay.ts";

const stamp = (hour: number) => Date.UTC(2026, 10, 26, hour);
const iso = (hour: number) => DateTime.formatIso(DateTime.makeUnsafe(stamp(hour)));
function run(runId: string, values: Partial<BotActivityDayRun> = {}) {
  return projectDayRun(
    {
      runId,
      title: runId,
      threadId: ThreadId.make("parent"),
      parentThreadId: null,
      ordinal: 1,
      requestedAt: iso(-2),
      startedAt: iso(-1),
      workStartedAt: null,
      completedAt: iso(12),
      status: "completed",
      waits: [],
      waitsTruncated: false,
      threadDeleted: false,
      ...values,
    },
    stamp(13),
  );
}

it.each([
  ["2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
  ["2026-11-01", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
])("queries both local midnights of %s in New York", (date, start, end) => {
  expect(localDayRange(date, "America/New_York")).toEqual({
    start: Date.parse(start),
    end: Date.parse(end),
  });
});

it("clips crossing runs and uses half-open day and zoom bounds while retaining point records", () => {
  const window = { start: stamp(0), end: stamp(24) };
  expect(clipDayRun(run("overnight"), window)).toEqual({ start: stamp(0), end: stamp(12) });
  expect(zoomRange(window, 1, stamp(0))).toEqual({ start: stamp(0), end: stamp(1) });
  expect(zoomRange(window, 6, stamp(23))).toEqual({ start: stamp(18), end: stamp(24) });
  expect(clipDayRun(run("ended"), zoomRange(window, 6, stamp(15)))).toBeNull();
  const point = run("point", {
    requestedAt: iso(12),
    startedAt: null,
    completedAt: null,
    status: "unknown",
  });
  expect(clipDayRun(point, { start: stamp(12), end: stamp(13) })).toMatchObject({
    start: stamp(12),
    end: stamp(12),
  });
  expect(clipDayRun(point, { start: stamp(11), end: stamp(12) })).toBeNull();
  expect(daySnapshot([point], stamp(12))).toHaveLength(0);
});

it("counts overlapping runs independently and distinguishes recorded waits from run intervals", () => {
  const a = run("a", {
    startedAt: iso(1),
    status: "failed",
    waits: [{ kind: "approval", startAt: iso(3), endAt: iso(5) }],
  });
  const b = run("b", { ordinal: 2, requestedAt: iso(3), startedAt: iso(3) });
  const c = run("c", {
    threadId: ThreadId.make("child"),
    parentThreadId: ThreadId.make("parent"),
    completedAt: null,
    status: "waiting",
    waits: [{ kind: "input", startAt: iso(12), endAt: null }],
  });
  const runs = [a, b, c];
  expect(daySnapshot(runs, stamp(3)).map((r) => r.source.runId)).toEqual(["a", "b", "c"]);
  expect(dayPhaseAt(a, stamp(0))).toBe("beforeStart");
  expect(dayPhaseAt(a, stamp(3))).toBe("approval");
  expect(dayPhaseAt(a, stamp(5))).toBe("interval");
  expect(daySnapshot(runs, stamp(12)).map((r) => dayPhaseAt(r, stamp(12)))).toEqual(["input"]);
  expect(daySnapshot(runs, stamp(13))).toHaveLength(0);
  expect(
    dayLanes(runs, new Set()).map(({ lane, depth }) => [lane.id, lane.runs.length, depth]),
  ).toEqual([
    ["parent", 2, 0],
    ["child", 1, 1],
  ]);
  expect(dayLanes(runs, new Set([ThreadId.make("parent")])).map(({ lane }) => lane.id)).toEqual([
    "parent",
  ]);
});

it("keeps inherited start times and incomplete end records out of inferred activity", () => {
  const inherited = run("continuation", {
    requestedAt: iso(4),
    startedAt: null,
    workStartedAt: iso(2),
    waitsTruncated: true,
  });
  expect(inherited.incomplete).toBe(true);
  expect(dayPhaseAt(inherited, stamp(6))).toBe("unknown");
  const current = run("work", { requestedAt: iso(4), startedAt: null, workStartedAt: iso(5) });
  expect(dayPhaseAt(current, stamp(4))).toBe("unknown");
  expect(dayPhaseAt(current, stamp(6))).toBe("interval");
  const lost = run("lost", { completedAt: null, status: "unknown", threadDeleted: true });
  expect(lost.incomplete).toBe(true);
  expect(daySnapshot([lost], stamp(0))).toHaveLength(0);
});
