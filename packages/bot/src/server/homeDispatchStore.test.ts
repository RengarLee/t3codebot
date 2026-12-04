import { expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeSqlite from "node:sqlite";

import { BotStore, openBotStore, prepareBotLaunch } from "./db.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

it.effect("confirms receipt wakes only when every supplied notice is a delivery or urgent", () =>
  Effect.gen(function* () {
    const store = yield* openBotStore(":memory:");
    for (const kind of ["delivery", "urgent", "reminder"] as const) {
      yield* store.queueHomeNotice({
        id: kind,
        threadId: "worker",
        kind,
        title: "Ticket",
        text: kind,
        outcome: "updated",
        availableAt: 0,
      });
    }
    yield* store.finishHomeNotices(["delivery"]);
    expect(yield* store.hasHomeDeliveryNotices(["delivery", "urgent"])).toBe(true);
    expect(yield* store.hasHomeDeliveryNotices(["delivery", "missing"])).toBe(false);
    expect(yield* store.hasHomeDeliveryNotices(["delivery", "reminder"])).toBe(false);
    expect(yield* store.hasHomeDeliveryNotices([])).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("retains each launch's original Home message across a lost response and restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* openBotStore(dbPath);
        yield* store.upsertHome("main", { homeThreadId: "home", projectId: "default" });
        yield* store.homeDispatches.begin("home", "message-1", "key-a");
        yield* store.homeDispatches.begin("home", "message-1", "key-b");
        yield* prepareBotLaunch("home", "worker-a", "code", {
          clientRequestId: "key-a",
          message: "Rewrite",
        }).pipe(Effect.provideService(BotStore, store));
        yield* prepareBotLaunch("home", "legacy", "default", {
          clientRequestId: "unbound",
          message: "Legacy",
        }).pipe(Effect.provideService(BotStore, store));
      }),
    );

    const reopened = yield* openBotStore(dbPath);
    const { begin, list, reserve } = reopened.homeDispatches;
    const rebound = yield* Effect.flip(begin("home", "message-2", "key-a"));
    expect(rebound._tag).toBe("BotStoreError");
    yield* reserve("home", "key-a", "worker-a", "code");
    for (const [worker, project] of [
      ["worker-duplicate", "code"],
      ["worker-a", "wrong"],
    ] as const) {
      yield* Effect.flip(
        prepareBotLaunch("home", worker, project, {
          clientRequestId: "key-a",
          message: "Retry",
        }).pipe(Effect.provideService(BotStore, reopened)),
      );
    }
    expect(yield* reopened.activity.dispatchOwner("worker-duplicate")).toBeUndefined();
    expect(yield* list("home", "message-1")).toEqual([
      { requestKey: "key-a", nativeThreadId: "worker-a", projectId: "code" },
      { requestKey: "key-b", nativeThreadId: null, projectId: null },
    ]);
    expect(yield* list("home", "message-2")).toEqual([]);
    expect(yield* list("other-home", "message-1")).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.effect.each([20, 21])(
  "installs missing migration %i and preserves the other branch's data",
  (missing) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      const message = { threadId: "home", messageId: "message", commandId: "command" };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openBotStore(dbPath);
          yield* store.upsertHome("main", { homeThreadId: "home", projectId: "default" });
          yield* store.stageHomeHandoff(message, "handoff", null);
          yield* store.homeDispatches.begin("home", "message", "earlier-key");
        }),
      );
      {
        using prior = new NodeSqlite.DatabaseSync(dbPath);
        prior.exec(
          missing === 20 ? "DROP TABLE bot_home_handoffs" : "DROP TABLE bot_home_dispatch_requests",
        );
        prior.prepare("DELETE FROM bot_schema_migrations WHERE version = ?").run(missing);
      }
      const store = yield* openBotStore(dbPath);
      expect(yield* store.getHome("main")).toMatchObject({
        homeThreadId: "home",
        projectId: "default",
      });
      const handoffs = yield* store.homeHandoffKeys("home");
      expect(handoffs.map((row) => row.messageId)).toEqual(missing === 20 ? [] : ["message"]);
      const dispatches = yield* store.homeDispatches.list("home", "message");
      expect(dispatches.map((row) => row.requestKey)).toEqual(
        missing === 21 ? [] : ["earlier-key"],
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);
