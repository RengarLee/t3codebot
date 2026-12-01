import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  BOT_SESSION_RETRY_TEXT,
  BOT_SILENCE_RETRY_TEXT,
  BOT_SILENCE_STOP_REASON,
  botDeliveryWakeDetail,
} from "../contracts.ts";
import { openBotStore } from "./db.ts";
import { applyThreadLifecycleEvent, startBotEventSyncWorker } from "./eventSync.ts";
import { makeHomeNoticeDelivery } from "./homeNotices.ts";
import type {
  BotHostOrchestrationShape,
  BotHostSendMessageInput,
  BotHostThreadLifecycleEvent,
} from "./host.ts";
import { SILENCE_CHECK_INTERVAL_MS } from "./sessionRecovery.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const baseOrchestration = (
  sent: Queue.Queue<BotHostSendMessageInput>,
): Omit<BotHostOrchestrationShape, "readRunResult" | "findSilentRuns" | "interruptRun"> => ({
  isThreadBusy: () => Effect.succeed(false),
  readOpenSessions: () =>
    Effect.succeed(
      Object.entries({ matter: "r1", stuck: "s1", race: "user-wins" }).map(([threadId, runId]) => ({
        threadId,
        title: threadId,
        updatedAt: "2026-12-01T00:00:00.000Z",
        snoozedUntil: null,
        runId,
        requestedAt: "2026-11-30T23:00:00.000Z",
        runStatus: "running",
      })),
    ),
  readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
  ensureProject: () => Effect.die("unused"),
  syncProjectFolders: () => Effect.void,
  updateProjectTitle: () => Effect.void,
  getThread: (threadId) =>
    Effect.succeed({
      threadId,
      projectId: "p",
      title:
        threadId === "review"
          ? "Skill review: matter"
          : threadId === "dream"
            ? "Dream: memory review"
            : threadId,
    }),
  launchThread: () => Effect.die("unused"),
  sendMessage: (input) =>
    Queue.offer(sent, input).pipe(
      Effect.as({ threadId: input.threadId, messageId: "m", sequence: 1 }),
    ),
  settleThread: () => Effect.void,
  readThreadMessages: () => Effect.succeed(null),
  readDeliveryMemoryContext: () => Effect.succeed(null),
  subscribeThreadEvents: () => Stream.empty,
});

