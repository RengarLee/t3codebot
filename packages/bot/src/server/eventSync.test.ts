import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import {
  BOT_SESSION_RECEIPT_JSON_SCHEMA,
  BOT_SESSION_RETRY_TEXT,
  BOT_WAKE_NOTIFICATION_DETAIL,
  botDeliveryWakeDetail,
} from "../contracts.ts";
import { BotStore, openBotStore, prepareBotLaunch } from "./db.ts";
import { applyThreadLifecycleEvent, startBotEventSyncWorker } from "./eventSync.ts";
import { createBotInStateDir, ensureMainBotInStateDir, listStateDirBots } from "./registry.ts";
import {
  BotHostError,
  type BotHostOrchestrationShape,
  type BotHostSendMessageInput,
  type BotHostSettleThreadInput,
  type BotHostThreadRunResult,
  type BotHostThreadLifecycleEvent,
} from "./host.ts";
import { withHomeReceiptReply } from "./template.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const output = (threadId: string, runId: string, value: unknown): BotHostThreadLifecycleEvent => ({
  type: "run_output",
  threadId,
  runId,
  output: value,
});

describe("bot session receipts", () => {
  it.effect("keeps interactive readiness in the session and wakes Home for a later decision", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      yield* store.upsertHome("retired", { homeThreadId: "retired-home", projectId: "p2" });
      const sent: Array<BotHostSendMessageInput> = [];
      const settled: Array<BotHostSettleThreadInput> = [];
      const launch = (caller: string, id: string) =>
        prepareBotLaunch(caller, id, "code", { message: "Run the parser" }).pipe(
          Effect.provideService(BotStore, store),
        );
      expect(yield* launch("user-thread", "unrelated")).toEqual({ message: "Run the parser" });
      expect(yield* launch("retired-home", "retired-ticket")).toEqual({
        message: "Run the parser",
      });
      expect(yield* launch("home", "practice")).toEqual({
        message: "[Bot session] Run the parser",
        outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
      });
      yield* launch("home", "practice");
      let settledAt: string | null = null;
      let receipt = {
        status: "waiting_user",
        outcome: "Ready for practice.",
        artifacts: [],
        domains: ["parser"],
        skills: ["check"],
      };
      const orchestration: BotHostOrchestrationShape = {
        isThreadBusy: () => Effect.succeed(false),
        readOpenSessions: () => Effect.succeed([]),
        readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
        ensureProject: () => Effect.die("unused"),
        syncProjectFolders: () => Effect.void,
        updateProjectTitle: () => Effect.void,
        getThread: (threadId) =>
          Effect.succeed({
            threadId,
            projectId: "code",
            projectTitle: "App",
            title: "Practice",
            settledAt,
          }),
        launchThread: () => Effect.die("unused"),
        sendMessage: (input) =>
          Effect.sync(() => {
            sent.push(input);
            return { threadId: input.threadId, messageId: "m", sequence: sent.length };
          }),
        settleThread: (input) =>
          Effect.sync(() => {
            settled.push(input);
          }),
        readRunResult: (threadId, runId) =>
          Effect.succeed({
            threadId,
            runId,
            isLatestRun: true,
            status: "completed",
            createdBy: "agent",
            outputSchema: { type: "object" },
            assistantText: receipt.outcome,
            output: runId === "followup" ? null : receipt,
            activity: {
              ordinal: runId === "setup" ? 1 : runId === "decision" ? 2 : 3,
              requestedAt: "2026-12-01T09:00:00Z",
              startedAt: runId === "setup" ? "2026-12-01T09:00:00Z" : "2026-12-02T09:00:00Z",
              endedAt: runId === "setup" ? "2026-12-01T09:01:00Z" : "2026-12-02T09:02:00Z",
              provider: "replay",
              model: "showcase",
              scheduledTaskTitle: null,
              tokenStatus: runId === "setup" ? "exact" : "unavailable",
              inputTokens: runId === "setup" ? 0 : null,
              outputTokens: runId === "setup" ? 0 : null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
            },
          }),
        findSilentRuns: () => Effect.succeed([]),
        interruptRun: () => Effect.void,
        readThreadMessages: () => Effect.succeed(null),
        readDeliveryMemoryContext: () => Effect.succeed(null),
        subscribeThreadEvents: () => Stream.empty,
      };
      const deps = { stateDir, store, orchestration };
      yield* applyThreadLifecycleEvent(deps, output("practice", "setup", receipt));
      yield* applyThreadLifecycleEvent(deps, {
        type: "run_status",
        threadId: "practice",
        runId: "setup",
        status: "completed",
      });
      expect(yield* store.listSessionReceipts("main")).toMatchObject([
        { threadId: "practice", status: "waiting_user" },
      ]);
      expect(sent).toEqual([]);
      expect(settled).toEqual([]);
      yield* applyThreadLifecycleEvent(deps, output("unrelated", "unrelated", receipt));
      expect((yield* store.activity.list({ botId: "main" })).entries).toMatchObject([
        {
          kind: "cross_project",
          projectId: "code",
          projectTitle: "App",
          threadId: "practice",
          activeDurationMs: 60_000,
          tokenStatus: "exact",
          totalTokens: 0,
          cacheReadTokens: null,
          domains: ["parser"],
          skills: ["check"],
          lifecycleState: "waiting_user",
        },
      ]);
      receipt = { ...receipt, status: "needs_decision", outcome: "Approve a paid course?" };
      yield* applyThreadLifecycleEvent(deps, output("practice", "decision", receipt));
      expect(sent.map((message) => message.clientRequestId)).toEqual(["bot:receipt:decision"]);
      const read = () =>
        store.activity.list({ botId: "main" }).pipe(Effect.map((page) => page.entries[0]));
      expect(yield* read()).toMatchObject({
        activeDurationMs: 180_000,
        tokenStatus: "partial",
        totalTokens: 0,
        lastReceiptStatus: "needs_decision",
        hasStructuredReceipt: true,
      });
      const changed = (deleted = false) =>
        applyThreadLifecycleEvent(deps, {
          type: "thread_changed",
          threadId: "practice",
          projectId: "code",
          change: "disposition",
          deleted,
          occurredAt: "2026-12-02T10:00:00Z",
          snoozedUntil: null,
        });
      settledAt = "2026-12-02T10:00:00Z";
      yield* changed();
      expect(yield* read()).toMatchObject({ lifecycleState: "settled", settledAt });
      expect(yield* store.activity.recentSettledDispatches("main")).toEqual([
        { threadId: "practice", projectId: "code" },
      ]);
      settledAt = null;
      receipt = { ...receipt, status: "done", outcome: "Fixed on follow-up." };
      yield* applyThreadLifecycleEvent(deps, {
        type: "run_status",
        threadId: "practice",
        runId: "followup",
        status: "completed",
      });
      expect(yield* read()).toMatchObject({
        lifecycleState: "awaiting_confirmation",
        settledAt: null,
        hasStructuredReceipt: false,
        outcome: "Fixed on follow-up.",
        activeDurationMs: 300_000,
      });
      expect(yield* store.activity.recentSettledDispatches("main")).toEqual([]);
      yield* changed(true);
      expect(yield* read()).toMatchObject({ threadDeleted: true, outcome: "Fixed on follow-up." });
      expect(yield* store.activity.crossThreadIds()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "routes alternating senders by run in both bot projects without settling a newer conversation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "main-project" });
        yield* store.upsertHome("tutor", { homeThreadId: null, projectId: "tutor-project" });
        const sent: Array<BotHostSendMessageInput> = [];
        const settled: Array<BotHostSettleThreadInput> = [];
        const receipt = { status: "done", outcome: "Answer", artifacts: [] };
        for (const owner of ["main", "tutor"]) {
          const threadId = `${owner}-session`;
          const orchestration: BotHostOrchestrationShape = {
            isThreadBusy: () => Effect.succeed(false),
            readOpenSessions: () => Effect.succeed([]),
            readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
            ensureProject: () => Effect.die("unused"),
            syncProjectFolders: () => Effect.void,
            updateProjectTitle: () => Effect.void,
            getThread: () =>
              Effect.succeed({ threadId, projectId: `${owner}-project`, title: "Practice" }),
            launchThread: () => Effect.die("unused"),
            sendMessage: (input) =>
              Effect.sync(() => {
                sent.push(input);
                return { threadId: input.threadId, messageId: "m", sequence: sent.length };
              }),
            settleThread: (input) =>
              Effect.sync(() => {
                settled.push(input);
              }),
            readRunResult: (requestedThread, runId) =>
              Effect.succeed({
                threadId: requestedThread,
                runId,
                isLatestRun: runId === "user-new",
                status: "completed",
                createdBy: runId === "bot-old" ? "agent" : "user",
                outputSchema: { type: "object" },
                assistantText: "Answer",
                output: receipt,
              }),
            findSilentRuns: () => Effect.succeed([]),
            interruptRun: () => Effect.void,
            readThreadMessages: () => Effect.succeed(null),
            readDeliveryMemoryContext: () => Effect.succeed(null),
            subscribeThreadEvents: () => Stream.empty,
          };
          const deps = { stateDir, store, orchestration };
          yield* store.upsertSessionReceipt(
            owner,
            threadId,
            { status: "needs_decision", outcome: "Newer decision", artifacts: [] },
            "user-new",
          );
          for (const runId of ["user-old", "bot-old", "user-new"]) {
            yield* applyThreadLifecycleEvent(deps, output(threadId, runId, receipt));
            yield* applyThreadLifecycleEvent(deps, {
              type: "run_status",
              threadId,
              runId,
              status: "completed",
            });
          }
          expect(yield* store.listSessionReceipts(owner)).toMatchObject([
            { threadId, status: "needs_decision", outcome: "Newer decision" },
          ]);
        }
        expect(sent.map((entry) => entry.clientRequestId)).toEqual([
          "bot:receipt:bot-old",
          "bot:receipt:bot-old",
        ]);
        expect(settled).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "records only valid receipts from bot sessions and passes each to the main Home once",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
        const researcher = yield* createBotInStateDir(stateDir, { name: "Researcher" });
        yield* store.upsertHome(researcher.id, { homeThreadId: null, projectId: "p2" });
        yield* store.activity.registerDispatch("survey", "main", "code", "home");

        const receipt = { status: "done", outcome: "Fixed the parser.", artifacts: ["src/p.ts"] };
        const needsDecision = {
          status: "needs_decision",
          outcome: "Choose between option A and B.",
          artifacts: [],
        };
        const sent: Array<BotHostSendMessageInput> = [];
        const settled: Array<BotHostSettleThreadInput> = [];
        const resultsByThread = new Map<string, BotHostThreadRunResult>([
          [
            "fix",
            {
              threadId: "fix",
              runId: "r1",
              isLatestRun: true,
              status: "completed",
              createdBy: "agent",
              outputSchema: { type: "object" },
              assistantText: "Fixed the parser.",
              output: receipt,
            },
          ],
          [
            "survey",
            {
              threadId: "survey",
              runId: "r5",
              isLatestRun: true,
              status: "completed",
              createdBy: "agent",
              outputSchema: { type: "object" },
              assistantText: "Choose between option A and B.",
              output: needsDecision,
            },
          ],
        ]);
        for (const [threadId, scheduledTaskId, assistantText, status] of [
          ["quiet", "task-1", "  NO_ACTION\n", "completed"],
          ["ordinary", undefined, "NO_ACTION", "completed"],
          ["alert", "task-1", "CI failed.", "completed"],
          ["failed-check", "task-1", "NO_ACTION", "failed"],
        ] as const) {
          resultsByThread.set(threadId, {
            threadId,
            runId: threadId,
            isLatestRun: true,
            status,
            createdBy: scheduledTaskId === undefined ? "agent" : "user",
            scheduledTaskId,
            activity: {
              ordinal: 1,
              requestedAt: "2026-12-01T11:00:00Z",
              startedAt: "2026-12-01T11:00:00Z",
              endedAt: "2026-12-01T11:01:00Z",
              provider: "codex",
              model: "fixture",
              scheduledTaskTitle: scheduledTaskId ? "Check CI" : null,
              inputTokens: 12,
              outputTokens: 3,
              cacheReadTokens: 1,
              cacheWriteTokens: null,
              tokenStatus: "exact",
            },
            assistantText,
            output: null,
          });
        }
        let surveyOpen = true;
        const orchestration: BotHostOrchestrationShape = {
          isThreadBusy: () => Effect.succeed(false),
          readOpenSessions: (projects, dispatches) =>
            Effect.succeed(
              [
                ...(projects.includes("p1") ? ["fix"] : []),
                ...(projects.includes("p2") ? ["retired"] : []),
                ...(surveyOpen && dispatches?.includes("survey") ? ["survey"] : []),
              ].map((threadId) => ({
                threadId,
                title: `Title of ${threadId}`,
                updatedAt: "2026-11-30T12:00:00.000Z",
                snoozedUntil: threadId === "survey" ? "2026-12-01T12:00:00.000Z" : null,
                runId: resultsByThread.get(threadId)?.runId ?? null,
                requestedAt: "2026-11-30T11:00:00.000Z",
                runStatus: "completed",
              })),
            ),
          readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
          ensureProject: () => Effect.die("unused"),
          syncProjectFolders: () => Effect.void,
          updateProjectTitle: () => Effect.void,
          getThread: (threadId) =>
            Effect.succeed({
              threadId,
              projectId: threadId === "elsewhere" ? "other" : threadId === "survey" ? "code" : "p1",
              title: `Title of ${threadId}`,
            }),
          launchThread: () => Effect.die("unused"),
          sendMessage: (input) =>
            Effect.sync(() => {
              sent.push(input);
              return { threadId: input.threadId, messageId: "m", sequence: sent.length };
            }),
          settleThread: (input) =>
            Effect.sync(() => {
              settled.push(input);
            }),
          readRunResult: (threadId) => Effect.succeed(resultsByThread.get(threadId) ?? null),
          findSilentRuns: () => Effect.succeed([]),
          interruptRun: () => Effect.void,
          readThreadMessages: () => Effect.succeed(null),
          readDeliveryMemoryContext: () => Effect.succeed(null),
          subscribeThreadEvents: () =>
            Stream.fromIterable([
              output("fix", "r1", receipt),
              output("draft", "r2", { summary: "free text, not a receipt" }),
              output("home", "r3", receipt),
              output("elsewhere", "r4", receipt),
              output("survey", "r5", needsDecision),
              { type: "run_status", threadId: "fix", runId: "r1", status: "completed" },
              { type: "run_status", threadId: "survey", runId: "r5", status: "completed" },
            ]),
        };

        yield* Fiber.join(yield* startBotEventSyncWorker({ stateDir, store, orchestration }));

        for (const threadId of ["quiet", "ordinary", "alert", "failed-check"]) {
          yield* applyThreadLifecycleEvent(
            { stateDir, store, orchestration },
            {
              type: "run_status",
              threadId,
              runId: threadId,
              status: threadId === "failed-check" ? "failed" : "completed",
            },
          );
        }
        expect(sent.slice(2).map((message) => message.clientRequestId)).toEqual([
          "bot:receipt:ordinary",
          "bot:receipt:alert",
          "bot:receipt:failed-check",
        ]);
        expect(sent[3]?.text).toContain("CI failed.");
        expect(sent[4]?.notification?.outcome).toBe("failed");
        sent.splice(2);

        const receipts = yield* store.listSessionReceipts("main");
        expect(new Map(receipts.map(({ threadId, status }) => [threadId, status]))).toEqual(
          new Map([
            ["fix", "done"],
            ["survey", "needs_decision"],
            ["ordinary", "done"],
            ["alert", "done"],
            ["failed-check", "blocked"],
          ]),
        );
        const activities = (yield* store.activity.list({ botId: "main" })).entries;
        expect(activities.find((a) => a.threadId === "quiet")).toMatchObject({
          kind: "scheduled",
          scheduledTaskId: "task-1",
          scheduledTaskTitle: "Check CI",
          lifecycleState: "no_action",
          totalTokens: 15,
          activeDurationMs: 60_000,
        });
        expect(activities.find((a) => a.threadId === "ordinary")).toMatchObject({
          kind: "session",
          lifecycleState: "awaiting_confirmation",
        });
        expect(yield* store.activity.hiddenTickets(["ordinary", "quiet"])).toEqual(
          new Set(["quiet"]),
        );
        expect(settled).toEqual([{ threadId: "quiet", clientRequestId: "bot:settle:quiet" }]);
        expect(sent).toEqual([
          {
            threadId: "home",
            text: withHomeReceiptReply(
              "Session finished (done): [Title of fix](t3-thread://v1/fix)\nFixed the parser.\nArtifacts: src/p.ts",
            ),
            notification: {
              summary: "Title of fix",
              outcome: "completed",
              detail: botDeliveryWakeDetail(["bot:receipt:r1"]),
            },
            clientRequestId: "bot:receipt:r1",
          },
          {
            threadId: "home",
            text: withHomeReceiptReply(
              "Session finished (needs_decision): [Title of survey](t3-thread://v1/survey)\nChoose between option A and B.",
            ),
            notification: {
              summary: "Title of survey",
              outcome: "completed",
              detail: botDeliveryWakeDetail(["bot:receipt:r5"]),
            },
            clientRequestId: "bot:receipt:r5",
          },
        ]);
        expect(yield* store.listSessionReceipts(researcher.id)).toEqual([]);
        const log = yield* fs.readFileString(
          path.join(stateDir, "bots", "main", "workspace", "SESSIONS.md"),
        );
        expect(log).toContain("| Title of fix | done | Fixed the parser. |");
        expect(log).toContain(
          "| Title of survey | needs_decision | Choose between option A and B. |",
        );
        const ledger = path.join(stateDir, "bots", "main", "workspace", "OPEN_SESSIONS.md");
        const open = yield* fs.readFileString(ledger);
        expect(open).toContain("[Title of fix](t3-thread://v1/fix) · done");
        expect(open).toContain("[Title of survey](t3-thread://v1/survey) · needs_decision");
        expect(open).toContain("snoozed until 2026-12-01T12:00:00.000Z");
        expect(open).not.toContain("retired");
        surveyOpen = false;
        yield* applyThreadLifecycleEvent(
          { stateDir, store, orchestration },
          {
            type: "thread_changed",
            projectId: "code",
            threadId: "survey",
            change: "disposition",
            snoozedUntil: null,
            occurredAt: "2026-11-30T12:00:00.000Z",
          },
        );
        expect(yield* fs.readFileString(ledger)).not.toContain("survey");
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "applies working folder updates only from agent runs and reports validation errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* ensureMainBotInStateDir(stateDir, store);
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });

        const studyDir = path.join(stateDir, "study");
        const rogueDir = path.join(stateDir, "rogue");
        const missingDir = path.join(stateDir, "GoogleDrvie");
        yield* fs.makeDirectory(studyDir, { recursive: true });
        yield* fs.makeDirectory(rogueDir, { recursive: true });

        const updatesByRun = new Map<string, { createdBy: "agent" | "user"; output: unknown }>([
          ["r-add", { createdBy: "agent", output: { add: [studyDir], remove: [] } }],
          ["r-user-turn", { createdBy: "user", output: { add: [rogueDir], remove: [] } }],
          ["r-missing", { createdBy: "agent", output: { add: [missingDir], remove: [] } }],
        ]);

        const syncedFolders: Array<{ readonly projectId: string; readonly paths: string[] }> = [];
        const sent: Array<BotHostSendMessageInput> = [];
        const settled: Array<BotHostSettleThreadInput> = [];
        const orchestration: BotHostOrchestrationShape = {
          isThreadBusy: () => Effect.succeed(false),
          readOpenSessions: () => Effect.succeed([]),
          readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
          ensureProject: () => Effect.succeed({ projectId: "p1" }),
          syncProjectFolders: ({ projectId, folders }) =>
            Effect.sync(() => {
              syncedFolders.push({ projectId, paths: folders.map((folder) => folder.path) });
            }),
          updateProjectTitle: () => Effect.void,
          findSilentRuns: () => Effect.succeed([]),
          interruptRun: () => Effect.void,
          readThreadMessages: () => Effect.succeed(null),
          getThread: (threadId) =>
            Effect.succeed({ threadId, projectId: "p1", title: `Update ${threadId}` }),
          launchThread: () => Effect.die("unused"),
          sendMessage: (input) =>
            Effect.sync(() => {
              sent.push(input);
              return { threadId: input.threadId, messageId: "m", sequence: sent.length };
            }),
          settleThread: (input) =>
            Effect.sync(() => {
              settled.push(input);
            }),
          readRunResult: (threadId, runId) => {
            const entry = updatesByRun.get(runId);
            return Effect.succeed(
              entry === undefined
                ? null
                : {
                    threadId,
                    runId,
                    isLatestRun: true,
                    status: "completed",
                    createdBy: entry.createdBy,
                    outputSchema: { type: "object" },
                    assistantText: null,
                    output: entry.output,
                  },
            );
          },
          readDeliveryMemoryContext: () => Effect.succeed(null),
          subscribeThreadEvents: () =>
            Stream.fromIterable([
              output("update-ok", "r-add", updatesByRun.get("r-add")?.output),
              { type: "run_status", threadId: "update-ok", runId: "r-add", status: "completed" },
              output("user-thread", "r-user-turn", updatesByRun.get("r-user-turn")?.output),
              output("update-bad", "r-missing", updatesByRun.get("r-missing")?.output),
              {
                type: "run_status",
                threadId: "update-bad",
                runId: "r-missing",
                status: "completed",
              },
            ]),
        };

        yield* Fiber.join(yield* startBotEventSyncWorker({ stateDir, store, orchestration }));

        const homes = yield* store.getHomesByBot();
        const reloaded = (yield* listStateDirBots(stateDir, homes)).bots.find(
          (bot) => bot.id === "main",
        );
        expect(reloaded?.workingFolders).toEqual([studyDir]);
        expect(syncedFolders).toEqual([
          {
            projectId: "p1",
            paths: [
              path.join(stateDir, "bots", "_shared", "skills"),
              path.join(stateDir, "bots", "main", "skills"),
              studyDir,
            ],
          },
        ]);
        expect(settled).toEqual([
          { threadId: "update-ok", clientRequestId: "bot:settle:r-add" },
          { threadId: "update-bad", clientRequestId: "bot:settle:r-missing" },
        ]);

        const mainAgents = yield* fs.readFileString(
          path.join(stateDir, "bots", "main", "workspace", "AGENTS.md"),
        );
        expect(mainAgents).not.toContain(studyDir);

        expect(sent).toHaveLength(2);
        expect(sent[0]).toMatchObject({
          clientRequestId: "bot:working-folders:r-add",
          text: `Working folders updated (projectId p1). Working folders: ${studyDir}.`,
          notification: { outcome: "completed", detail: BOT_WAKE_NOTIFICATION_DETAIL },
        });
        expect(sent[1]).toMatchObject({
          clientRequestId: "bot:working-folders:r-missing",
          notification: { outcome: "failed", detail: BOT_WAKE_NOTIFICATION_DETAIL },
        });
        expect(sent[1]?.text).toContain("is not an existing folder on this machine");
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "delivers long and fallback receipts without settling user work and ignores direct user turns",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });

        const longOutcome = `Summary:\n${"A".repeat(320)}`;
        const longReceipt = {
          status: "done",
          outcome: longOutcome,
          artifacts: [
            "D:\\repos\\t3codebot\\.t3\\bots\\sub\\workspace\\outputs\\weekly-2026-11-23.md",
            "/tmp/notes/second.md",
            "src/a.ts",
            "src/b.ts",
          ],
        };
        const resultsByThread = new Map<string, BotHostThreadRunResult>([
          [
            "report",
            {
              threadId: "report",
              runId: "r-report",
              isLatestRun: true,
              status: "completed",
              createdBy: "agent",
              outputSchema: { type: "object" },
              assistantText: "Full weekly report...",
              output: longReceipt,
            },
          ],
          [
            "forgot-receipt",
            {
              threadId: "forgot-receipt",
              runId: "r-forgot",
              isLatestRun: true,
              status: "completed",
              createdBy: "agent",
              outputSchema: { type: "object" },
              assistantText: "Finished checking upstream PRs without calling submit output.",
              output: null,
            },
          ],
          [
            "crashed",
            {
              threadId: "crashed",
              runId: "r-crashed",
              isLatestRun: true,
              status: "failed",
              createdBy: "agent",
              assistantText: "Rate limit exceeded.",
              output: null,
            },
          ],
          [
            "english-practice",
            {
              threadId: "english-practice",
              runId: "r-user-turn",
              isLatestRun: true,
              status: "completed",
              createdBy: "user",
              outputSchema: { type: "object" },
              assistantText: "Great pronunciation! Try the next sentence.",
              output: { status: "done", outcome: "Direct answer", artifacts: [] },
            },
          ],
        ]);

        const eventsOrder: Array<string> = [];
        const sent: Array<BotHostSendMessageInput> = [];
        const orchestration: BotHostOrchestrationShape = {
          isThreadBusy: () => Effect.succeed(false),
          readOpenSessions: () => Effect.succeed([]),
          readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
          ensureProject: () => Effect.die("unused"),
          syncProjectFolders: () => Effect.void,
          updateProjectTitle: () => Effect.void,
          getThread: (threadId) => Effect.succeed({ threadId, projectId: "p1", title: threadId }),
          launchThread: () => Effect.die("unused"),
          sendMessage: (input) =>
            Effect.sync(() => {
              eventsOrder.push(`send:${input.clientRequestId}`);
              sent.push(input);
              return { threadId: input.threadId, messageId: "m", sequence: sent.length };
            }),
          settleThread: (input) =>
            Effect.gen(function* () {
              eventsOrder.push(`settle:${input.threadId}`);
              return yield* new BotHostError({
                operation: "settleThread",
                detail: "simulated settle failure",
              });
            }),
          readRunResult: (threadId) => Effect.succeed(resultsByThread.get(threadId) ?? null),
          findSilentRuns: () => Effect.succeed([]),
          interruptRun: () => Effect.void,
          readThreadMessages: () => Effect.succeed(null),
          readDeliveryMemoryContext: () => Effect.succeed(null),
          subscribeThreadEvents: () =>
            Stream.fromIterable([
              output("report", "r-report", longReceipt),
              { type: "run_status", threadId: "report", runId: "r-report", status: "completed" },
              {
                type: "run_status",
                threadId: "forgot-receipt",
                runId: "r-forgot",
                status: "completed",
              },
              { type: "run_status", threadId: "crashed", runId: "r-crashed", status: "failed" },
              output("english-practice", "r-user-turn", {
                status: "done",
                outcome: "Direct answer",
                artifacts: [],
              }),
              {
                type: "run_status",
                threadId: "english-practice",
                runId: "r-user-turn",
                status: "completed",
              },
            ]),
        };

        yield* Fiber.join(yield* startBotEventSyncWorker({ stateDir, store, orchestration }));

        expect(eventsOrder).toEqual([
          "send:bot:receipt:r-report",
          "send:bot:receipt:r-forgot",
          "send:bot:retry:r-crashed",
        ]);

        expect(sent).toHaveLength(3);
        expect(sent[0]?.text).toContain("…");
        expect(sent[0]?.text).toContain(
          "Artifacts: [weekly-2026-11-23.md](<file:///D:/repos/t3codebot/.t3/bots/sub/workspace/outputs/weekly-2026-11-23.md>), [second.md](<file:///tmp/notes/second.md>), src/a.ts (+1 more)",
        );
        // Fallback completed run wakes Home without auto-settling.
        expect(sent[1]?.text).toBe(
          withHomeReceiptReply(
            "Session finished (done): [forgot-receipt](t3-thread://v1/forgot-receipt)\nFinished checking upstream PRs without calling submit output.",
          ),
        );
        expect(sent[2]).toMatchObject({ threadId: "crashed", text: BOT_SESSION_RETRY_TEXT });
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});

