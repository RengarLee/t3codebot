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

  it.effect("adds recalled memory to existing receipts and unions it across a matter's runs", () =>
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
        INSERT INTO bot_session_receipts VALUES ('old', 'main', 'done', 'Before tallies.', '[]', '2026-11-01');
      `);
      legacy.close();
      const store = yield* openBotStore(sqlitePath);
      expect(yield* store.listRecalledMemories(["old"])).toEqual([
        { threadId: "old", recalled: [] },
      ]);

      const receipt = { status: "done", outcome: "Sent.", artifacts: [] } as const;
      yield* store.upsertSessionReceipt("main", "old", {
        ...receipt,
        memoriesRecalled: ["Reports go to Alice", ` ${"x".repeat(400)} `],
      });
      yield* store.upsertSessionReceipt("main", "old", {
        ...receipt,
        memoriesRecalled: ["Reports go to Alice", "Alice reads them on Mondays", ""],
      });
      yield* store.upsertSessionReceipt("main", "old", receipt);
      const [row] = yield* store.listRecalledMemories(["old"]);
      expect(row?.recalled).toEqual([
        "Reports go to Alice",
        "x".repeat(300),
        "Alice reads them on Mondays",
      ]);
      yield* store.upsertSessionReceipt("main", "old", {
        ...receipt,
        memoriesRecalled: Array.from({ length: 20 }, (_, index) => `Note ${index}`),
      });
      expect((yield* store.listRecalledMemories(["old"]))[0]?.recalled).toHaveLength(12);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
