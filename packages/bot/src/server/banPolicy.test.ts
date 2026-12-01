// @effect-diagnostics nodeBuiltinImport:off -- Reads the ban ledger straight from bots.sqlite.
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { MAIN_BOT_ID } from "../contracts.ts";
import { syncHomeBans, checkBotPermission, type BanPolicyDeps } from "./banPolicy.ts";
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
  const deps: BanPolicyDeps = {
    store,
    lock: yield* Semaphore.make(1),
    orchestration: {
      readThreadMessages: (threadId) => Effect.succeed(chats.get(threadId) ?? null),
    },
    postNotice: (notice) => Effect.sync(() => void notices.push(notice)),
    refreshInstructions: ensureMainBotInStateDir(stateDir, store).pipe(
      Effect.asVoid,
      Effect.orDie,
      Effect.provide(services),
    ),
  };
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
    store,
    deps,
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
        yield* syncHomeBans(deps, threadId);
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
      yield* syncHomeBans(fixture.deps, "home");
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
      expect(agents.indexOf("## Hard bans")).toBeLessThan(
        agents.indexOf("## Custom instructions and memory"),
      );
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
        yield* checkBotPermission(fixture.deps, {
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
      const check = (input: Partial<Parameters<typeof checkBotPermission>[1]>) =>
        checkBotPermission(fixture.deps, {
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
        checkBotPermission(fixture.deps, { threadId, projectId: "bot-project", provider: "codex" });
      expect(yield* admit("session")).toBeNull();
      expect(yield* admit("home")).toBeNull();
      expect(yield* fixture.store.listActiveBans()).toEqual([]);
      expect(fixture.notices.at(-1)?.text).toBe("已解除网站禁令：example.com");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
