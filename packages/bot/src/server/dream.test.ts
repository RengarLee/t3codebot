import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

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
import type { NewMemoryItem } from "./memoryStore.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
// Effect's test clock starts at the epoch, so rows "created now" in these tests are from 1970.
const EPOCH = "1970-01-01T00:00:00.000Z";

const MESSAGES: ReadonlyArray<BotHostThreadMessage> = [
  { id: "u1", role: "user", createdBy: "user", text: "老王现在管财务了。以后周报都周四发。" },
  { id: "a1", role: "assistant", createdBy: "agent", text: "好的。" },
  { id: "u2", role: "user", createdBy: "user", text: "永远别打开 bad.test" },
];

interface Fake {
  readonly orchestration: BotHostOrchestrationShape;
  readonly launched: Array<BotHostLaunchThreadInput & { readonly threadId: string }>;
  readonly sent: Array<BotHostSendMessageInput>;
}

const fakeOrchestration = (): Fake => {
  const launched: Fake["launched"] = [];
  const sent: Fake["sent"] = [];
  const titleOf = (threadId: string) =>
    launched.find((one) => one.threadId === threadId)?.title ?? "A session";
  return {
    launched,
    sent,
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
          return { threadId, projectId: input.projectId, resumed: false };
        }),
      sendMessage: (input) =>
        Effect.sync(() => {
          sent.push(input);
          return { threadId: input.threadId, messageId: "m", sequence: 1 };
        }),
      settleThread: () => Effect.void,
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
  liftBans: [],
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
          row({ kind: "fact", entity: "老王", text: "老王 owns the backend.", status: "active" }),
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
            action: "open_url",
            target: "bad.test",
            rule: "永远别打开 bad.test",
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
        entity: "老王",
      });
      expect(yield* store.memory.get("fact", 2)).toMatchObject({
        status: "active",
        entity: "老王（财务）",
        text: "老王（财务） owns finance.",
      });
      expect(yield* store.memory.get("note", 1)).toMatchObject({ status: "void", supersededBy: 2 });
      expect(yield* store.memory.get("note", 2)).toMatchObject({ status: "active", pinned: true });
      expect(yield* store.memory.get("note", 3)).toMatchObject({ status: "active", pinned: false });
      expect((yield* store.memory.get("note", 2))?.status).toBe("active");
      expect(yield* store.memory.get("note", 4)).toMatchObject({ status: "void" });
      expect(yield* store.memory.get("note", 5)).toMatchObject({ status: "temp" });
      expect(outcome).toMatchObject({ promoted: 3, superseded: 1, voided: 1 });
      expect(outcome.questions).toEqual([
        '"老王 owns the backend." / "老王（财务） owns finance."?',
        'Should I remember this for all conversations: "周报 might prefer tables."?',
        '"周报 goes out on Thursday." / "周报 might prefer tables."?',
      ]);
      expect((yield* store.memory.listBans()).map((ban) => ban.target)).toEqual(["bad.test"]);
      expect(formatDreamReceipt(result, outcome)).toBe(
        [
          "Memory tidy-up:",
          "周报改到周四发了。",
          '- "老王 owns the backend." / "老王（财务） owns finance."?',
          '- Should I remember this for all conversations: "周报 might prefer tables."?',
          '- "周报 goes out on Thursday." / "周报 might prefer tables."?',
        ].join("\n"),
      );
      expect(formatDreamReceipt(emptyResult, { ...outcome, questions: [] })).toBeNull();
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

      const skillStep = fake.launched[1];
      expect(skillStep?.title).toBe("Dream: skills");
      yield* event(skillStep?.threadId ?? "", {
        suggestions: [{ skill: "weekly-report", action: "create", message: "周报每周都要写。" }],
      });
      expect(yield* store.listSkillSuggestions("pending")).toEqual([
        expect.objectContaining({ skill: "weekly-report", action: "create" }),
      ]);
      expect(yield* dream.dreamNow()).toEqual({ started: false, reason: "nothing to tidy" });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
