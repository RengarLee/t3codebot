import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type { BotHandbackMemory } from "../contracts.ts";
import { runMemoryCommand } from "./memoryCommands.ts";
import { openBotStore } from "./db.ts";
import { applyThreadLifecycleEvent } from "./eventSync.ts";
import {
  findQuotedMessage,
  ingestMemoryItems,
  ingestHandback,
  readOriginalTurn,
  toTempItem,
} from "./handback.ts";
import type { BotHostOrchestrationShape, BotHostThreadMessage } from "./host.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const NOW = "2026-12-01T00:00:00.000Z";

const item = (extra: Partial<BotHandbackMemory> = {}): BotHandbackMemory => ({
  type: "note",
  entity: "",
  text: "Stock reports go out on Friday.",
  domains: ["stock"],
  source: "user",
  pinned: false,
  quote: "",
  ...extra,
});

const MESSAGES: ReadonlyArray<BotHostThreadMessage> = [
  { id: "d1", role: "user", createdBy: "agent", text: "[Bot session] Send the stock report." },
  { id: "a1", role: "assistant", createdBy: "agent", text: "Sent.  老王 said the B 库 moved." },
  { id: "u2", role: "user", createdBy: "user", text: "以后周报都周五发。" },
  { id: "a2", role: "assistant", createdBy: "agent", text: "好的。" },
];

const fakeOrchestration = (receipt: unknown): BotHostOrchestrationShape => ({
  isThreadBusy: () => Effect.succeed(false),
  readOpenSessions: () => Effect.succeed([]),
  readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
  ensureProject: () => Effect.die("unused"),
  syncProjectFolders: () => Effect.void,
  updateProjectTitle: () => Effect.void,
  getThread: (threadId) => Effect.succeed({ threadId, projectId: "p1", title: "Stock report" }),
  launchThread: () => Effect.die("unused"),
  sendMessage: (input) => Effect.succeed({ threadId: input.threadId, messageId: "m", sequence: 1 }),
  settleThread: () => Effect.void,
  readRunResult: (threadId, runId) =>
    Effect.succeed({
      threadId,
      runId,
      isLatestRun: true,
      status: "completed",
      createdBy: "agent",
      outputSchema: { type: "object" },
      assistantText: "",
      output: receipt,
    }),
  findSilentRuns: () => Effect.succeed([]),
  interruptRun: () => Effect.void,
  readDeliveryMemoryContext: () => Effect.succeed(null),
  readThreadMessages: (threadId) => Effect.succeed(threadId === "gone" ? null : MESSAGES),
  subscribeThreadEvents: () => Stream.empty,
});

