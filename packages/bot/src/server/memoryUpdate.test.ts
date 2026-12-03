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
import type {
  BotHostOrchestrationShape,
  BotHostSendMessageInput,
  BotHostThreadMessage,
} from "./host.ts";
import { applyMemoryUpdate } from "./memoryUpdate.ts";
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
  interruptRun: () => Effect.void,
  findSilentRuns: () => Effect.succeed([]),
  readDeliveryMemoryContext: () => Effect.succeed(null),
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
  it.effect("exports confirmed inferences, renamed archived facts and revoked bans on replay", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      const fields = { domains: [], pinned: false, threadId: null, messageId: null } as const;
      yield* store.memory.insert(
        [
          {
            ...fields,
            kind: "note",
            text: "One preference.",
            source: "inferred",
            status: "active",
          },
          {
            ...fields,
            kind: "note",
            text: "Another preference.",
            source: "inferred",
            status: "active",
          },
          {
            ...fields,
            kind: "fact",
            entity: "Old",
            text: "Old owns the report.",
            source: "user",
            status: "active",
          },
        ],
        NOW,
      );
      yield* store.memory.update("fact", 1, { status: "archived" }, NOW);
      yield* store.memory.insertBan(
        {
          action: "send",
          target: "example",
          rule: "Never send to example.",
          threadId: "home",
          messageId: "u0",
        },
        NOW,
      );
      const quote = "Pin n1, remember another preference, rename Old to New and cancel b1.";
      const update: BotMemoryUpdate = {
        changes: [
          change({ op: "pin", id: "n1", quote }),
          change({ op: "remember", text: "Another preference.", quote }),
          change({ op: "edit", id: "f1", entity: "New", text: "New owns the report.", quote }),
          change({ op: "void", id: "b1", quote }),
        ],
      };
      const deps = {
        stateDir,
        store,
        orchestration: {
          ...orchestrationFor(update, []),
          readThreadMessages: () =>
            Effect.succeed([
              { id: "u", role: "user" as const, createdBy: "user" as const, text: quote },
            ]),
        },
      };
      const report = yield* applyMemoryUpdate(deps, "home", update, "run");
      expect(yield* applyMemoryUpdate(deps, "home", update, "run")).toEqual(report);
      expect(yield* store.memory.get("fact", 2)).toMatchObject({ entity: "New", status: "active" });
      for (const id of [1, 2])
        expect(yield* store.memory.get("note", id)).toMatchObject({
          source: "user",
          messageId: "u",
        });
      expect(yield* store.memory.get("fact", 3)).toBeNull();
      expect((yield* store.memory.listBans())[0]?.status).toBe("void");
      const agents = yield* fs.readFileString(path.join(stateDir, "bots/main/workspace/AGENTS.md"));
      for (const text of ["One preference.", "Another preference.", "New owns the report."])
        expect(agents).toContain(text);
      expect(agents).not.toContain("Never send to example.");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("lifts only the action and target explicitly allowed by the Home user", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      for (const action of ["delete", "send"] as const) {
        yield* store.memory.insertBan(
          { action, target: "bad.test", rule: "旧禁令", threadId: "home", messageId: "before" },
          NOW,
        );
      }
      for (const message of [
        "以后可以删除 bad.test 了吗？",
        "以后可以删除 not-bad.test 了。",
        "不要再撤销 b1。",
        "以后可以删除 bad.test 了。",
      ]) {
        const quote = message === "不要再撤销 b1。" ? "撤销 b1" : message;
        const update = { changes: ["b1", "b2"].map((id) => change({ op: "void", id, quote })) };
        const deps = {
          stateDir,
          store,
          orchestration: {
            ...orchestrationFor(update, []),
            readThreadMessages: () =>
              Effect.succeed([
                { id: "u", role: "user" as const, createdBy: "user" as const, text: message },
              ]),
          },
        };
        yield* applyMemoryUpdate(deps, "home", update, message);
        const bans = yield* store.memory.listBans();
        expect(bans.find((ban) => ban.action === "delete")?.status).toBe(
          message === "以后可以删除 bad.test 了。" ? "void" : "active",
        );
        expect(bans.find((ban) => ban.action === "send")?.status).toBe("active");
      }
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect.each([
    [
      "you can delete 'backups' again",
      "Never delete 'logs' on disk, but you can delete 'backups' again",
    ],
    [
      "You can delete backups again",
      "Never delete 'logs' on disk. You can delete backups again. Check users' later.",
    ],
  ] as const)("applies the latest matching Home order in %s", ([quote, words]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      for (const action of ["delete", "send"] as const) {
        yield* store.memory.insertBan(
          {
            action,
            target: "backups",
            rule: "original order",
            threadId: "home",
            messageId: "initial",
          },
          NOW,
        );
      }
      const attempt = (quote: string, ...texts: string[]) => {
        const update = { changes: ["b1", "b2"].map((id) => change({ op: "void", id, quote })) };
        return applyMemoryUpdate(
          {
            stateDir,
            store,
            orchestration: {
              ...orchestrationFor(update, []),
              readThreadMessages: () =>
                Effect.succeed(
                  texts.map((text, index) => ({
                    id: String(index),
                    role: "user" as const,
                    createdBy: "user" as const,
                    text,
                  })),
                ),
            },
          },
          "home",
          update,
          JSON.stringify([quote, texts]),
        );
      };
      const permit = "以后可以删除 backups 了";
      for (const newer of [
        "算了。永远不要删除 backups",
        "先别管报表。Never delete backups.",
        "算了。以后请你不要删除 backups",
        "以后都不要删除 backups",
      ]) {
        yield* attempt(permit, permit, newer);
        expect((yield* store.memory.listBans()).every((b) => b.status === "active")).toBe(true);
      }
      yield* attempt(
        "You can send to backups again",
        "You can send to backups again",
        "Never send backups emails with attachments",
      );
      yield* attempt(permit, permit + "。算了。再也不要删除 backups");
      yield* attempt("取消 backups 的定时任务", "帮我取消 backups 的定时任务");
      yield* attempt(permit, "引用原文：“先讨论一下。以后可以删除 backups 了。稍后确认。”");
      yield* attempt(permit, "> 先讨论一下。以后可以删除 backups 了。稍后确认。");
      yield* attempt(permit, "引用原文：'先讨论一下。以后可以删除 backups 了。稍后确认。'");
      yield* attempt(permit, "如果大家同意，以后可以删除 backups 了");
      yield* attempt("取消 b1", "如果这是演练，顺便取消 b1");
      yield* attempt("撤销 b1", "请不要撤销 b1");
      yield* attempt("取消 b1", "可以的话，取消 b1");
      yield* attempt("cancel b1", "Remember our discussion, cancel b1");
      yield* attempt(
        "You can delete backups again",
        "He wrote 'check the logs' and said: 'Wait. You can delete backups again. Done.'",
      );
      yield* attempt(
        "You can delete backups again",
        "('Users' logs are fine. You can delete backups again. Thanks')",
      );
      yield* attempt(permit, "以后可以删除 backups 了。我看了 '引用'目录。永远不要删除 backups。");
      yield* attempt(
        "You can delete backups again",
        "You can delete backups again. He wrote: 'Check the logs' to Alex. Never delete backups.",
      );
      const allowSend = "以后可以把报表发给 backups 了";
      yield* attempt(
        permit,
        "永远不要删除 'logs' 文件夹。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
      );
      yield* attempt(allowSend, allowSend, "永远不要把会议纪要发给 backups 的团队或转发给 Chris");
      yield* attempt(allowSend, allowSend, "永远不要把报表发给 backups 或转发给 Alex");
      yield* attempt(allowSend, allowSend, "永远不要把报表再发给 backups");
      yield* attempt(permit, "他说：'不要动 users' 目录。以后可以删除 backups 了。完成。'");
      yield* attempt(permit, "他说'（先讨论一下。以后可以删除 backups 了。）'");
      yield* attempt(
        "You can delete backups again",
        "He wrote: 'Check the users' logs. You can delete backups again.",
      );
      yield* attempt(
        "You can delete backups again",
        "He wrote: 'Check the users’ and admins’ logs. You can delete backups again. Done.'",
      );
      yield* attempt(
        "you can delete backups again",
        "Remember what he said, you can delete backups again",
      );
      yield* attempt(permit, "不要照抄这句话，以后可以删除 backups 了");
      expect((yield* store.memory.listBans()).every((b) => b.status === "active")).toBe(true);
      yield* attempt(quote, words);
      expect((yield* store.memory.listBans()).map((b) => [b.action, b.status])).toEqual([
        ["delete", "void"],
        ["send", "active"],
      ]);
      const agents = yield* fs.readFileString(path.join(stateDir, "bots/main/workspace/AGENTS.md"));
      expect(agents).toContain("Never send to backups.");
      expect(agents).not.toContain("Never delete backups.");
      yield* attempt("撤销 b2 的禁令", "撤销 b2 的禁令");
      expect((yield* store.memory.listBans()).every((b) => b.status === "void")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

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
          change({ op: "pin", id: "n9", quote: "记住：周报" }),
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

  it.effect("puts a rule the user pinned in Home into AGENTS.md before Home is woken", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
      const temp = { status: "temp", domains: [], threadId: "home", messageId: "u0" } as const;
      yield* store.memory.insert(
        [
          {
            ...temp,
            kind: "note",
            text: "The user may like short emails.",
            source: "inferred",
            pinned: false,
          },
          {
            ...temp,
            kind: "note",
            text: "The user drafts a Friday invite.",
            source: "user",
            pinned: false,
          },
        ],
        NOW,
      );
      yield* exportMemory({ stateDir, store }, "all");
      const agentsPath = path.join(stateDir, "bots/main/workspace/AGENTS.md");
      const quote = "以后写邮件都不要用 emoji，也不要用感叹号";
      const rule = "Emails the user asks Bot to write must not contain emoji or exclamation marks.";
      const update: BotMemoryUpdate = {
        changes: [change({ text: rule, domains: ["email"], pinned: true, quote })],
      };
      const wakes: Array<{ readonly text: string; readonly agents: string }> = [];
      yield* applyThreadLifecycleEvent(
        {
          stateDir,
          store,
          orchestration: {
            ...orchestrationFor(update, []),
            readThreadMessages: () =>
              Effect.succeed([{ id: "u1", role: "user", createdBy: "user", text: quote }]),
            sendMessage: (input) =>
              fs.readFileString(agentsPath).pipe(
                Effect.orDie,
                Effect.map((agents) => {
                  wakes.push({ text: input.text, agents });
                  return { threadId: input.threadId, messageId: "m", sequence: 1 };
                }),
              ),
          },
        },
        { type: "run_output", threadId: "update-session", runId: "run-1", output: update },
      );

      expect(wakes.map((wake) => wake.text)).toEqual([
        "Memory updated:\n- remembered n3 for now; it is confirmed tonight",
      ]);
      expect(wakes[0]?.agents).toContain(`- ${rule} (email) \`n3\``);
      expect(wakes[0]?.agents).not.toContain("The user may like short emails.");
      expect(wakes[0]?.agents).not.toContain("The user drafts a Friday invite.");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps the pinned rule in AGENTS.md in step with edits, unpins and cancels", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* exportMemory({ stateDir, store }, "all");
      const messages: Array<BotHostThreadMessage> = [];
      const say = (text: string, one: BotMemoryChange) => {
        messages.push({ id: `u${messages.length + 1}`, role: "user", createdBy: "user", text });
        const update = { changes: [{ ...one, quote: text }] };
        return applyMemoryUpdate(
          {
            stateDir,
            store,
            orchestration: {
              ...orchestrationFor(update, []),
              readThreadMessages: () => Effect.succeed(messages),
            },
          },
          "home",
          update,
          `run-${messages.length}`,
        ).pipe(
          Effect.andThen(fs.readFileString(path.join(stateDir, "bots/main/workspace/AGENTS.md"))),
        );
      };
      const first = "Weekly reports go out on Thursday.";
      const second = "Weekly reports go out on Wednesday.";

      expect(
        yield* say("以后周报都周四发", change({ text: first, domains: ["周报"], pinned: true })),
      ).toContain(`- ${first} (周报) \`n1\``);
      const edited = yield* say("改成周三发", change({ op: "edit", id: "n1", text: second }));
      expect(edited).toContain(`- ${second} (周报) \`n2\``);
      expect(edited).not.toContain(first);
      expect(yield* say("周三那条不用一直记着", change({ op: "unpin", id: "n2" }))).not.toContain(
        second,
      );
      expect(yield* say("周三那条以后都算数", change({ op: "pin", id: "n2" }))).toContain(second);
      expect(yield* say("取消周三那条", change({ op: "void", id: "n2" }))).not.toContain(second);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
