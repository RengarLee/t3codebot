// @effect-diagnostics nodeBuiltinImport:off -- Reads the ban ledger straight from bots.sqlite.
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { MAIN_BOT_ID } from "../contracts.ts";
import { makeBanPolicy, type BanPolicyDeps } from "./banPolicy.ts";
import { openBotStore } from "./db.ts";
import type { BotHostThreadMessage } from "./host.ts";
import { ensureMainBotInStateDir } from "./registry.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
  yield* store.upsertHome(MAIN_BOT_ID, { projectId: "bot-project", homeThreadId: "home" });
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const notices: Array<{ threadId: string; text: string; clientRequestId?: string | undefined }> =
    [];
  const chats = new Map<string, ReadonlyArray<BotHostThreadMessage>>();
  chats.set("home", []);
  const cursors: Array<number | null> = [];
  let failRefresh = false;
  const deps: BanPolicyDeps = {
    store,
    lock: yield* Semaphore.make(1),
    readEvidence: (threadId, after) =>
      Effect.sync(() => {
        cursors.push(after);
        const messages = chats.get(threadId);
        if (!messages) throw new Error("No Home thread");
        return {
          cursor: messages.length,
          messages: messages
            .slice(after ?? 0)
            .filter((m) => m.createdBy === "user" && m.role === "user"),
        };
      }),
    postNotice: (notice) => Effect.sync(() => void notices.push(notice)),
    refreshInstructions: Effect.suspend(() =>
      failRefresh ? Effect.die(new Error("file busy")) : ensureMainBotInStateDir(stateDir, store),
    ).pipe(Effect.asVoid, Effect.orDie, Effect.provide(services)),
  };
  const policy = makeBanPolicy(deps);
  yield* deps.refreshInstructions;
  const agents = path.join(stateDir, "bots", MAIN_BOT_ID, "workspace", "AGENTS.md");
  const ledger = () => {
    const db = new NodeSqlite.DatabaseSync(store.sqlitePath, { readOnly: true });
    try {
      return db.prepare("SELECT target, action, status FROM bot_bans ORDER BY rowid").all();
    } finally {
      db.close();
    }
  };
  return {
    deps,
    store,
    policy,
    cursors,
    lock: deps.lock,
    setRefreshFailure: (fail: boolean) => {
      failRefresh = fail;
    },
    notices,
    chats,
    ledger,
    readAgents: fs.readFileString(agents),
    say: (threadId: string, messageId: string, text: string) =>
      Effect.gen(function* () {
        const messages = chats.get(threadId) ?? [];
        if (!messages.some((message) => message.id === messageId)) {
          chats.set(threadId, [...messages, userSays(messageId, text)]);
        }
        yield* policy.syncHomeBans(threadId);
      }),
  };
});

const userSays = (id: string, text: string): BotHostThreadMessage => ({
  id,
  role: "user",
  text,
  createdBy: "user",
});

