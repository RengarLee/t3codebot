import { expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { readBotWakeDeliveries } from "../contracts.ts";
import { openBotStore } from "./db.ts";
import { makeHomeNoticeDelivery } from "./homeNotices.ts";
import { writeOpenSessionLedger } from "./openSessions.ts";
import {
  BotHostError,
  type BotHostOrchestrationShape,
  type BotHostSendMessageInput,
} from "./host.ts";

const now = Date.parse("2026-11-30T10:00:00Z");
const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

function fixture() {
  return Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const store = yield* openBotStore(":memory:");
    const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    yield* store.upsertHome("main", { projectId: "bot", homeThreadId: "home" });
    const state = { busy: false, interrupt: false, snoozedUntil: null as string | null };
    const sent: BotHostSendMessageInput[] = [];
    const orchestration: BotHostOrchestrationShape = {
      readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
      readOpenSessions: () =>
        Effect.succeed(
          ["report", "audit", "decision"].map((threadId) => ({
            threadId,
            title: threadId,
            updatedAt: "2026-11-30T10:00:00Z",
            snoozedUntil: threadId === "report" ? state.snoozedUntil : null,
            runId: threadId,
            requestedAt: "2026-11-30T09:00:00Z",
            runStatus: "completed",
          })),
        ),
      isThreadBusy: () => Effect.succeed(state.busy),
      ensureProject: () => Effect.die("unused"),
      syncProjectFolders: () => Effect.die("unused"),
      updateProjectTitle: () => Effect.die("unused"),
      getThread: () => Effect.die("unused"),
      launchThread: () => Effect.die("unused"),
      sendMessage: (input) =>
        Effect.gen(function* () {
          sent.push(input);
          if (state.interrupt) {
            return yield* new BotHostError({
              operation: "sendMessage",
              detail: "lost acknowledgement",
            });
          }
          return { threadId: input.threadId, messageId: "message", sequence: sent.length };
        }),
      settleThread: () => Effect.die("must leave user tickets open"),
      readRunResult: () => Effect.die("unused"),
      findSilentRuns: () => Effect.succeed([]),
      interruptRun: () => Effect.void,
      readThreadMessages: () => Effect.die("unused"),
      readDeliveryMemoryContext: () => Effect.succeed(null),
      subscribeThreadEvents: () => Stream.empty,
    };
    const deps = { stateDir, store, orchestration };
    const delivery = yield* makeHomeNoticeDelivery(deps);
    return { delivery, deps, state, sent };
  });
}

function receipt(threadId: string, id = threadId, kind: "delivery" | "urgent" = "delivery") {
  return {
    threadId,
    id,
    kind,
    title: threadId,
    text: `Result for ${threadId}`,
    outcome: "completed" as const,
  };
}

