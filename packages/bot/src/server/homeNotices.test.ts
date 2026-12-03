import { expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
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
  type BotHostThreadMessage,
} from "./host.ts";
import { withHomeReceiptReply } from "./template.ts";

const now = Date.parse("2026-11-30T10:00:00Z");
const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function fixture() {
  return Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const store = yield* openBotStore(":memory:");
    const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    yield* store.upsertHome("main", { projectId: "bot", homeThreadId: "home" });
    const state = { busy: false, interrupt: false, snoozedUntil: null as string | null };
    const sent: BotHostSendMessageInput[] = [];
    const context = {
      lastActiveAt: iso(now - 1_000),
      turns: 1,
      usage: { usedTokens: 10, maxTokens: 100 } as { usedTokens: number; maxTokens: number } | null,
    };
    const history: BotHostThreadMessage[] = [];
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
      readHomeContext: () => Effect.succeed(context),
      readThreadMessages: () => Effect.succeed(history),
      readDeliveryMemoryContext: () => Effect.succeed(null),
      subscribeThreadEvents: () => Stream.empty,
    };
    const deps = { stateDir, store, orchestration };
    const delivery = yield* makeHomeNoticeDelivery(deps);
    return { delivery, deps, state, sent, context, history };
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

const minutes = 60_000;
const idleOverride = (value: string) => ({ T3CODE_BOT_HOME_IDLE_MINUTES: value });

it.effect.each([
  { scenario: "six idle minutes", idle: 6 * minutes, resets: false },
  { scenario: "thirty idle minutes", idle: 30 * minutes, resets: true },
  {
    scenario: "just under a five minute override",
    env: idleOverride("5"),
    idle: 5 * minutes - 1,
    resets: false,
  },
  { scenario: "a five minute override", env: idleOverride("5"), idle: 5 * minutes, resets: true },
  {
    scenario: "six minutes with an invalid override",
    env: idleOverride("abc"),
    idle: 6 * minutes,
    resets: false,
  },
  {
    scenario: "thirty minutes with an invalid override",
    env: idleOverride("abc"),
    idle: 30 * minutes,
    resets: true,
  },
  {
    scenario: "six minutes with a zero override",
    env: idleOverride("0"),
    idle: 6 * minutes,
    resets: false,
  },
  {
    scenario: "thirty minutes with a zero override",
    env: idleOverride("0"),
    idle: 30 * minutes,
    resets: true,
  },
  { scenario: "half full", usage: { usedTokens: 100_000, maxTokens: 200_000 }, resets: true },
  {
    scenario: "at the token cap",
    usage: { usedTokens: 120_000, maxTokens: 1_000_000 },
    resets: true,
  },
  {
    scenario: "below the token cap",
    usage: { usedTokens: 119_000, maxTokens: 1_000_000 },
    turns: 24,
    resets: false,
  },
  { scenario: "new local day", resets: true },
  { scenario: "missing usage", usage: null, turns: 24, resets: true },
])("applies the Home reset policy for $scenario", ({ scenario, env, idle, usage, turns, resets }) =>
  Effect.gen(function* () {
    const { context, delivery, sent } = yield* fixture();
    if (idle !== undefined) context.lastActiveAt = iso(now - idle);
    if (scenario === "new local day") {
      const local = DateTime.makeZonedUnsafe(now, { timeZone: DateTime.zoneMakeLocal() });
      const midnight = DateTime.toEpochMillis(DateTime.startOf(local, "day"));
      yield* TestClock.setTime(midnight);
      context.lastActiveAt = iso(midnight - 1_000);
    }
    if (usage !== undefined) context.usage = usage;
    if (turns !== undefined) context.turns = turns;
    yield* delivery.publish(receipt("report", "report", "urgent"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.freshContext).toBe(resets ? true : undefined);
    if (!resets) expect(sent[0]?.text).toBe(withHomeReceiptReply("Result for report"));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(nodeLayer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: env ?? {} }))),
    ),
  ),
);

it.effect("hands off six rounds and only older questions still awaiting a reply", () =>
  Effect.gen(function* () {
    const { context, delivery, history, sent } = yield* fixture();
    context.usage = { usedTokens: 50, maxTokens: 100 };
    const longText = `  First line\n${"中".repeat(500)}${"🐈".repeat(200)}TAIL`;
    history.push(
      { id: "u0", runId: "r0", role: "user", text: "Old input", createdBy: "user" },
      { id: "a0", runId: "r0", role: "assistant", text: "Old question?", createdBy: "agent" },
      { id: "u1", runId: "r1", role: "user", text: "Yes. New topic.", createdBy: "user" },
      { id: "a1", runId: "r1", role: "assistant", text: "Which language?", createdBy: "agent" },
    );
    for (let index = 2; index <= 7; index++) {
      history.push(
        {
          id: `u${index}`,
          runId: `r${index}`,
          role: "user",
          text: "Internal wake",
          createdBy: "agent",
        },
        {
          id: `a${index}`,
          runId: `r${index}`,
          role: "assistant",
          text: index === 2 ? longText : index === 7 ? "还有别的问题吗？" : `Reply ${index}`,
          createdBy: "agent",
        },
      );
    }
    yield* delivery.publish(receipt("report", "report", "urgent"));
    const text = sent[0]!.text;
    expect(text).toContain("Result for report");
    expect(text).toContain("OPEN_SESSIONS.md");
    expect(text).toContain('t3_thread_read with threadId "home"');
    expect(text).not.toMatch(/Old input|Old question|New topic|Internal wake|TAIL/);
    expect(text.match(/Which language\?/g)).toHaveLength(1);
    expect(text.match(/还有别的问题吗？/g)).toHaveLength(1);
    const handoff = JSON.parse(text.slice(text.indexOf('\n{"messages":') + 1));
    expect(handoff.messages).toHaveLength(6);
    expect(handoff.messages[0]).toEqual({
      role: "assistant",
      text: longText.slice(0, 500),
      truncated: true,
    });
    expect(handoff.unansweredQuestions).toEqual([{ text: "Which language?" }]);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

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
    expect(sent.map((notice) => notice.text)).toEqual([
      withHomeReceiptReply("Result for report\n\nResult for audit"),
    ]);
    expect(readBotWakeDeliveries(sent[0]?.notification?.detail)).toEqual([
      "bot:receipt:r1",
      "bot:receipt:r2",
    ]);

    yield* delivery.publish(receipt("report", "repeated-run"));
    yield* TestClock.adjust(1_500);
    yield* delivery.flush;
    expect(sent).toHaveLength(1);

    yield* delivery.publish(receipt("decision", "decision-run", "urgent"));
    expect(sent[1]?.text).toBe(withHomeReceiptReply("Result for decision"));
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
      expect(sent[0]?.text).toBe(withHomeReceiptReply(failed.text));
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
      expect(sent[1]?.text).toBe(withHomeReceiptReply("Audit complete"));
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