describe("skill review feed", () => {
  it.effect("counts foreground runs and settles only the bot’s own completed dream", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const settled: string[] = [];
      const orchestration: BotHostOrchestrationShape = {
        isThreadBusy: () => Effect.succeed(false),
        readOpenSessions: () => Effect.succeed([]),
        readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
        ensureProject: () => Effect.die("unused"),
        syncProjectFolders: () => Effect.void,
        updateProjectTitle: () => Effect.void,
        getThread: (threadId) =>
          Effect.succeed({
            threadId,
            projectId: "p1",
            title: threadId.startsWith("dream") ? "Dream: memory" : "Chat",
            createdByServer: threadId !== "dream-user-named",
          }),
        launchThread: () => Effect.die("unused"),
        sendMessage: () => Effect.die("unused"),
        settleThread: ({ threadId }) =>
          Effect.sync(() => {
            settled.push(threadId);
          }),
        readRunResult: (threadId, runId) =>
          Effect.succeed(
            threadId.startsWith("dream")
              ? {
                  threadId,
                  runId,
                  status: "completed",
                  isLatestRun: threadId !== "dream-old",
                  createdBy: threadId === "dream-reopened" ? ("user" as const) : ("agent" as const),
                  assistantText: null,
                  output: null,
                }
              : null,
          ),
        findSilentRuns: () => Effect.succeed([]),
        interruptRun: () => Effect.void,
        readThreadMessages: () => Effect.succeed(null),
        readDeliveryMemoryContext: () => Effect.succeed(null),
        subscribeThreadEvents: () => Stream.empty,
      };
      const counted: Array<readonly [string, string]> = [];
      const review = {
        noteRunCompleted: (botId: string, threadId: string) =>
          Effect.sync(() => {
            counted.push([botId, threadId]);
          }),
        handleThreadEvent: () => Effect.void,
        idle: Effect.void,
        reviewNow: () => Effect.succeed({ queued: 0 }),
      };
      const completed = (threadId: string): BotHostThreadLifecycleEvent => ({
        type: "run_status",
        threadId,
        runId: `run-${threadId}`,
        status: "completed",
      });
      const deps = { stateDir, store, orchestration };
      yield* applyThreadLifecycleEvent(deps, completed("home"), review);
      yield* applyThreadLifecycleEvent(deps, completed("session"), review);
      for (const threadId of ["dream-user-named", "dream-old", "dream-reopened", "dream-current"]) {
        yield* applyThreadLifecycleEvent(deps, completed(threadId), review);
      }
      expect(settled).toEqual(["dream-current"]);
      expect(counted).toEqual([
        ["main", "home"],
        ["main", "session"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
