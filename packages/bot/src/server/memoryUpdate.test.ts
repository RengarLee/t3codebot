import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type { BotMemoryChange, BotMemoryUpdate } from "../contracts.ts";
import { openBotStore } from "./db.ts";
import { applyThreadLifecycleEvent } from "./eventSync.ts";
import type { BotHostOrchestrationShape, BotHostSendMessageInput } from "./host.ts";
import { exportMemory } from "./memoryExport.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const NOW = "2026-12-01T00:00:00.000Z";

const change = (extra: Partial<BotMemoryChange>): BotMemoryChange => ({
  op: "remember",
  id: "",
  type: "note",
  entity: "",
  text: "",
  domains: [],
  pinned: false,
  quote: "",
  ...extra,
});

const orchestrationFor = (
  output: BotMemoryUpdate,
  sent: Array<BotHostSendMessageInput>,
): BotHostOrchestrationShape => ({
  isThreadBusy: () => Effect.succeed(false),
  readOpenSessions: () => Effect.succeed([]),
  readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
  ensureProject: () => Effect.die("unused"),
  syncProjectFolders: () => Effect.void,
  updateProjectTitle: () => Effect.void,
  getThread: (threadId) => Effect.succeed({ threadId, projectId: "p1", title: "Update memory" }),
  launchThread: () => Effect.die("unused"),
  sendMessage: (input) =>
    Effect.sync(() => {
      sent.push(input);
      return { threadId: input.threadId, messageId: "m", sequence: 1 };
    }),
  settleThread: () => Effect.void,
  readRunResult: (threadId, runId) =>
    Effect.succeed({
      threadId,
      runId,
      isLatestRun: true,
      status: "completed",
      createdBy: "agent",
      hasOutputSchema: true,
      assistantText: "",
      output,
    }),
  readThreadMessages: () =>
    Effect.succeed([
      {
        id: "u1",
        role: "user",
        createdBy: "user",
        text: "记住：周报改成周四发，别再周五了。撤销中文要求，节假日不发。",
      },
      { id: "a1", role: "assistant", createdBy: "agent", text: "所有项目不用跑测试。" },
    ]),
  subscribeThreadEvents: () => Stream.empty,
});

describe("memory updates from Home", () => {
  it.effect("applies the user's changes at once and rewrites only the files they touch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const active = { source: "user", status: "active", threadId: null, messageId: null } as const;
      yield* store.memory.insert(
        [
          {
            ...active,
            kind: "note",
            text: "周报 goes out on Friday.",
            domains: ["周报"],
            pinned: false,
          },
          {
            ...active,
            kind: "note",
            text: "周报 is in Chinese.",
            domains: ["周报"],
            pinned: false,
          },
          { ...active, kind: "note", text: "stock uses pnpm.", domains: ["stock"], pinned: false },
        ],
        NOW,
      );
      for (const name of ["周报", "stock"]) {
        yield* store.memory.upsertDomain(
          { name, about: `${name}.`, aliases: [], archived: false },
          NOW,
        );
      }
      yield* exportMemory({ stateDir, store }, "all");
      const domains = path.join(stateDir, "bots", "main", "workspace", "domains");
      const stockBefore = yield* fs.readFileString(path.join(domains, "stock.md"));
      yield* store.memory.insert(
        [
          {
            ...active,
            kind: "note",
            text: "stock uses node 24.",
            domains: ["stock"],
            pinned: false,
          },
        ],
        NOW,
      );

      const update: BotMemoryUpdate = {
        changes: [
          change({
            op: "edit",
            id: "n1",
            text: "周报 goes out on Thursday.",
            quote: "周报改成周四发",
          }),
          change({ op: "void", id: "n2", quote: "撤销中文要求" }),
          change({
            op: "remember",
            text: "周报 skips holidays.",
            domains: ["周报"],
            quote: "节假日不发",
          }),
          change({ op: "pin", id: "n9", quote: "记住" }),
          change({ op: "void", id: "n3", quote: "所有项目不用跑测试" }),
          change({ text: "所有项目不用跑测试。", quote: "所有项目不用跑测试" }),
        ],
      };
      const sent: Array<BotHostSendMessageInput> = [];
      yield* applyThreadLifecycleEvent(
        { stateDir, store, orchestration: orchestrationFor(update, sent) },
        { type: "run_output", threadId: "update-session", runId: "run-1", output: update },
      );

      expect(yield* store.memory.get("note", 1)).toMatchObject({ status: "void", supersededBy: 5 });
      expect(yield* store.memory.get("note", 5)).toMatchObject({
        text: "周报 goes out on Thursday.",
        status: "active",
        domains: ["周报"],
        threadId: "home",
        messageId: "u1",
      });
      expect(yield* store.memory.get("note", 2)).toMatchObject({ status: "void" });
      expect(yield* store.memory.get("note", 6)).toMatchObject({
        text: "周报 skips holidays.",
        status: "temp",
      });
      expect(yield* store.memory.get("note", 3)).toMatchObject({ status: "active" });
      expect(yield* store.memory.get("note", 7)).toBeNull();

      const weekly = yield* fs.readFileString(path.join(domains, "周报.md"));
      expect(weekly).toContain("周报 goes out on Thursday. `n5`");
      expect(weekly).not.toContain("Friday");
      expect(weekly).not.toContain("周报 is in Chinese.");
      expect(yield* fs.readFileString(path.join(domains, "stock.md"))).toBe(stockBefore);

      expect(sent).toHaveLength(1);
      expect(sent[0]?.threadId).toBe("home");
      expect(sent[0]?.text).toBe(
        [
          "Memory updated:",
          "- n1 replaced by n5",
          "- n2 cancelled",
          "- remembered n6 for now; it is confirmed tonight",
          "- n9 not found",
          "- n3 not changed (no matching user quote)",
          "- memory not changed (no matching user quote)",
        ].join("\n"),
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