describe("website bans from the user's Home words", () => {
  it.effect("retries publishing the committed ledger after a failed instruction refresh", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* fixture.say("home", "m1", "Never open example.com");
      fixture.setRefreshFailure(true);
      expect((yield* Effect.exit(fixture.say("home", "m2", "unblock example.com")))._tag).toBe(
        "Failure",
      );
      expect(fixture.ledger()).toEqual([
        { target: "example.com", action: "open_url", status: "void" },
      ]);
      expect(yield* fixture.readAgents).toContain("## Hard bans");
      fixture.setRefreshFailure(false);
      yield* fixture.policy.syncHomeBans("home");
      expect(yield* fixture.readAgents).not.toContain("## Hard bans");
      expect(fixture.notices).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "checks an unchanged Home without waiting for the reconciliation lock or rereading history",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        yield* fixture.say("home", "m1", "Never open example.com");
        const check = fixture.policy.checkBotPermission({
          threadId: "session",
          projectId: "bot-project",
          provider: "codex",
        });
        expect(yield* fixture.lock.withPermit(check)).not.toBeNull();
        expect(fixture.cursors).toEqual([null, 1]);
        yield* fixture.say("home", "m2", "unblock example.com");
        expect(yield* check).toBeNull();
        expect(fixture.cursors).toEqual([null, 1, 1, 2]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("discards an in-flight evidence read after a newer decision is reconciled", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const captured = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let pauseNextRead = false;
      const policy = makeBanPolicy({
        ...fixture.deps,
        readEvidence: (threadId, after) =>
          Effect.gen(function* () {
            const evidence = yield* fixture.deps.readEvidence(threadId, after);
            if (pauseNextRead) {
              pauseNextRead = false;
              yield* Deferred.succeed(captured, undefined);
              yield* Deferred.await(resume);
            }
            return evidence;
          }),
      });
      yield* policy.syncHomeBans("home");
      const ban = userSays("m1", "Never open example.com");
      fixture.chats.set("home", [ban]);
      pauseNextRead = true;
      const earlier = yield* policy.syncHomeBans("home").pipe(Effect.forkChild);
      yield* Deferred.await(captured);
      fixture.chats.set("home", [ban, userSays("m2", "unblock example.com")]);
      yield* policy.syncHomeBans("home");
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(earlier);
      expect(yield* fixture.store.listActiveBans()).toEqual([]);
      expect(fixture.notices).toEqual([]);
      expect(fixture.cursors).toEqual([null, 0, 0, 2]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("ignores stale ban and lift events after the user changes the rule", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* fixture.say("home", "m1", "Never open example.com");
      yield* fixture.say("home", "m2", "unblock example.com");
      yield* fixture.say("home", "m1", "Never open example.com");
      expect(yield* fixture.store.listActiveBans()).toEqual([]);
      yield* fixture.say("home", "m3", "Never open example.com");
      yield* fixture.say("home", "m2", "unblock example.com");
      expect(yield* fixture.store.listActiveBans()).toMatchObject([{ messageId: "m3" }]);
      expect(fixture.notices).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("requires the saved user's message rather than a supplied claim", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.chats.set("home", [
        { id: "agent", role: "user", text: "Never open example.com", createdBy: "agent" },
        userSays("user", "Check the local files"),
      ]);
      yield* fixture.policy.syncHomeBans("home");
      expect(yield* fixture.store.listActiveBans()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("records a ban only from Home, once, and tells the bot and the user", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* fixture.say("session", "s1", "以后永远不要打开 example.com");
      expect(yield* fixture.store.listActiveBans()).toEqual([]);

      yield* fixture.say("home", "m1", "以后永远不要打开 example.com");
      yield* fixture.say("home", "m1", "以后永远不要打开 example.com");
      yield* fixture.say("home", "m2", "Never open https://example.com/news again");
      const [ban, ...rest] = yield* fixture.store.listActiveBans();
      expect(rest).toEqual([]);
      expect(ban).toMatchObject({
        action: "open_url",
        target: "example.com",
        rule: "以后永远不要打开 example.com",
        threadId: "home",
        messageId: "m1",
      });
      expect(fixture.notices).toEqual([
        {
          threadId: "home",
          text: "网站禁令已生效：example.com",
          clientRequestId: `bot:ban:${ban?.id}:active`,
        },
      ]);
      const agents = yield* fixture.readAgents;
      expect(agents).toContain(
        '## Hard bans\n\n- Never open example.com or its subdomains. The user said: "以后永远不要打开 example.com"',
      );
      const begin = agents.indexOf("<!-- memory:begin -->");
      const bans = agents.indexOf("### Hard bans");
      const end = agents.indexOf("<!-- memory:end -->");
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(bans).toBeGreaterThan(begin);
      expect(end).toBeGreaterThan(bans);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "reconciles direct ban IDs without reactivating an old order or lifting a replacement",
    () =>
      Effect.gen(function* () {
        const f = yield* makeFixture;
        yield* f.say("home", "m1", "不要再打开 bad.test");
        yield* f.say("home", "m2", "Never open bad.test");
        yield* f.say("home", "question", "可以解除 b1 吗？");
        yield* f.say("home", "quoted", "The user said: cancel b1");
        yield* f.say("elsewhere", "foreign", "cancel b1");
        expect(yield* f.store.listActiveBans()).toHaveLength(1);
        yield* f.say("home", "m3", "撤销 b1 的禁令。");
        yield* makeBanPolicy(f.deps).syncHomeBans("home");
        expect(yield* f.store.listActiveBans()).toEqual([]);
        f.chats.set("home", [
          ...f.chats.get("home")!,
          userSays("m4", "Never open bad.test"),
          userSays("m5", "cancel b1"),
        ]);
        yield* f.policy.syncHomeBans("home");
        yield* makeBanPolicy(f.deps).syncHomeBans("home");
        expect(yield* f.store.listActiveBans()).toMatchObject([
          { messageId: "m4", target: "bad.test" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("gives a new ban its own ID when its predecessor was lifted in the same catch-up", () =>
    Effect.gen(function* () {
      const f = yield* makeFixture;
      yield* f.say("home", "m1", "Never open bad.test");
      f.chats.set("home", [
        ...f.chats.get("home")!,
        userSays("m2", "cancel b1"),
        userSays("m3", "Never open bad.test"),
        userSays("m4", "cancel b1"),
      ]);
      yield* f.policy.syncHomeBans("home");
      yield* makeBanPolicy(f.deps).syncHomeBans("home");
      expect(yield* f.store.memory.listBans()).toMatchObject([
        { id: 1, status: "void", messageId: "m1" },
        { id: 2, status: "active", messageId: "m3" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("lifts only the exact site named, keeping every other ban and the ledger", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      for (const [id, site] of [
        ["m1", "example.com"],
        ["m2", "www.example.com"],
        ["m3", "b.com"],
      ] as const) {
        yield* fixture.say("home", id, `以后永远不要打开 ${site}`);
      }
      yield* fixture.store.addBan({
        action: "send",
        target: "example.com",
        rule: "永远不要给 example.com 发邮件",
        threadId: "home",
        messageId: "m4",
      });

      yield* fixture.say("session", "s1", "可以打开 example.com 了");
      expect(yield* fixture.store.listActiveBans()).toHaveLength(4);

      yield* fixture.say("home", "m5", "可以打开 example.com 了");
      yield* fixture.say("home", "m5", "可以打开 example.com 了");
      expect(
        (yield* fixture.store.listActiveBans()).map(({ action, target }) => `${action} ${target}`),
      ).toEqual(["open_url www.example.com", "open_url b.com", "send example.com"]);
      expect(fixture.ledger()).toEqual([
        { target: "example.com", action: "open_url", status: "void" },
        { target: "www.example.com", action: "open_url", status: "active" },
        { target: "b.com", action: "open_url", status: "active" },
        { target: "example.com", action: "send", status: "active" },
      ]);
      expect(fixture.notices.at(-1)?.text).toBe("已解除网站禁令：example.com");
      expect(
        fixture.notices.filter((notice) => notice.text.includes("已解除网站禁令")),
      ).toHaveLength(1);
      const agents = yield* fixture.readAgents;
      expect(agents).not.toContain("Never open example.com or");
      expect(agents).toContain("Never open www.example.com or its subdomains.");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("drops the Hard bans section once the last site ban is lifted", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* fixture.say("home", "m1", "Never open example.com");
      expect(yield* fixture.readAgents).toContain("## Hard bans");
      yield* fixture.say("home", "m2", "unblock example.com");
      expect(yield* fixture.readAgents).not.toContain("## Hard bans");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});

describe("checking the main bot's tool calls and turns", () => {
  it.effect("applies Home words before Claude's first tool even when the event is pending", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      fixture.chats.set("home", [userSays("m1", "Never open example.com")]);
      expect(
        yield* fixture.policy.checkBotPermission({
          threadId: "home",
          projectId: "bot-project",
          provider: "claudeAgent",
          toolName: "WebFetch",
          toolInput: { url: "https://example.com" },
        }),
      ).not.toBeNull();
      expect(yield* fixture.readAgents).toContain("Never open example.com");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("refuses banned sites in the bot's project only, and other providers' turns", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const check = (input: Partial<Parameters<typeof fixture.policy.checkBotPermission>[0]>) =>
        fixture.policy.checkBotPermission({
          threadId: "session",
          projectId: "bot-project",
          provider: "claudeAgent",
          ...input,
        });
      const fetch = (url: string) => ({ toolName: "WebFetch", toolInput: { url } });
      expect(yield* check(fetch("https://sub.example.com"))).toBeNull();
      expect(yield* check({ provider: "codex" })).toBeNull();

      yield* fixture.say("home", "m1", "以后永远不要打开 example.com");
      expect(yield* check(fetch("https://sub.example.com"))).toContain(
        "用户禁止了：以后永远不要打开 example.com",
      );
      expect(yield* check(fetch("https://example.org"))).toBeNull();
      expect(yield* check({ ...fetch("https://example.com"), projectId: "other" })).toBeNull();
      expect(yield* check({ provider: "codex" })).toContain("此提供商无法执行网站禁令");
      expect(fixture.notices).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("applies a lift typed in Home before admitting that Home turn", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* fixture.say("home", "m1", "以后永远不要打开 example.com");
      fixture.chats.set("home", [
        userSays("m1", "以后永远不要打开 example.com"),
        { id: "a1", role: "assistant", text: "好的", createdBy: null },
        userSays("m2", "现在可以打开 example.com 了"),
        { id: "n1", role: "user", text: "Session finished", createdBy: "agent" },
      ]);
      const admit = (threadId: string) =>
        fixture.policy.checkBotPermission({
          threadId,
          projectId: "bot-project",
          provider: "codex",
        });
      expect(yield* admit("session")).toBeNull();
      expect(yield* admit("home")).toBeNull();
      expect(yield* fixture.store.listActiveBans()).toEqual([]);
      expect(fixture.notices.at(-1)?.text).toBe("已解除网站禁令：example.com");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
