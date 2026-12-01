import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeSqlite from "node:sqlite";

import { openBotStore } from "./db.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("bot sqlite store (bots.sqlite)", () => {
  it.effect("keeps each bot's Home binding and latest session receipts apart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(tempDir, "bots", "bots.sqlite"));

      yield* store.upsertHome("main", { homeThreadId: "thread:home", projectId: "project:main" });
      yield* store.upsertHome("sub", { homeThreadId: null, projectId: "project:sub" });
      expect(yield* store.getHomesByBot()).toEqual(
        new Map([
          ["main", { projectId: "project:main", homeThreadId: "thread:home" }],
          ["sub", { projectId: "project:sub", homeThreadId: null }],
        ]),
      );

      yield* store.upsertSessionReceipt("main", "thread:a", {
        status: "blocked",
        outcome: "Waiting on access.",
        artifacts: [],
      });
      yield* store.upsertSessionReceipt("main", "thread:a", {
        status: "done",
        outcome: "Shipped.",
        artifacts: ["docs/report.md"],
      });
      yield* store.upsertSessionReceipt("sub", "thread:b", {
        status: "done",
        outcome: "Other bot.",
        artifacts: [],
      });
      const receipts = yield* store.listSessionReceipts("main");
      expect(receipts.map(({ receivedAt: _receivedAt, ...receipt }) => receipt)).toEqual([
        {
          threadId: "thread:a",
          status: "done",
          outcome: "Shipped.",
          artifacts: ["docs/report.md"],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps one active ban per action and target, and voids instead of deleting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const sqlitePath = path.join(tempDir, "bots", "bots.sqlite");
      const store = yield* openBotStore(sqlitePath);
      const words = { rule: "以后永远不要打开 example.com", threadId: "home", messageId: "m1" };

      const site = yield* store.addBan({ action: "open_url", target: "example.com", ...words });
      expect(site).toMatchObject({ action: "open_url", target: "example.com", status: "active" });
      expect(
        yield* store.addBan({ action: "open_url", target: "example.com", ...words }),
      ).toBeNull();
      const send = yield* store.addBan({ action: "send", target: "example.com", ...words });
      expect((yield* store.listActiveBans()).map((ban) => ban.id)).toEqual([site?.id, send?.id]);

      expect(yield* store.voidBans([site?.id ?? "", "unknown"])).toBe(1);
      expect(yield* store.voidBans([site?.id ?? ""])).toBe(0);
      expect((yield* store.listActiveBans()).map((ban) => ban.id)).toEqual([send?.id]);
      const again = yield* store.addBan({ action: "open_url", target: "example.com", ...words });
      expect(again?.id).not.toBe(site?.id);

      const reopened = yield* openBotStore(sqlitePath);
      expect((yield* reopened.listActiveBans()).map((ban) => ban.id)).toEqual([
        send?.id,
        again?.id,
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "migrates old receipts without inventing run provenance and keeps recalled entries per delivery",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const sqlitePath = path.join(tempDir, "bots.sqlite");
        const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
        legacy.exec(`
        CREATE TABLE bot_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        INSERT INTO bot_schema_migrations SELECT value, 'old', '' FROM json_each('[1,2,3,4,5,6,7,8,9]');
        CREATE TABLE bot_session_receipts (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL, artifacts_json TEXT NOT NULL, received_at TEXT NOT NULL);
        CREATE TABLE bot_memory_revisions (scope_key TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, "trigger" TEXT NOT NULL, reason TEXT NOT NULL, thread_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (scope_key, revision));
        CREATE TABLE bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE bot_home_notices (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, outcome TEXT NOT NULL);
        INSERT INTO bot_session_receipts VALUES ('old', 'main', 'done', 'Before tallies.', '[]', '2026-11-01');
      `);
        legacy.close();
        const store = yield* openBotStore(sqlitePath);
        expect(yield* store.listSessionReceipts("main")).toMatchObject([
          { threadId: "old", outcome: "Before tallies." },
        ]);
        const first = Array.from({ length: 15 }, (_, i) => `Fact ${i}`);
        yield* store.recordDeliveryMemory("old", "bot:receipt:one", first, {
          ordinal: 1,
          sources: [],
        });
        yield* store.recordDeliveryMemory("old", "bot:receipt:two", [], {
          ordinal: 2,
          sources: [],
        });
        yield* store.recordDeliveryMemory("old", "bot:receipt:one", ["Duplicate event"], {
          ordinal: 1,
          sources: [],
        });
        expect(yield* store.readDeliveryTallies(["bot:receipt:one", "bot:receipt:two"])).toEqual([
          { deliveryId: "bot:receipt:one", recalled: first, saved: [] },
          { deliveryId: "bot:receipt:two", recalled: [], saved: [] },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("renews only retry budgets already handed to Home when upgrading", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openBotStore(sqlitePath);
          for (const threadId of ["escalated", "retrying"]) {
            yield* store.setSetting(
              `session_recovery:${threadId}`,
              JSON.stringify({
                attempts: 2,
                handledRunId: `run-${threadId}`,
                silenceStop: null,
              }),
            );
          }
          yield* store.queueHomeNotice({
            id: "bot:receipt:run-escalated",
            threadId: "escalated",
            kind: "urgent",
            title: "Report",
            text: "Please decide",
            outcome: "failed",
            availableAt: 0,
          });
        }),
      );
      const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
      legacy.exec("DELETE FROM bot_schema_migrations WHERE version = 12");
      legacy.close();
      const upgraded = yield* openBotStore(sqlitePath);
      for (const [threadId, attempts] of [
        ["escalated", 0],
        ["retrying", 2],
      ] as const) {
        const state = yield* upgraded.getSetting(`session_recovery:${threadId}`);
        expect(JSON.parse(state ?? "null")).toEqual({
          attempts,
          handledRunId: `run-${threadId}`,
          silenceStop: null,
        });
      }
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
