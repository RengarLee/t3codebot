import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { BotDreamResult } from "../contracts.ts";
import { openBotStore } from "./db.ts";
import {
  DEFAULT_DREAM_POLICY,
  applyDreamResult,
  formatDreamReceipt,
  isDreamDue,
  makeDream,
  type DreamState,
} from "./dream.ts";
import { applyThreadLifecycleEvent } from "./eventSync.ts";
import type {
  BotHostLaunchThreadInput,
  BotHostOrchestrationShape,
  BotHostSendMessageInput,
  BotHostThreadMessage,
} from "./host.ts";
import { applyMemoryUpdate } from "./memoryUpdate.ts";
import type { NewMemoryItem } from "./memoryStore.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
// Effect's test clock starts at the epoch, so rows "created now" in these tests are from 1970.
const EPOCH = "1970-01-01T00:00:00.000Z";

const MESSAGES: ReadonlyArray<BotHostThreadMessage> = [
  { id: "u1", role: "user", createdBy: "user", text: "老王现在管财务了。以后周报都周四发。" },
  { id: "a1", role: "assistant", createdBy: "agent", text: "好的。" },
  { id: "u2", role: "user", createdBy: "user", text: "永远别删除 backups" },
];

interface Fake {
  readonly orchestration: BotHostOrchestrationShape;
  readonly launched: Array<BotHostLaunchThreadInput & { readonly threadId: string }>;
  readonly sent: Array<BotHostSendMessageInput>;
  readonly stopped: string[];
}

const fakeOrchestration = (): Fake => {
  const launched: Fake["launched"] = [];
  const sent: Fake["sent"] = [];
  const stopped: string[] = [];
  const titleOf = (threadId: string) =>
    launched.find((one) => one.threadId === threadId)?.title ?? "A session";
  return {
    launched,
    sent,
    stopped,
    orchestration: {
      isThreadBusy: () => Effect.succeed(false),
      readOpenSessions: () => Effect.succeed([]),
      readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
      ensureProject: () => Effect.die("unused"),
      syncProjectFolders: () => Effect.void,
      updateProjectTitle: () => Effect.void,
      getThread: (threadId) =>
        Effect.succeed({ threadId, projectId: "p1", title: titleOf(threadId) }),
      launchThread: (input) =>
        Effect.sync(() => {
          const threadId = `dream-${launched.length + 1}`;
          launched.push({ ...input, threadId });
          return { threadId, initialRunId: "r", projectId: input.projectId, resumed: false };
        }),
      sendMessage: (input) =>
        Effect.sync(() => {
          sent.push(input);
          return { threadId: input.threadId, messageId: "m", sequence: 1 };
        }),
      settleThread: () => Effect.void,
      interruptRun: (input) =>
        Effect.sync(() => {
          expect(input.runId).toBe("r");
          stopped.push(input.threadId);
        }),
      findSilentRuns: () => Effect.succeed([]),
      readDeliveryMemoryContext: () => Effect.succeed(null),
      readRunResult: () => Effect.succeed(null),
      readThreadMessages: () => Effect.succeed(MESSAGES),
      subscribeThreadEvents: () => Stream.empty,
    },
  };
};

const row = (item: {
  readonly text: string;
  readonly kind?: "fact" | "note";
  readonly entity?: string;
  readonly source?: "user" | "inferred" | "external";
  readonly status?: "temp" | "active";
  readonly domains?: ReadonlyArray<string>;
  readonly messageId?: string | null;
}): NewMemoryItem =>
  ({
    kind: "note",
    domains: [],
    source: "user",
    status: "temp",
    pinned: false,
    threadId: item.messageId == null ? null : "chat",
    messageId: null,
    ...item,
  }) as NewMemoryItem;

const decision = (
  extra: Partial<BotDreamResult["decisions"][number]>,
): BotDreamResult["decisions"][number] => ({
  id: "",
  action: "promote",
  text: "",
  entity: "",
  domains: [],
  pinned: false,
  supersedes: "",
  ...extra,
});

const emptyResult: BotDreamResult = {
  decisions: [],
  domains: [],
  bans: [],
  mergeDomains: [],
  questions: [],
  receipt: "",
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
  yield* store.upsertHome("main", { homeThreadId: "home", projectId: "p1" });
  const fake = fakeOrchestration();
  const read = (file: string) =>
    fs.readFileString(path.join(stateDir, "bots", "main", "workspace", file));
  return {
    stateDir,
    store,
    fake,
    read,
    deps: { stateDir, store, orchestration: fake.orchestration },
  };
});

