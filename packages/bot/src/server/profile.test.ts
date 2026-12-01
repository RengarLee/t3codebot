import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { MAIN_BOT_ID } from "../contracts.ts";
import { openBotStore } from "./db.ts";
import type { BotHostOrchestrationShape, BotHostUpdateProjectTitleInput } from "./host.ts";
import { updateBotProfile } from "./profile.ts";
import { ensureMainBotInStateDir } from "./registry.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

function makeHost() {
  const renamed: Array<BotHostUpdateProjectTitleInput> = [];
  const projectsByRoot = new Map<string, string>();
  const orchestration: BotHostOrchestrationShape = {
    isThreadBusy: () => Effect.succeed(false),
    readOpenSessions: () => Effect.succeed([]),
    readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
    ensureProject: ({ workspaceRoot }) =>
      Effect.sync(() => {
        const projectId = projectsByRoot.get(workspaceRoot) ?? `project:${projectsByRoot.size}`;
        projectsByRoot.set(workspaceRoot, projectId);
        return { projectId };
      }),
    syncProjectFolders: () => Effect.void,
    updateProjectTitle: (input) =>
      Effect.sync(() => {
        renamed.push(input);
      }),
    getThread: () => Effect.succeed(null),
    launchThread: () => Effect.die("unused"),
    sendMessage: () => Effect.die("unused"),
    settleThread: () => Effect.void,
    readRunResult: () => Effect.succeed(null),
    findSilentRuns: () => Effect.succeed([]),
    interruptRun: () => Effect.void,
    readThreadMessages: () => Effect.succeed(null),
    readDeliveryMemoryContext: () => Effect.succeed(null),
    subscribeThreadEvents: () => Stream.empty,
  };
  return { orchestration, renamed };
}

describe("bot profile updates", () => {
  it.effect("renames the main bot and updates its T3 project title", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      const host = makeHost();
      const deps = { stateDir, store, orchestration: host.orchestration };

      yield* ensureMainBotInStateDir(stateDir, store);
      yield* store.upsertHome(MAIN_BOT_ID, { homeThreadId: "home", projectId: "proj-main" });

      const renamed = yield* updateBotProfile(deps, MAIN_BOT_ID, { name: "Chief of Staff" });
      expect(renamed.name).toBe("Chief of Staff");
      expect(host.renamed).toEqual([{ projectId: "proj-main", title: "Chief of Staff" }]);

      const emptyErr = yield* Effect.flip(updateBotProfile(deps, MAIN_BOT_ID, { name: "   " }));
      expect(emptyErr._tag).toBe("BotProfileValidationError");

      const missingErr = yield* Effect.flip(
        updateBotProfile(deps, "no-such-bot", { name: "Valid" }),
      );
      expect(missingErr._tag).toBe("BotNotFoundError");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("changes the summary without renaming the bot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      const host = makeHost();
      const deps = { stateDir, store, orchestration: host.orchestration };

      yield* ensureMainBotInStateDir(stateDir, store);
      yield* store.upsertHome(MAIN_BOT_ID, { homeThreadId: "home", projectId: "proj-main" });

      const updated = yield* updateBotProfile(deps, MAIN_BOT_ID, {
        summary: "  查资料，写摘要。 ",
      });
      expect(updated).toMatchObject({ name: "Bot", summary: "查资料，写摘要。" });
      expect(host.renamed).toEqual([]);

      const tooLong = yield* Effect.flip(
        updateBotProfile(deps, MAIN_BOT_ID, { summary: "x".repeat(501) }),
      );
      expect(tooLong._tag).toBe("BotProfileValidationError");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