describe("bot session recovery", () => {
  it.effect(
    "quietly retries a failed matter twice, then hands it to Home as a ticket; a user stop is never retried",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p" });
        const sent = yield* Queue.unbounded<BotHostSendMessageInput>();
        const orchestration: BotHostOrchestrationShape = {
          ...baseOrchestration(sent),
          findSilentRuns: () => Effect.succeed([]),
          interruptRun: () => Effect.void,
          readRunResult: (threadId, runId) =>
            Effect.succeed({
              threadId,
              runId,
              isLatestRun: runId !== "stale",
              status: runId === "user-stop" ? "interrupted" : "failed",
              createdBy: "agent",
              outputSchema: { type: "object" },
              assistantText: "Drafted the report and emailed it to Alice.",
              output: null,
            }),
        };
        const deps = { stateDir, store, orchestration };
        const delivery = yield* makeHomeNoticeDelivery(deps);
        const failed = (runId: string): BotHostThreadLifecycleEvent => ({
          type: "run_status",
          threadId: "matter",
          runId,
          status: "failed",
        });
        const drain = Queue.clear(sent);

        for (const runId of ["r1", "r1", "stale", "r2", "r2"]) {
          yield* applyThreadLifecycleEvent(deps, failed(runId), undefined, delivery);
        }
        expect(yield* drain).toMatchObject([
          {
            threadId: "matter",
            text: BOT_SESSION_RETRY_TEXT,
            outputSchema: { type: "object" },
            clientRequestId: "bot:retry:r1",
          },
          { threadId: "matter", clientRequestId: "bot:retry:r2" },
        ]);

        yield* applyThreadLifecycleEvent(
          deps,
          {
            type: "run_output",
            threadId: "matter",
            runId: "stale",
            output: { status: "done", outcome: "Finished an older task.", artifacts: [] },
          },
          undefined,
          delivery,
        );
        yield* applyThreadLifecycleEvent(deps, failed("r3"), undefined, delivery);
        const [home] = yield* drain;
        expect(home).toMatchObject({
          threadId: "home",
          clientRequestId: "bot:notice:bot:receipt:r3",
          notification: { outcome: "failed", detail: botDeliveryWakeDetail(["bot:receipt:r3"]) },
        });
        expect(home?.text).toContain("Session finished (needs_decision)");
        expect(home?.text).toContain("emailed it to Alice");
        expect(home?.text).toContain("after 2 automatic retries");
        yield* applyThreadLifecycleEvent(
          deps,
          { type: "run_status", threadId: "matter", runId: "r3", status: "completed" },
          undefined,
          delivery,
        );
        expect(yield* store.listSessionReceipts("main")).toMatchObject([
          { threadId: "matter", status: "needs_decision" },
        ]);

        for (const runId of ["approved-1", "approved-2", "approved-3", "approved-3"]) {
          yield* applyThreadLifecycleEvent(deps, failed(runId), undefined, delivery);
        }
        expect((yield* drain).map((message) => message.clientRequestId)).toEqual([
          "bot:retry:approved-1",
          "bot:retry:approved-2",
          "bot:notice:bot:receipt:approved-3",
        ]);

        yield* applyThreadLifecycleEvent(deps, failed("before-stop"), undefined, delivery);
        expect((yield* drain).map((message) => message.clientRequestId)).toEqual([
          "bot:retry:before-stop",
        ]);
        yield* applyThreadLifecycleEvent(
          deps,
          { type: "run_status", threadId: "matter", runId: "user-stop", status: "interrupted" },
          undefined,
          delivery,
        );
        expect((yield* drain).map((message) => message.threadId)).toEqual(["home"]);

        for (const runId of ["after-stop-1", "after-stop-2"]) {
          yield* applyThreadLifecycleEvent(deps, failed(runId), undefined, delivery);
        }
        expect((yield* drain).map((message) => message.clientRequestId)).toEqual([
          "bot:retry:after-stop-1",
          "bot:retry:after-stop-2",
        ]);
        yield* applyThreadLifecycleEvent(
          deps,
          { ...failed("dream-run"), threadId: "dream" },
          undefined,
          delivery,
        );
        yield* applyThreadLifecycleEvent(
          deps,
          {
            type: "run_output",
            threadId: "dream",
            runId: "dream-run",
            output: { status: "done", outcome: "Dreamed", artifacts: [] },
          },
          undefined,
          delivery,
        );
        expect(yield* drain).toEqual([]);
        expect(yield* store.listSessionReceipts("main", ["dream"])).toEqual([]);
        yield* applyThreadLifecycleEvent(
          deps,
          {
            type: "run_output",
            threadId: "matter",
            runId: "r4",
            output: { status: "done", outcome: "Sent.", artifacts: [] },
          },
          undefined,
          delivery,
        );
        yield* drain;
        yield* applyThreadLifecycleEvent(deps, failed("r5"), undefined, delivery);
        expect(yield* drain).toMatchObject([
          { threadId: "matter", clientRequestId: "bot:retry:r5" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "stops a silent matter, continues it twice, then brings it to Home; an unconfirmed stop goes to Home after five minutes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p" });
        const sent = yield* Queue.unbounded<BotHostSendMessageInput>();
        const events = yield* Queue.unbounded<BotHostThreadLifecycleEvent>();
        const stops = yield* Queue.unbounded<{ readonly runId: string; readonly reason: string }>();
        const stopped = new Set<string>();
        const running = new Map([
          ["home", "h1"],
          ["review", "v1"],
          ["dream", "d1"],
          ["human", "u1"],
          ["matter", "r1"],
        ]);
        let matterRuns = 1;
        const base = baseOrchestration(sent);
        const orchestration: BotHostOrchestrationShape = {
          ...base,
          sendMessage: (input) =>
            Effect.sync(() => {
              if (input.threadId === "matter") running.set("matter", `r${++matterRuns}`);
            }).pipe(Effect.andThen(base.sendMessage(input))),
          findSilentRuns: () =>
            Effect.succeed(
              [...running].map(([threadId, runId]) => ({ threadId, runId, lastStep: "Run tests" })),
            ),
          interruptRun: ({ threadId, runId, reason }) =>
            Effect.gen(function* () {
              yield* Queue.offer(stops, { runId, reason });
              if (threadId === "stuck") return;
              stopped.add(runId);
              yield* Queue.offer(events, {
                type: "run_status",
                threadId,
                runId,
                status: "interrupted",
              });
            }),
          readRunResult: (threadId, runId) =>
            Effect.succeed({
              threadId,
              runId,
              isLatestRun: running.get(threadId) === runId,
              status: stopped.has(runId)
                ? "interrupted"
                : runId === "r1"
                  ? "preparing"
                  : runId === "r2"
                    ? "starting"
                    : "running",
              stopSource: stopped.has(runId)
                ? threadId === "race"
                  ? "external"
                  : "silence"
                : undefined,
              createdBy: threadId === "human" ? "user" : "agent",
              outputSchema: { type: "object" },
              assistantText: null,
              output: null,
            }),
          readThreadMessages: () =>
            Effect.succeed([
              { id: "m", role: "assistant", createdBy: "agent", text: "Draft is saved." },
            ]),
          readDeliveryMemoryContext: () => Effect.succeed(null),
          subscribeThreadEvents: () => Stream.fromQueue(events),
        };
        const deps = { stateDir, store, orchestration };
        const delivery = yield* makeHomeNoticeDelivery(deps);
        yield* startBotEventSyncWorker(deps, undefined, delivery);

        expect(yield* Queue.take(stops)).toEqual({ runId: "r1", reason: BOT_SILENCE_STOP_REASON });
        expect(yield* Queue.take(sent)).toMatchObject({
          threadId: "matter",
          text: BOT_SILENCE_RETRY_TEXT,
          outputSchema: { type: "object" },
          clientRequestId: "bot:retry:r1",
        });
        yield* applyThreadLifecycleEvent(
          deps,
          { type: "run_status", threadId: "matter", runId: "r1", status: "interrupted" },
          undefined,
          delivery,
        );
        expect(yield* Queue.size(sent)).toBe(0);
        yield* TestClock.adjust(SILENCE_CHECK_INTERVAL_MS);
        expect(yield* Queue.take(sent)).toMatchObject({ clientRequestId: "bot:retry:r2" });
        yield* TestClock.adjust(SILENCE_CHECK_INTERVAL_MS);
        const exhausted = yield* Queue.take(sent);
        expect(exhausted).toMatchObject({
          threadId: "home",
          notification: { detail: botDeliveryWakeDetail(["bot:receipt:r3"]) },
        });
        expect(exhausted.text).toContain("No session activity for an hour.");
        expect(exhausted.text).toContain("Last observed step: Run tests.");
        expect(exhausted.text).toContain("Draft is saved.");
        expect(exhausted.text).toContain("after 2 automatic retries");
        expect((yield* Queue.clear(stops)).map((stop) => stop.runId)).toEqual(["r2", "r3"]);

        running.set("stuck", "s1");
        yield* TestClock.adjust(SILENCE_CHECK_INTERVAL_MS);
        expect(yield* Queue.take(stops)).toMatchObject({ runId: "s1" });
        yield* TestClock.adjust(SILENCE_CHECK_INTERVAL_MS);
        const unconfirmed = yield* Queue.take(sent);
        expect(unconfirmed).toMatchObject({
          threadId: "home",
          notification: { detail: botDeliveryWakeDetail(["bot:receipt:s1"]) },
        });
        expect(unconfirmed.text).toContain("The provider did not confirm it stopped.");
        expect(unconfirmed.text).toContain("No automatic retry was started.");
        stopped.add("s1");
        yield* applyThreadLifecycleEvent(
          deps,
          { type: "run_status", threadId: "stuck", runId: "s1", status: "interrupted" },
          undefined,
          delivery,
        );
        expect(yield* store.listSessionReceipts("main", ["stuck"])).toMatchObject([
          { status: "needs_decision" },
        ]);
        expect(yield* Queue.size(sent)).toBe(0);

        running.set("race", "user-wins");
        yield* TestClock.adjust(SILENCE_CHECK_INTERVAL_MS);
        expect(yield* Queue.take(stops)).toMatchObject({ runId: "user-wins" });
        expect(yield* Queue.take(sent)).toMatchObject({
          threadId: "home",
          clientRequestId: "bot:notice:bot:receipt:user-wins",
        });
        expect(yield* store.listSessionReceipts("main", ["race"])).toMatchObject([
          { status: "blocked" },
        ]);
        expect(yield* Queue.size(sent)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