describe("dream", () => {
  it("runs once a day while the user is away, sooner when temporary memories pile up", () => {
    const now = Date.parse("2026-12-02T03:00:00.000Z");
    const state: DreamState = {
      lastDreamAt: "2026-12-01T03:00:00.000Z",
      lastActivityAt: "2026-12-02T02:00:00.000Z",
      busy: false,
      inflight: false,
      tempCount: 3,
      newReceipts: 0,
    };
    expect(isDreamDue(state, now, DEFAULT_DREAM_POLICY)).toBe(true);
    expect(isDreamDue({ ...state, tempCount: 0 }, now, DEFAULT_DREAM_POLICY)).toBe(false);
    expect(isDreamDue({ ...state, busy: true }, now, DEFAULT_DREAM_POLICY)).toBe(false);
    expect(isDreamDue({ ...state, inflight: true }, now, DEFAULT_DREAM_POLICY)).toBe(false);
    expect(
      isDreamDue(
        { ...state, lastActivityAt: "2026-12-02T02:50:00.000Z" },
        now,
        DEFAULT_DREAM_POLICY,
      ),
    ).toBe(false);
    const recent = { ...state, lastDreamAt: "2026-12-02T01:00:00.000Z" };
    expect(isDreamDue(recent, now, DEFAULT_DREAM_POLICY)).toBe(false);
    expect(isDreamDue({ ...recent, tempCount: 40 }, now, DEFAULT_DREAM_POLICY)).toBe(true);
  });

  it.effect("promotes, supersedes and voids, but never lets a guess replace the user's words", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      yield* store.memory.insert(
        [
          row({
            kind: "fact",
            entity: "老王（后端）",
            text: "老王 owns the backend.",
            status: "active",
          }),
          row({ text: "周报 goes out on Friday.", status: "active", domains: ["周报"] }),
          row({ kind: "fact", entity: "老王", text: "老王 now owns finance.", messageId: "u1" }),
          row({ text: "周报 goes out on Thursday.", domains: ["周报"], messageId: "u1" }),
          row({ text: "周报 might prefer tables.", source: "inferred" }),
          row({ text: "Said hi." }),
          row({ text: "Unsure yet." }),
        ],
        EPOCH,
      );
      const result: BotDreamResult = {
        ...emptyResult,
        decisions: [
          decision({
            id: "f2",
            action: "supersede",
            supersedes: "f1",
            entity: "老王（财务）",
            text: "老王（财务） owns finance.",
          }),
          decision({ id: "n2", action: "supersede", supersedes: "n1", pinned: true }),
          decision({ id: "n3", action: "supersede", supersedes: "n2" }),
          decision({ id: "n4", action: "void" }),
          decision({ id: "n5", action: "keep" }),
        ],
        domains: [{ name: "周报", about: "The weekly report.", aliases: [], archived: false }],
        bans: [
          {
            action: "delete",
            target: "backups",
            rule: "永远别删除 backups",
            threadId: "chat",
            messageId: "u2",
          },
          { action: "send", target: "boss", rule: "made up", threadId: "chat", messageId: "a1" },
        ],
        receipt: "周报改到周四发了。",
      };
      const outcome = yield* applyDreamResult(deps, result, EPOCH, DEFAULT_DREAM_POLICY);

      expect(yield* store.memory.get("fact", 1)).toMatchObject({
        status: "active",
        entity: "老王（后端）",
      });
      expect(yield* store.memory.get("fact", 2)).toMatchObject({
        status: "active",
        entity: "老王（财务）",
        text: "老王（财务） owns finance.",
      });
      expect(yield* store.memory.get("note", 1)).toMatchObject({ status: "void", supersededBy: 2 });
      expect(yield* store.memory.get("note", 2)).toMatchObject({ status: "active", pinned: true });
      expect(yield* store.memory.get("note", 3)).toMatchObject({ status: "temp", pinned: false });
      expect((yield* store.memory.get("note", 2))?.status).toBe("active");
      expect(yield* store.memory.get("note", 4)).toMatchObject({ status: "void" });
      expect(yield* store.memory.get("note", 5)).toMatchObject({ status: "temp" });
      expect(outcome).toMatchObject({ promoted: 2, superseded: 1, voided: 1 });
      expect(outcome.questions).toEqual([
        '"老王 owns the backend." / "老王（财务） owns finance."?',
        '"周报 goes out on Thursday." / "周报 might prefer tables."?',
      ]);
      expect((yield* store.memory.listBans()).map((ban) => ban.target)).toEqual(["backups"]);
      expect(formatDreamReceipt(result, outcome)).toBe(
        [
          "Memory tidy-up:",
          "周报改到周四发了。",
          "- b1: 永远别删除 backups",
          '- "老王 owns the backend." / "老王（财务） owns finance."?',
          '- "周报 goes out on Thursday." / "周报 might prefer tables."?',
        ].join("\n"),
      );
      expect(
        formatDreamReceipt(emptyResult, { ...outcome, questions: [], addedBans: [] }),
      ).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("merges domain tags on facts, notes and receipts before archiving the old name", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      for (const name of ["old", "new"])
        yield* store.memory.upsertDomain({ name, about: "", aliases: [], archived: false }, EPOCH);
      yield* store.memory.insert(
        [
          row({
            kind: "fact",
            entity: "project",
            text: "Project facts.",
            status: "active",
            domains: ["old", "new"],
          }),
          row({ text: "Project notes.", status: "active", domains: ["old"] }),
        ],
        EPOCH,
      );
      yield* store.upsertSessionReceipt("main", "work", {
        status: "done",
        outcome: "done",
        artifacts: [],
        domains: ["old", "other"],
      });
      yield* applyDreamResult(
        deps,
        { ...emptyResult, mergeDomains: [{ from: "old", to: "new" }] },
        EPOCH,
        DEFAULT_DREAM_POLICY,
      );
      for (const kind of ["fact", "note"] as const)
        expect(yield* store.memory.get(kind, 1)).toMatchObject({
          status: "active",
          domains: ["new"],
        });
      expect((yield* store.memory.listReceiptTags())[0]?.domains).toEqual(["new", "other"]);
      expect((yield* store.memory.listDomains()).find((d) => d.name === "old")?.archived).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("requires a Bot-project prohibition, deduplicates it, and ignores legacy lifts", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      const ban = {
        action: "delete",
        target: "backups",
        rule: "永远别删除 backups",
        threadId: "chat",
        messageId: "u2",
      } as const;
      const result = {
        ...emptyResult,
        liftBans: ["b1"],
        bans: [
          ban,
          ban,
          { ...ban, threadId: "other", target: "bogus.test" },
          { ...ban, target: "elsewhere", rule: "老王现在管财务了。", messageId: "u1" },
        ],
      };
      const outcome = yield* applyDreamResult(deps, result, EPOCH, DEFAULT_DREAM_POLICY);
      expect((yield* store.memory.listBans()).map((b) => [b.target, b.status])).toEqual([
        ["backups", "active"],
      ]);
      expect(formatDreamReceipt(result, outcome)).toContain("backups");
      yield* store.memory.voidBan(1);
      yield* applyDreamResult(deps, result, EPOCH, DEFAULT_DREAM_POLICY);
      expect(yield* store.memory.listBans()).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("uses complete user directives for Chinese prohibitions", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      const said =
        "不要再打开 bad.test；千万不要把报表发给 Alex。任何时候都不要删 prod。不要打开 maybe.test？";
      const orchestration = {
        ...deps.orchestration,
        readThreadMessages: () =>
          Effect.succeed([
            { id: "u", role: "user" as const, createdBy: "user" as const, text: said },
          ]),
      };
      const source = { threadId: "chat", messageId: "u" };
      yield* applyDreamResult(
        { ...deps, orchestration },
        {
          ...emptyResult,
          bans: [
            { ...source, rule: "不要再打开 bad.test", action: "open_url", target: "bad.test" },
            { ...source, rule: "千万不要把报表发给 Alex", action: "send", target: "Alex" },
            { ...source, rule: "任何时候都不要删 prod", action: "delete", target: "prod" },
            { ...source, rule: "不要再打开 bad.test", action: "open_url", target: "ad.test" },
            { ...source, rule: "不要打开 maybe.test？", action: "open_url", target: "maybe.test" },
          ],
        },
        EPOCH,
        DEFAULT_DREAM_POLICY,
      );
      expect((yield* store.memory.listBans()).map((ban) => ban.target).sort()).toEqual([
        "Alex",
        "prod",
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "cannot resurrect a website ban or a nonwebsite ban lifted before the first tidy-up",
    () =>
      Effect.gen(function* () {
        const { store, deps } = yield* setup;
        const earlier = "2026-01-01T00:00:00.000Z";
        const later = "2026-01-02T00:00:00.000Z";
        const reban = "2026-01-03T00:00:00.000Z";
        const proposals = {
          ...emptyResult,
          bans: [
            {
              threadId: "home",
              messageId: "site",
              action: "open_url" as const,
              target: "bad.test",
              rule: "Never open bad.test",
            },
            {
              threadId: "chat",
              messageId: "delete",
              action: "delete" as const,
              target: "prod",
              rule: "永远不要删 prod",
            },
          ],
        };
        const run = (date: string) =>
          applyDreamResult(
            {
              ...deps,
              orchestration: {
                ...deps.orchestration,
                readThreadMessages: (threadId) =>
                  Effect.succeed(
                    threadId === "home"
                      ? [
                          {
                            id: "site",
                            role: "user",
                            createdBy: "user",
                            text: "Never open bad.test",
                            createdAt: earlier,
                          },
                          {
                            id: "lift",
                            role: "user",
                            createdBy: "user",
                            text: "unblock bad.test",
                            createdAt: later,
                          },
                          {
                            id: "permit",
                            role: "user",
                            createdBy: "user",
                            text: "以后可以删除 prod 了。",
                            createdAt: later,
                          },
                        ]
                      : [
                          {
                            id: "delete",
                            role: "user",
                            createdBy: "user",
                            text: "永远不要删 prod",
                            createdAt: date,
                          },
                        ],
                  ),
              },
            },
            proposals,
            EPOCH,
            DEFAULT_DREAM_POLICY,
          );
        yield* run(earlier);
        expect(yield* store.memory.listBans()).toEqual([]);
        yield* run(reban);
        expect(yield* store.memory.listBans()).toMatchObject([
          { action: "delete", target: "prod", status: "active" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps the latest Home order and its original message through nightly retries", () =>
    Effect.gen(function* () {
      const { deps, store } = yield* setup;
      const source = {
        threadId: "home",
        messageId: "old",
        action: "pay" as const,
        target: "vendor",
        rule: "Never pay vendor",
      };
      const messages = [
        { id: "old", text: source.rule },
        { id: "allowed", text: "You can pay vendor again" },
        { id: "renewed", text: "Wait. Never pay vendor with credit card." },
      ];
      const run = () =>
        applyDreamResult(
          {
            ...deps,
            orchestration: {
              ...deps.orchestration,
              readThreadMessages: () =>
                Effect.succeed(
                  messages.map((m) => ({
                    ...m,
                    role: "user" as const,
                    createdBy: "user" as const,
                  })),
                ),
            },
          },
          { ...emptyResult, bans: [source] },
          EPOCH,
          DEFAULT_DREAM_POLICY,
        );
      yield* run();
      expect(yield* store.memory.listBans()).toMatchObject([
        {
          id: 1,
          status: "active",
          threadId: "home",
          messageId: "renewed",
          rule: "Never pay vendor with credit card",
        },
      ]);
      yield* store.memory.voidBan(1);
      yield* run();
      expect(yield* store.memory.listBans()).toMatchObject([{ id: 1, status: "void" }]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect.each(["older ledger", "Home update"])(
    "keeps a numbered Home revocation through retries (%s)",
    (version) =>
      Effect.gen(function* () {
        const { deps, store } = yield* setup;
        const ban = {
          action: "pay" as const,
          target: "vendor",
          rule: "Never pay vendor",
          threadId: "chat",
          messageId: "c1",
        };
        const message = (id: string, text: string, day: number) => ({
          id,
          text,
          role: "user" as const,
          createdBy: "user" as const,
          createdAt: DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(EPOCH), { days: day })),
        });
        const original = message("c1", ban.rule, 0);
        const home = [message("if", "可以的话，以后可以付款给 vendor 了", 1)];
        const context = {
          ...deps,
          orchestration: {
            ...deps.orchestration,
            readThreadMessages: (id: string) => Effect.succeed(id === "home" ? home : [original]),
          },
        };
        const tidy = () =>
          applyDreamResult(context, { ...emptyResult, bans: [ban] }, EPOCH, DEFAULT_DREAM_POLICY);
        yield* tidy();
        expect(yield* store.memory.listBans()).toMatchObject([
          { id: 1, status: "active", messageId: "c1" },
        ]);
        home.push(
          message("old-permission", "You can pay vendor again", 1),
          message("repeat", "Never pay vendor with credit card", 2),
        );
        const quote = "撤销 b1 的禁令";
        home.push(message("cancel", quote, 3));
        const changes = [
          {
            op: "void" as const,
            id: "b1",
            type: "note" as const,
            quote,
            text: "",
            entity: "",
            domains: [],
            pinned: false,
          },
        ];
        if (version === "older ledger") {
          yield* store.memory.voidBan(1);
        } else {
          expect(yield* applyMemoryUpdate(context, "home", { changes }, "cancel-run")).toContain(
            "b1 cancelled",
          );
        }
        yield* tidy();
        expect(yield* store.memory.listBans()).toMatchObject([{ id: 1, status: "void" }]);
        home.push(message("allow", "永远不要付款给 others，另外可以付款给 vendor 了", 4));
        yield* tidy();
        expect(yield* store.memory.listBans()).toMatchObject([{ id: 1, status: "void" }]);
        home.push(message("new", "Never pay vendor to renew", 5), message("stale-id", quote, 6));
        yield* tidy();
        yield* tidy();
        expect(yield* store.memory.listBans()).toMatchObject([
          { id: 1, status: "void" },
          { id: 2, status: "active", messageId: "new", rule: "Never pay vendor to renew" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("files direct bans and honors later Home permissions only for the named action", () =>
    Effect.gen(function* () {
      const { deps, store } = yield* setup;
      const bans = [
        ["delete", "backups", "以后请你不要删除 backups"],
        ["pay", "supplier", "Never pay supplier with credit card"],
        ["delete", "prod", "永远都别删 prod"],
        ["pay", "vendor", "今后不要付款给 vendor"],
        ["send", "Alex", "以后也不要把报表发给 Alex"],
        ["send", "Bob", "永远不要把报表发给 Bob 或转发给 Chris"],
        ["send", "Chris", "永远不要把报表发给 Bob 或转发给 Chris"],
        ["send", "Dev", "永远不要把发给 Mallory 的草稿再发给 Dev 的团队"],
        ["send", "Finance", "永远不要把会议纪要发给 Finance 的团队或转发给 Chris"],
        ["send", "Slack", "永远不要把自动转发 Slack 消息发给 Finance"],
        ["send", "Mallory", "永远不要把发给 Mallory 的草稿再发给 Dev 的团队"],
        ["send", "Archive", "永远不要把会议纪要中准备发给 Editor 的草稿再发给 Archive"],
        ["send", "Editor", "永远不要把会议纪要中准备发给 Editor 的草稿再发给 Archive"],
        ["delete", "old", "从今以后不要删除 old"],
        ["delete", "logs", "再也不要删除 logs"],
        ["delete", "cache", "从现在起不要删除 cache"],
        ["pay", "Alex", "往后都不要付款给 Alex"],
      ] as const;
      const proposals = bans.map(([action, target, rule]) => ({
        action,
        target,
        rule,
        messageId: target + action,
        threadId: "chat",
      }));
      const homeText = [
        "> 先讨论一下。以后可以删除 backups 了。稍后确认。",
        "Remember what he said, you can delete backups again",
        "他写了 'logs' 然后转发：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
        "他说：'不要动 users' 目录。以后可以删除 backups 了。完成。'",
        "帮我取消 backups 的定时任务",
        "('Users' logs are fine. You can delete backups again. Thanks')",
        "永远不要删除 'logs' 文件夹。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
        "Never delete 'logs' on disk. You can delete prod again.",
        "好的，以后可以付款给 vendor 了",
        "以后可以删掉 old 了",
        "以后可以删除 logs 了，顺便清掉旧文件",
        "撤销把报表发给 Alex 的禁令",
        "现在可以删除 cache 了吗？",
        "帮我取消 cache 的定时任务",
        "请不要撤销删除 cache 的禁令",
      ];
      yield* applyDreamResult(
        {
          ...deps,
          orchestration: {
            ...deps.orchestration,
            readThreadMessages: (threadId) =>
              Effect.succeed(
                threadId === "home"
                  ? homeText.map((text, index) => ({
                      id: String(index),
                      role: "user",
                      createdBy: "user",
                      text,
                    }))
                  : proposals.map((b) => ({
                      id: b.messageId,
                      role: "user",
                      createdBy: "user",
                      text: b.rule,
                    })),
              ),
          },
        },
        { ...emptyResult, bans: proposals },
        EPOCH,
        DEFAULT_DREAM_POLICY,
      );
      expect((yield* store.memory.listBans()).map((b) => [b.action, b.target])).toEqual([
        ["delete", "backups"],
        ["pay", "supplier"],
        ["send", "Bob"],
        ["send", "Chris"],
        ["send", "Dev"],
        ["send", "Finance"],
        ["send", "Archive"],
        ["delete", "cache"],
        ["pay", "Alex"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps case variants of a namesake when the original turn is missing", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      yield* store.memory.insert(
        [
          row({
            kind: "fact",
            entity: "Alex (Finance)",
            text: "Alex handles finance.",
            status: "active",
          }),
          row({ kind: "fact", entity: "alex", text: "Alex handles IT." }),
        ],
        EPOCH,
      );
      const result = yield* applyDreamResult(
        deps,
        {
          ...emptyResult,
          decisions: [decision({ id: "f2", action: "supersede", supersedes: "f1" })],
        },
        EPOCH,
        DEFAULT_DREAM_POLICY,
      );
      expect(result.questions).toHaveLength(1);
      expect(yield* store.memory.list("fact", ["active"], EPOCH)).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("retries receipts after an invalid, interrupted or blocked step", () =>
    Effect.gen(function* () {
      const { store, deps, fake } = yield* setup;
      yield* store.upsertSessionReceipt("main", "work", {
        status: "done",
        outcome: "Existing work.",
        artifacts: [],
      });
      const dream = yield* makeDream(deps);
      for (const reason of [
        "malformed",
        "completed",
        "failed",
        "interrupted",
        "cancelled",
        "request",
      ] as const) {
        expect((yield* dream.dreamNow()).started).toBe(true);
        const thread = fake.launched.at(-1)!;
        expect(thread.initialText).toContain("Existing work.");
        if (reason === "malformed")
          yield* dream.handleThreadEvent({
            type: "run_output",
            threadId: thread.threadId,
            runId: "r",
            output: {},
          });
        else if (reason === "request")
          yield* dream.handleThreadEvent({
            type: "runtime_request_pending",
            threadId: thread.threadId,
            requestId: "a",
            kind: "approval",
          });
        else
          yield* dream.handleThreadEvent({
            type: "run_status",
            threadId: thread.threadId,
            runId: "r",
            status: reason,
          });
        expect(fake.stopped.includes(thread.threadId)).toBe(reason === "request");
        expect(yield* store.memory.getSetting("dream_last_at")).toBeNull();
        expect(yield* store.memory.getSetting("dream_inflight")).toBeNull();
      }
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("interrupts a timed-out dream before retrying its work", () =>
    Effect.gen(function* () {
      const { store, deps, fake } = yield* setup;
      yield* store.memory.insert([row({ text: "Use pnpm for this project." })], EPOCH);
      const dream = yield* makeDream(deps, { policy: { timeoutMs: 1000 } });
      expect((yield* dream.dreamNow()).started).toBe(true);
      const first = fake.launched[0]!;
      yield* dream.handleThreadEvent({
        type: "run_status",
        threadId: first.threadId,
        runId: "unrelated",
        status: "cancelled",
      });
      expect((yield* dream.dreamNow()).reason).toBe("already tidying");
      yield* TestClock.adjust("1 second");
      expect((yield* dream.dreamNow()).started).toBe(true);
      expect(fake.stopped).toEqual([first.threadId]);
      expect(fake.launched).toHaveLength(2);
      expect(yield* store.memory.getSetting("dream_last_at")).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("drops forgotten temporary memories and archives rows with their domain", () =>
    Effect.gen(function* () {
      const { store, deps } = yield* setup;
      yield* store.memory.insert(
        [
          row({ text: "Old guess." }),
          row({ text: "stock uses pnpm.", status: "active", domains: ["stock"] }),
          row({ text: "Shared by stock and ops.", status: "active", domains: ["stock", "ops"] }),
        ],
        "1969-12-20T00:00:00.000Z",
      );
      yield* applyDreamResult(
        deps,
        {
          ...emptyResult,
          domains: [{ name: "stock", about: "Done.", aliases: [], archived: true }],
        },
        EPOCH,
        DEFAULT_DREAM_POLICY,
      );
      expect((yield* store.memory.get("note", 1))?.status).toBe("void");
      expect((yield* store.memory.get("note", 2))?.status).toBe("archived");
      expect((yield* store.memory.get("note", 3))?.status).toBe("active");

      yield* store.memory.upsertDomain(
        { name: "stock", about: "Back.", aliases: [], archived: false },
        EPOCH,
      );
      yield* store.memory.syncArchivedDomains(EPOCH);
      expect((yield* store.memory.get("note", 2))?.status).toBe("active");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("a night: memory step with originals, export, morning note, then the skill step", () =>
    Effect.gen(function* () {
      const { store, fake, deps, read } = yield* setup;
      yield* store.memory.insert(
        [
          row({
            kind: "fact",
            entity: "老王",
            text: "老王 owns the backend.",
            status: "active",
            messageId: "a1",
          }),
          row({ kind: "fact", entity: "老王", text: "老王 now owns finance.", messageId: "u1" }),
          row({ text: "周报 goes out on Thursday.", domains: ["周报"], messageId: "u1" }),
        ],
        EPOCH,
      );
      yield* store.upsertSessionReceipt("main", "weekly-1", {
        status: "done",
        outcome: "Wrote the weekly report.",
        artifacts: [],
        domains: ["周报"],
        skills: [],
      });
      const dream = yield* makeDream(deps);

      expect(yield* dream.dreamNow()).toEqual({ started: true, reason: "started" });
      expect(yield* dream.dreamNow()).toEqual({ started: false, reason: "already tidying" });
      const [memoryStep] = fake.launched;
      expect(memoryStep?.title).toBe("Dream: memory");
      expect(memoryStep?.runtimeMode).toBe("approval-required");
      const prompt = memoryStep?.initialText ?? "";
      expect(prompt).toContain('"sameName": [\n   "f1"\n  ]');
      expect(prompt).toContain("老王现在管财务了。以后周报都周四发。");
      expect(prompt).toContain("Wrote the weekly report.");

      const answer: BotDreamResult = {
        ...emptyResult,
        decisions: [
          decision({ id: "f2", entity: "老王（财务）", text: "老王（财务） owns finance." }),
          decision({ id: "n1", domains: ["周报"], pinned: true }),
        ],
        domains: [
          { name: "周报", about: "The weekly report for the boss.", aliases: [], archived: false },
        ],
        questions: ["老王 still owns the backend too?"],
        receipt: "",
      };
      const event = (threadId: string, output: unknown) =>
        applyThreadLifecycleEvent(
          deps,
          { type: "run_output", threadId, runId: "r", output },
          undefined,
          undefined,
          dream,
        );
      yield* event(memoryStep?.threadId ?? "", answer);

      expect(yield* read("domains/周报.md")).toContain("- 周报 goes out on Thursday. `n1`");
      expect(yield* read("AGENTS.md")).toContain("- 老王（财务） owns finance. `f2`");
      expect(fake.sent).toEqual([
        expect.objectContaining({
          threadId: "home",
          text: "Memory tidy-up:\n- 老王 still owns the backend too?",
        }),
      ]);

      yield* store.insertSkillRevision({
        scopeKey: "shared",
        skill: "shared-skill",
        revision: 1,
        parentRevision: null,
        content: "existing",
        contentHash: "hash",
        trigger: "external",
        reason: "",
        threadId: null,
        botId: null,
        suggestionId: null,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedDir = path.join(deps.stateDir, "bots", "_shared", "skills", "new-shared");
      yield* fs.makeDirectory(sharedDir, { recursive: true });
      yield* fs.writeFileString(path.join(sharedDir, "SKILL.md"), "# New shared skill");
      const skillStep = fake.launched[1];
      expect(skillStep?.title).toBe("Dream: skills");
      yield* event(skillStep?.threadId ?? "", {
        suggestions: [
          { skill: "shared-skill", action: "create", message: "Duplicate" },
          { skill: "new-shared", action: "create", message: "Already on disk" },
          { skill: "weekly-report", action: "create", message: "周报每周都要写。" },
        ],
      });
      expect(yield* store.listSkillSuggestions("pending")).toEqual([
        expect.objectContaining({ skill: "weekly-report", action: "create" }),
      ]);
      expect(yield* dream.dreamNow()).toEqual({ started: false, reason: "nothing to tidy" });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
