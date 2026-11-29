import { expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { MAIN_BOT_ID } from "../contracts.ts";
import { banActivation } from "./banActivation.ts";
import { BotToolGuardRegistry } from "./banGuard.ts";
import { checkBotPermission } from "./banPolicy.ts";
import { openBotStore } from "./db.ts";
import type { BotHostSendMessageInput } from "./host.ts";

it.effect("checks live bans at the Claude tool boundary and delivers the same stop to Home", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const store = yield* openBotStore(path.join(dir, "bots.sqlite"));
    yield* store.upsertHome(MAIN_BOT_ID, { projectId: "project", homeThreadId: "home" });
    const notices: BotHostSendMessageInput[] = [];
    const deps = {
      store,
      postNotice: (message: BotHostSendMessageInput) =>
        Effect.sync(() => {
          notices.push(message);
        }),
    };
    const registry = yield* BotToolGuardRegistry;
    yield* registry.register((input) => checkBotPermission(deps, input).pipe(Effect.orDie));
    const fetch = (url: string, projectId = "project", threadId = "session") =>
      registry.claudePreToolUse(
        { hook_event_name: "PreToolUse", tool_name: "WebFetch", tool_input: { url } },
        { threadId, projectId, provider: "claudeAgent" },
      );
    const site = "https://sub.example.com";
    expect(yield* fetch(site)).toEqual({});
    const oldRun = { threadId: "session", projectId: "project", provider: "codex", runId: "old" };
    expect(yield* registry.admitTurn(oldRun)).toBeNull();
    const ban = yield* store.memory.insertBan({
      action: "open_url",
      target: "example.com",
      rule: "永远不要打开 example.com",
    });
    for (const thread of ["home", "session", "dream", "review"]) {
      const result = yield* fetch(site, "project", thread);
      expect(result).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("用户禁止了：" + ban.rule),
        },
      });
    }
    expect(notices.map((n) => n.threadId)).toEqual(["home", "home", "home", "home"]);
    expect(yield* fetch(site, "ordinary")).toEqual({});
    expect(yield* fetch("https://example.org")).toEqual({});

    const activation = banActivation(deps, () =>
      registry.unguardedProjects(() => Effect.succeed("running")),
    );
    expect(yield* activation.pendingBanProjects).toBe(true);
    expect(yield* registry.admitTurn({ ...oldRun, runId: "new" })).toContain(ban.rule);
    yield* store.memory.setSetting("pending_ban_activation", JSON.stringify([ban.target]));
    yield* activation.flushPendingBans;
    expect(notices).toHaveLength(5);
    yield* registry.releaseRun(oldRun.runId);
    expect(yield* activation.pendingBanProjects).toBe(false);
    yield* activation.flushPendingBans;
    yield* activation.flushPendingBans;
    expect(notices).toHaveLength(6);
    expect(notices.at(-1)?.text).toContain("网站禁令已生效");
    yield* store.memory.removeBan(ban.id);
    expect(yield* registry.admitTurn({ ...oldRun, runId: "after-lift" })).toBeNull();
    expect(yield* fetch(site)).toEqual({});
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
);
