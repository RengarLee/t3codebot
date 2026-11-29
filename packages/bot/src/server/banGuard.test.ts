import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  GUARD_UNAVAILABLE_MESSAGE,
  makeBotToolGuardRegistry,
  type BotUnguardedRun,
} from "./banGuard.ts";

const thread = { threadId: "thread-1", projectId: "project-1" };
const call = { ...thread, provider: "claudeAgent", toolName: "WebFetch" };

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

  it.effect("passes everything through without tracking until a guard registers", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("pass-through");
      assert.isNull(yield* registry.checkToolCall(call));
      assert.isNull(yield* registry.admitTurn({ ...thread, provider: "codex", runId: "run-1" }));
      assert.deepEqual(yield* registry.inFlightRuns, []);
      yield* registry.register(() => Effect.succeed("Banned."));
      assert.equal(yield* registry.checkToolCall(call), "Banned.");
    }),
  );

  it.effect("keeps a run in flight until its status proves it ended", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      yield* registry.register(() => Effect.succeed(null));
      const statuses: Record<string, string | undefined> = {
        running: "running",
        missing: undefined,
        done: "completed",
        unreadable: "fails",
      };
      for (const runId of Object.keys(statuses)) {
        yield* registry.admitTurn({ threadId: runId, projectId: runId, provider: "codex", runId });
      }
      const projects = yield* registry.unguardedProjects((run) =>
        Effect.succeed(statuses[run.runId] === "fails" ? undefined : statuses[run.runId]),
      );
      assert.deepEqual([...projects].sort(), ["missing", "running", "unreadable"]);
      assert.deepEqual((yield* registry.inFlightRuns).map(({ runId }) => runId).sort(), [
        "missing",
        "running",
        "unreadable",
      ]);
    }),
  );

  it.effect("admits an intercepted provider's run without asking or tracking it", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      yield* registry.register(() => Effect.succeed("Banned."));
      assert.isNull(
        yield* registry.admitTurn({ ...thread, provider: "claudeAgent", runId: "run-1" }),
      );
      assert.deepEqual(yield* registry.inFlightRuns, []);
    }),
  );

  it.effect("tracks another provider's run from before the check until it is released", () =>
    Effect.gen(function* () {
      const registry = makeBotToolGuardRegistry("strict");
      let seenDuringCheck: ReadonlyArray<BotUnguardedRun> = [];
      yield* registry.register((input) =>
        registry.inFlightRuns.pipe(
          Effect.map((runs) => {
            seenDuringCheck = runs;
            return input.threadId === "banned-thread" ? "Banned." : null;
          }),
        ),
      );
      assert.isNull(yield* registry.admitTurn({ ...thread, provider: "codex", runId: "run-1" }));
      assert.deepEqual(seenDuringCheck, [{ runId: "run-1", ...thread }]);
      assert.deepEqual(yield* registry.inFlightRuns, [{ runId: "run-1", ...thread }]);

      const refused = { threadId: "banned-thread", projectId: "project-1" };
      assert.equal(
        yield* registry.admitTurn({ ...refused, provider: "codex", runId: "run-2" }),
        "Banned.",
      );
      assert.deepEqual(yield* registry.inFlightRuns, [{ runId: "run-1", ...thread }]);

      yield* registry.releaseRun("run-1");
      assert.deepEqual(yield* registry.inFlightRuns, []);
    }),
  );
});
