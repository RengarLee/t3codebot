import { assert, describe, it } from "@effect/vitest";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  claudeHomeTools,
  GUARD_UNAVAILABLE_MESSAGE,
  makeBotToolGuardRegistry,
  makeHomeToolPolicy,
} from "./banGuard.ts";

const thread = { threadId: "thread-1", projectId: "project-1" };
const call = { ...thread, provider: "claudeAgent", toolName: "WebFetch" };

describe("Bot Home tools", () => {
  it("omits ToolSearch only in Home", () => {
    const defaultTools = ["Read", "Grep", "ToolSearch"];

    assert.notInclude(claudeHomeTools("Home instructions", defaultTools), "ToolSearch");
    assert.strictEqual(claudeHomeTools("", defaultTools), defaultTools);
  });

  it.effect("allows direct dispatch and refuses both tool search calls", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const workspace = path.resolve("bot-home");
      const checkTool = makeHomeToolPolicy(
        path,
        workspace,
        {
          botId: "main",
          sharedDir: path.join(workspace, "shared", "skills"),
          ownDir: path.join(workspace, "main", "skills"),
        },
        "memory.mjs",
        () => Effect.succeed(false),
      );

      assert.isNull(yield* checkTool("mcp__t3-code__t3_thread_launch", {}));
      assert.isNotNull(
        yield* checkTool("ToolSearch", { query: "select:mcp__t3-code__t3_thread_launch" }),
      );
      assert.isNotNull(yield* checkTool("mcp__t3-code__tool_search", { query: "launch" }));
    }).pipe(Effect.provide(NodePath.layer)),
  );
});

describe("bot tool guard registry", () => {
  it.effect("waits for a late registration, then asks it", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      const pending = yield* Effect.forkChild(registry.checkToolCall(call));
      yield* registry.register(() => Effect.succeed("Banned."));
      assert.equal(yield* Fiber.join(pending), "Banned.");
    }),
  );

  it.effect("refuses when no guard registers in time", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      const pending = yield* Effect.forkChild(registry.checkToolCall(call));
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Fiber.join(pending), GUARD_UNAVAILABLE_MESSAGE);
    }),
  );

  it.effect("refuses when the guard fails or dies", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      yield* registry.register(() => Effect.die(new Error("store closed")));
      assert.equal(yield* registry.checkToolCall(call), GUARD_UNAVAILABLE_MESSAGE);
    }),
  );

  it.effect("stops asking a guard once its scope closes", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      const scope = yield* Scope.make();
      yield* registry.register(() => Effect.succeed(null)).pipe(Scope.provide(scope));
      assert.isNull(yield* registry.checkToolCall(call));
      yield* Scope.close(scope, Exit.void);
      const pending = yield* Effect.forkChild(registry.checkToolCall(call));
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Fiber.join(pending), GUARD_UNAVAILABLE_MESSAGE);
    }),
  );

  it.effect("supplies thread instructions while the bot is mounted", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      const scope = yield* Scope.make();
      yield* registry
        .register(
          () => Effect.succeed(null),
          (threadId) => Effect.succeed(threadId === "home" ? "Home instructions" : ""),
        )
        .pipe(Scope.provide(scope));
      assert.equal(yield* registry.threadInstructions("home"), "Home instructions");
      assert.equal(yield* registry.threadInstructions("work"), "");
      yield* Scope.close(scope, Exit.void);
      assert.equal(yield* registry.threadInstructions("home"), "");
    }),
  );

  it.effect("passes everything through until a guard registers", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("pass-through");
      assert.isNull(yield* registry.checkToolCall(call));
      assert.isNull(yield* registry.admitTurn({ ...thread, provider: "codex" }));
      yield* registry.register(() => Effect.succeed("Banned."));
      assert.equal(yield* registry.checkToolCall(call), "Banned.");
      assert.equal(yield* registry.admitTurn({ ...thread, provider: "codex" }), "Banned.");
    }),
  );

  it.effect(
    "answers Claude's PreToolUse with a deny, or with nothing so T3's prompts still run",
    () =>
      Effect.gen(function* () {
        const registry = makeBotToolGuardRegistry("strict");
        yield* registry.register((input) =>
          Effect.succeed(input.toolName === "WebFetch" ? "Banned." : null),
        );
        const hook = (tool_name: string) =>
          registry.claudePreToolUse(
            { hook_event_name: "PreToolUse", tool_name, tool_input: {} },
            { ...thread, provider: "claudeAgent" },
          );
        assert.deepEqual(yield* hook("WebFetch"), {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "Banned.",
          },
        });
        assert.deepEqual(yield* hook("Read"), {});
      }),
  );

  it.effect("admits an intercepted provider's turn without asking, and asks for any other", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      const asked: Array<string> = [];
      yield* registry.register((input) =>
        Effect.sync(() => (asked.push(input.provider), "Banned.")),
      );
      assert.isNull(yield* registry.admitTurn({ ...thread, provider: "claudeAgent" }));
      assert.equal(yield* registry.admitTurn({ ...thread, provider: "codex" }), "Banned.");
      assert.deepEqual(asked, ["codex"]);
    }),
  );
});