it.effect("lists the decision for a stopped run until another run takes over", () =>
  Effect.gen(function* () {
    const { deps } = yield* fixture();
    const thread = {
      threadId: "report",
      title: "Weekly report",
      updatedAt: "2026-11-30T10:00:00Z",
      snoozedUntil: null,
      runId: "first",
      requestedAt: "2026-11-30T09:00:00Z",
      runStatus: "running",
    };
    const current = {
      ...deps,
      orchestration: { ...deps.orchestration, readOpenSessions: () => Effect.succeed([thread]) },
    };
    yield* deps.store.upsertSessionReceipt(
      "main",
      thread.threadId,
      { status: "needs_decision", outcome: "Stopped at validation.", artifacts: [] },
      thread.runId,
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ledger = path.join(deps.stateDir, "bots", "main", "workspace", "OPEN_SESSIONS.md");
    for (const runStatus of ["running", "failed"]) {
      thread.runStatus = runStatus;
      yield* writeOpenSessionLedger(current);
      const rows = yield* fs.readFileString(ledger);
      expect(rows).toContain(" · needs_decision · ");
      expect(rows).toContain("Stopped at validation.");
    }
    thread.runId = "second";
    yield* writeOpenSessionLedger(current);
    const rows = yield* fs.readFileString(ledger);
    expect(rows).toContain(" · failed · ");
    expect(rows).not.toContain("Stopped at validation.");
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.effect("groups parallel receipts after Home is idle and only reports a new result once", () =>
  Effect.gen(function* () {
    const { delivery, state, sent } = yield* fixture();
    yield* delivery.publish(receipt("report", "bot:receipt:r1"));
    yield* delivery.flush;
    expect(sent).toHaveLength(0);
    yield* TestClock.adjust(750);
    state.busy = true;
    yield* delivery.publish(receipt("audit", "bot:receipt:r2"));
    yield* TestClock.adjust(250);
    yield* delivery.flush;
    expect(sent).toHaveLength(0);
    state.busy = false;
    yield* delivery.flush;
    expect(sent.map((notice) => notice.text)).toEqual(["Result for report\n\nResult for audit"]);
    expect(readBotWakeDeliveries(sent[0]?.notification?.detail)).toEqual([
      "bot:receipt:r1",
      "bot:receipt:r2",
    ]);

    yield* delivery.publish(receipt("report", "repeated-run"));
    yield* TestClock.adjust(1_500);
    yield* delivery.flush;
    expect(sent).toHaveLength(1);

    yield* delivery.publish(receipt("decision", "decision-run", "urgent"));
    expect(sent[1]?.text).toBe("Result for decision");
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.effect(
  "coalesces a ticket's stale receipts into its current result even when their priorities and arrival order differ",
  () =>
    Effect.gen(function* () {
      const { delivery, state, sent } = yield* fixture();
      state.busy = true;
      for (let index = 0; index < 6; index++) {
        yield* delivery.publish({
          ...receipt("report", `bot:receipt:old-${index}`),
          text: `Earlier draft ${index}`,
        });
      }
      const failed = {
        ...receipt("report", "bot:receipt:report", "urgent"),
        text: "Final export needs your help",
        outcome: "failed" as const,
      };
      yield* delivery.publish(failed);
      yield* delivery.publish({ ...receipt("report", "bot:receipt:late"), text: "Late draft" });
      state.busy = false;
      yield* delivery.flush;
      yield* TestClock.adjust(1_000);
      yield* delivery.flush;
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toBe(failed.text);
      expect(sent[0]?.notification?.outcome).toBe("failed");
      expect(readBotWakeDeliveries(sent[0]?.notification?.detail)).toEqual([failed.id]);

      state.busy = true;
      yield* delivery.publish({
        ...receipt("audit", "bot:receipt:old-error", "urgent"),
        text: "Earlier audit failed",
        outcome: "failed",
      });
      yield* delivery.publish({ ...receipt("audit", "bot:receipt:audit"), text: "Audit complete" });
      state.busy = false;
      state.interrupt = true;
      yield* delivery.flush.pipe(Effect.ignore);
      expect(sent[1]?.text).toBe("Audit complete");
      expect(sent[1]?.notification?.outcome).toBe("updated");
      expect(readBotWakeDeliveries(sent[1]?.notification?.detail)).toEqual(["bot:receipt:audit"]);
      state.interrupt = false;
      yield* TestClock.adjust(1_000);
      yield* delivery.flush;
      expect(sent[2]).toEqual(sent[1]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.effect(
  "resends a reserved batch with the same command id and reminds once at a snooze deadline",
  () =>
    Effect.gen(function* () {
      const { delivery, deps, state, sent } = yield* fixture();
      const deadline = "2026-11-30T10:00:10.000Z";
      state.snoozedUntil = deadline;
      yield* delivery.threadChanged({
        type: "thread_changed",
        threadId: "report",
        projectId: "bot",
        change: "snoozed",
        snoozedUntil: deadline,
        occurredAt: "2026-11-30T10:00:00.000Z",
      });
      yield* TestClock.adjust(9_999);
      yield* delivery.flush;
      expect(sent).toHaveLength(0);
      yield* TestClock.adjust(1);
      state.interrupt = true;
      yield* delivery.flush.pipe(Effect.ignore);
      expect(sent[0]?.text).toContain("Snoozed ticket is due: [report]");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ledger = yield* fs.readFileString(
        path.join(deps.stateDir, "bots", "main", "workspace", "OPEN_SESSIONS.md"),
      );
      expect(ledger).toContain("[report](t3-thread://v1/report)");
      expect(ledger).not.toContain("snoozed until");

      const restarted = yield* makeHomeNoticeDelivery(deps);
      state.interrupt = false;
      yield* restarted.flush;
      yield* restarted.flush;
      expect(sent).toHaveLength(2);
      expect(sent[1]?.clientRequestId).toBe(sent[0]?.clientRequestId);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);
