import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { BotActivityDayRequestSchema } from "../contracts.ts";
import { openBotStore, type BotStoreShape } from "./db.ts";

const day = {
  botId: "main",
  startAt: "2026-11-01T04:00:00.000Z",
  endAt: "2026-11-02T05:00:00.000Z",
};
const before = "2026-10-30T23:00:00.000Z";
const morning = "2026-11-01T08:00:00.000Z";
const noon = "2026-11-01T12:00:00.000Z";

const observe = Effect.fnUntraced(function* (
  store: BotStoreShape,
  runId: string,
  requestedAt: string,
  endedAt: string | null,
  options: {
    threadId?: string;
    botId?: string;
    startedAt?: string;
    ordinal?: number;
    status?: string | null;
  } = {},
) {
  const threadId = options.threadId ?? runId;
  yield* store.activity.observeThread(
    options.botId ?? "main",
    { threadId, projectId: "project", title: "Title " + threadId },
    null,
  );
  yield* store.activity.observeRun(
    {
      runId,
      threadId,
      isLatestRun: true,
      output: null,
      assistantText: null,
      status: options.status === undefined ? "completed" : options.status,
      activity: {
        requestedAt,
        startedAt: options.startedAt ?? null,
        endedAt,
        ordinal: options.ordinal ?? 1,
        provider: "replay",
        model: "replay",
        scheduledTaskTitle: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        tokenStatus: "unavailable",
      },
    },
    null,
    false,
  );
});

it("accepts a DST day and rejects ambiguous timestamps, impossible dates and oversized windows", () => {
  const valid = Schema.is(BotActivityDayRequestSchema);
  expect(valid(day)).toBe(true);
  for (const changes of [
    { startAt: "2026-11-01T00:00:00.000-04:00" },
    { startAt: "2026-11-01" },
    { startAt: "2026-02-30T04:00:00.000Z", endAt: "2026-03-03T04:00:00.000Z" },
    { endAt: day.startAt },
    { endAt: before },
    { endAt: "2026-11-02T06:00:00.001Z" },
    { cursor: { requestedAt: "2026-11-01", runId: "r" } },
  ])
    expect(valid({ ...day, ...changes })).toBe(false);
});

it.effect(
  "reads overlapping runs of one Bot, retains deleted history and enriches only visible IDs",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(day.endAt));
      const store = yield* openBotStore(":memory:");
      yield* store.upsertHome("main", { projectId: "project", homeThreadId: "home" });
      yield* store.activity.registerDispatch("child", "main", "project", "parent");
      yield* observe(store, "cross", before, morning, { threadId: "parent" });
      yield* observe(store, "ends-at-start", before, day.startAt);
      yield* observe(store, "starts-at-end", day.endAt, day.endAt);
      yield* observe(store, "zero", day.startAt, day.startAt);
      yield* observe(store, "first", day.startAt, noon, { threadId: "child" });
      yield* observe(store, "second", morning, day.endAt, { threadId: "child", ordinal: 2 });
      yield* observe(store, "deleted", day.startAt, noon, { status: "failed" });
      yield* store.activity.markDeleted("deleted");
      yield* observe(store, "other", morning, noon, { botId: "other-bot" });
      yield* observe(store, "home", morning, noon);

      const page = yield* store.activity.day(day, ({ runIds }) => {
        expect(runIds).toEqual(["cross", "deleted", "first", "zero", "second"]);
        return Effect.succeed([
          {
            runId: "cross",
            parentThreadId: "native-parent",
            workStartedAt: before,
            waits: [],
            waitsTruncated: false,
          },
          {
            runId: "first",
            parentThreadId: "native-parent",
            workStartedAt: morning,
            waits: [{ kind: "approval", startAt: morning, endAt: noon }],
            waitsTruncated: true,
          },
        ]);
      });
      expect(page.nextCursor).toBeNull();
      expect(page.runs.map((run) => run.runId)).toEqual([
        "cross",
        "deleted",
        "first",
        "zero",
        "second",
      ]);
      expect(page.runs[0]).toMatchObject({
        parentThreadId: "native-parent",
        requestedAt: before,
        completedAt: morning,
      });
      expect(page.runs[1]).toMatchObject({
        threadDeleted: true,
        title: "Title deleted",
        status: "failed",
      });
      expect(page.runs[2]).toMatchObject({
        threadId: "child",
        parentThreadId: "parent",
        ordinal: 1,
        workStartedAt: morning,
        waits: [{ kind: "approval", startAt: morning, endAt: noon }],
        waitsTruncated: true,
      });
      expect(page.runs[4]).toMatchObject({
        threadId: "child",
        parentThreadId: "parent",
        ordinal: 2,
        workStartedAt: null,
        waits: [],
        waitsTruncated: false,
      });
      const afterCross = yield* store.activity.day({
        ...day,
        cursor: { requestedAt: before, runId: "cross" },
      });
      expect(afterCross.runs.map((run) => run.runId)).toEqual([
        "deleted",
        "first",
        "zero",
        "second",
      ]);
    }),
);

it.effect("caps live runs at the clock and limits incomplete runs to observed timestamps", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(noon));
    const store = yield* openBotStore(":memory:");
    yield* observe(store, "open", before, null, { status: "waiting" });
    yield* observe(store, "ended-before", before, null, { status: "failed" });
    yield* observe(store, "last-start", before, null, {
      status: "interrupted",
      startedAt: morning,
    });
    yield* observe(store, "unknown", morning, null, { status: null });
    yield* observe(store, "deleted-stale", morning, null, { status: "running" });
    yield* store.activity.markDeleted("deleted-stale");
    yield* observe(store, "future", "2026-11-01T13:00:00.000Z", null, { status: "queued" });

    const page = yield* store.activity.day(day);
    expect(page.runs.map(({ runId, status, completedAt }) => [runId, status, completedAt])).toEqual(
      [
        ["last-start", "interrupted", null],
        ["open", "waiting", null],
        ["deleted-stale", "unknown", null],
        ["unknown", "unknown", null],
      ],
    );
    const afternoon = { ...day, startAt: "2026-11-01T12:00:00.001Z" };
    expect((yield* store.activity.day(afternoon)).runs).toEqual([]);
    yield* TestClock.setTime(Date.parse(afternoon.startAt) + 1);
    expect((yield* store.activity.day(afternoon)).runs.map((r) => r.runId)).toEqual(["open"]);
  }),
);

it.effect("pages tied request times without duplicates and bounds wait metadata", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(noon));
    const store = yield* openBotStore(":memory:");
    const ids = Array.from({ length: 65 }, (_, i) => "run-" + String(i).padStart(2, "0"));
    for (const runId of ids.toReversed()) yield* observe(store, runId, morning, noon);
    const first = yield* store.activity.day(day, ({ runIds }) => {
      expect(runIds).toEqual(ids.slice(0, 64));
      return Effect.succeed([
        {
          runId: "run-00",
          parentThreadId: null,
          workStartedAt: null,
          waitsTruncated: false,
          waits: Array.from({ length: 33 }, () => ({
            kind: "input" as const,
            startAt: morning,
            endAt: null,
          })),
        },
      ]);
    });
    expect(first.runs[0]?.waits).toHaveLength(32);
    expect(first.runs[0]?.waitsTruncated).toBe(true);
    expect(first.nextCursor).toEqual({ requestedAt: morning, runId: "run-63" });
    const second = yield* store.activity.day({ ...day, cursor: first.nextCursor! });
    expect([...first.runs, ...second.runs].map((r) => r.runId)).toEqual(ids);
    expect(second.nextCursor).toBeNull();
  }),
);