describe("handback memories", () => {
  it("keeps only self-contained, safe items in the shape their type allows", () => {
    expect(toTempItem(item({ pinned: true }), "t", "m")).toEqual({
      kind: "note",
      text: "Stock reports go out on Friday.",
      domains: ["stock"],
      source: "user",
      status: "temp",
      pinned: true,
      threadId: "t",
      messageId: "m",
    });
    expect(toTempItem(item({ source: "inferred", pinned: true }), null, null)?.pinned).toBe(false);
    expect(toTempItem(item({ source: "external" }), null, null)).toBeNull();
    expect(
      toTempItem(item({ type: "fact", source: "external", entity: " 老王 " }), null, null),
    ).toMatchObject({ kind: "fact", entity: "老王", source: "external" });
    expect(toTempItem(item({ type: "fact", entity: "  " }), null, null)).toBeNull();
    expect(toTempItem(item({ text: "two\nlines" }), null, null)).toBeNull();
    expect(toTempItem(item({ text: "长".repeat(301) }), null, null)).toBeNull();
    expect(toTempItem(item({ text: "长".repeat(300) }), null, null)).not.toBeNull();
    expect(toTempItem(item({ text: "The API key: sk-abcdefghijklmnop" }), null, null)).toBeNull();
    expect(toTempItem(item({ domains: [" stock ", "stock", ""] }), null, null)?.domains).toEqual([
      "stock",
    ]);
  });

  it("finds the newest message holding the quote, whitespace aside", () => {
    expect(findQuotedMessage(MESSAGES, "老王 said the B 库")).toBe("a1");
    expect(findQuotedMessage(MESSAGES, "周五发")).toBe("u2");
    expect(findQuotedMessage(MESSAGES, "周")).toBeNull();
    expect(findQuotedMessage(MESSAGES, "")).toBeNull();
    expect(findQuotedMessage(MESSAGES, "never said")).toBeNull();
  });

  it.effect("records the Home user message only when its quote also appeared in the dispatch", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const store = yield* openBotStore(
        path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite"),
      );
      const orchestration: BotHostOrchestrationShape = {
        ...fakeOrchestration(null),
        readThreadMessages: (threadId) =>
          Effect.succeed(
            threadId === "home"
              ? [
                  {
                    id: "u",
                    role: "user",
                    createdBy: "user",
                    text: "Always use blue folders. Keep the other files.",
                  },
                ]
              : [
                  {
                    id: "d",
                    role: "user",
                    createdBy: "agent",
                    text: "User said: Always use blue folders.",
                  },
                ],
          ),
      };
      const rows = yield* ingestHandback(
        { store, orchestration },
        "work",
        {
          status: "done",
          outcome: "done",
          artifacts: [],
          memories: [
            item({ text: "Use blue folders.", quote: "Always use blue folders." }),
            item({ text: "A different instruction.", quote: "Keep the other files." }),
          ],
        },
        NOW,
        "home",
        "run",
      );
      expect(rows).toEqual([expect.objectContaining({ threadId: "home", messageId: "u" })]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("returns only referenced message pairs from the main Bot project", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const store = yield* openBotStore(
        path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite"),
      );
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const orchestration: BotHostOrchestrationShape = {
        ...fakeOrchestration(null),
        getThread: (threadId) =>
          Effect.succeed({
            threadId,
            projectId: threadId === "foreign" ? "other" : "p1",
            title: "",
          }),
      };
      for (const threadId of ["session", "foreign"]) {
        yield* ingestMemoryItems(
          { store, orchestration },
          threadId,
          [item({ text: threadId, quote: "以后周报都周五发" })],
          NOW,
        );
      }
      const source = (threadId: string, messageId: string) =>
        runMemoryCommand({ store, orchestration }, "source", { threadId, messageId });
      expect(yield* source("session", "u2")).toMatchObject({
        message: { id: "u2" },
        neighbor: { id: "a2" },
      });
      expect(yield* source("session", "a1")).toEqual({ message: null, neighbor: null });
      expect(yield* source("foreign", "u2")).toEqual({ message: null, neighbor: null });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("reads the original turn next to a remembered message", () =>
    Effect.gen(function* () {
      const orchestration = fakeOrchestration(null);
      expect(yield* readOriginalTurn(orchestration, "t", "u2")).toMatchObject({
        message: { id: "u2" },
        neighbor: { id: "a2" },
      });
      expect(yield* readOriginalTurn(orchestration, "t", "a1")).toMatchObject({
        message: { id: "a1" },
        neighbor: { id: "d1" },
      });
      expect(yield* readOriginalTurn(orchestration, "t", "nope")).toBeNull();
      expect(yield* readOriginalTurn(orchestration, "gone", "u2")).toBeNull();
    }),
  );

  it.effect("keeps reopened tickets current when an earlier run hands back memory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const newer = {
        status: "needs_decision" as const,
        outcome: "Awaiting approval",
        artifacts: [],
      };
      yield* store.upsertSessionReceipt("main", "work", newer, "new-run");
      const quote = "以前说过的偏好";
      const earlier = {
        status: "done",
        outcome: "Old result",
        artifacts: [],
        memories: [
          item({ text: "Confirmed earlier.", quote }),
          item({ text: "Only mentioned later.", quote: "新说的偏好" }),
          item({ text: "Home dispatched this.", quote: "周五发周报" }),
          item({ text: "Only dispatched later.", quote: "周三发简报" }),
        ],
      };
      const host = fakeOrchestration(earlier);
      const orchestration: BotHostOrchestrationShape = {
        ...host,
        readRunResult: (threadId, runId) =>
          host
            .readRunResult(threadId, runId)
            .pipe(Effect.map((run) => run && { ...run, isLatestRun: runId === "new-run" })),
        readThreadMessages: (threadId) =>
          Effect.succeed(
            threadId === "home"
              ? [
                  {
                    id: "home-user",
                    role: "user",
                    createdBy: "user",
                    text: "周五发周报。周三发简报。",
                  },
                ]
              : [
                  { id: "old-user", role: "user", createdBy: "user", text: quote },
                  {
                    id: "old-dispatch",
                    role: "user",
                    createdBy: "agent",
                    text: "按用户要求：周五发周报。",
                  },
                  {
                    id: "new-user",
                    role: "user",
                    createdBy: "user",
                    text: quote + "。新说的偏好。",
                  },
                  { id: "new-dispatch", role: "user", createdBy: "agent", text: "周三发简报。" },
                ],
          ),
        readDeliveryMemoryContext: () =>
          Effect.succeed({
            ordinal: 1,
            sources: [
              { ordinal: 1, messageId: "old-user" },
              {
                ordinal: 1,
                messageId: "home-user",
                dispatchMessageId: "old-dispatch",
              },
            ],
          }),
      };
      const deps = { stateDir, store, orchestration };
      const handback = (runId: string, output: unknown) =>
        applyThreadLifecycleEvent(deps, { type: "run_output", threadId: "work", runId, output });
      yield* handback("old-run", earlier);
      const saved = yield* store.memory.list("note", ["temp"], NOW);
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: "Confirmed earlier.",
            threadId: "work",
            messageId: "old-user",
          }),
          expect.objectContaining({
            text: "Home dispatched this.",
            threadId: "home",
            messageId: "home-user",
          }),
        ]),
      );
      yield* handback("old-external-run", { ...earlier, readOutsideContent: true });
      expect(yield* store.memory.readOutsideContent("work")).toBe(true);
      expect(yield* store.listSessionReceipts("main")).toEqual([
        expect.objectContaining({ runId: "new-run", outcome: newer.outcome }),
      ]);
      yield* handback("new-run", { ...earlier, readOutsideContent: false });
      expect(yield* store.memory.list("note", ["temp"], NOW)).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("stores a session's handback with the receipt and skips it after outside content", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const [known] = yield* store.memory.insert(
        [{ ...toTempItem(item({ text: "Known rule." }), null, null)!, status: "active" }],
        NOW,
      );
      const receipt = {
        status: "done",
        outcome: "Sent the stock report.",
        artifacts: [],
        memories: [
          item({
            text: "Weekly reports go out on Friday.",
            quote: "以后周报都周五发",
            pinned: true,
          }),
          item({ type: "fact", entity: "B 库", text: "The B 库 moved.", source: "inferred" }),
          item({ text: "Known rule." }),
        ],
        used: [`n${known?.id}`, "r1", "zz"],
        domains: ["stock"],
        skills: ["weekly-report"],
        readOutsideContent: false,
      };
      const deps = { stateDir, store, orchestration: fakeOrchestration(receipt) };
      yield* ingestMemoryItems(
        deps,
        "session",
        [
          item({
            text: "An assistant claim is not a user preference.",
            quote: "老王 said",
            pinned: true,
          }),
        ],
        NOW,
      );
      expect(yield* store.memory.list("note", ["temp"], NOW)).toEqual([]);
      yield* applyThreadLifecycleEvent(deps, {
        type: "run_output",
        threadId: "session",
        runId: "run-1",
        output: receipt,
      });

      yield* applyThreadLifecycleEvent(deps, {
        type: "run_output",
        threadId: "session",
        runId: "run-1",
        output: receipt,
      });
      expect(yield* store.memory.list("note", ["temp"], NOW)).toEqual([
        expect.objectContaining({
          text: "Weekly reports go out on Friday.",
          pinned: true,
          threadId: "session",
          messageId: "u2",
        }),
      ]);
      expect(yield* store.memory.list("fact", ["temp"], NOW)).toEqual([
        expect.objectContaining({ entity: "B 库", source: "inferred", messageId: null }),
      ]);
      expect((yield* store.memory.get("note", known?.id ?? 0))?.uses).toBe(1);
      expect(yield* store.memory.listReceiptTags()).toEqual([
        expect.objectContaining({
          threadId: "session",
          domains: ["stock"],
          skills: ["weekly-report"],
        }),
      ]);

      const outside = {
        ...receipt,
        memories: [item({ text: "Something a web page said." })],
        readOutsideContent: true,
      };
      yield* applyThreadLifecycleEvent(
        { ...deps, orchestration: fakeOrchestration(outside) },
        { type: "run_output", threadId: "session-2", runId: "run-2", output: outside },
      );
      expect((yield* store.memory.list("note", ["temp"], NOW)).map((row) => row.text)).toEqual([
        "Weekly reports go out on Friday.",
      ]);
      expect((yield* store.memory.get("note", known?.id ?? 0))?.uses).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
