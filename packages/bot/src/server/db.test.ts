import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeSqlite from "node:sqlite";

import { MEMORY_MIGRATION_SQL, type NewMemoryItem } from "./memoryStore.ts";
import { openBotStore } from "./db.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const LEGACY_RECEIPT_SCHEMA = `
CREATE TABLE bot_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
INSERT INTO bot_schema_migrations SELECT value, 'old', '' FROM json_each('[1,2,3,4,5,6,7,8,9]');
CREATE TABLE bot_session_receipts (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT NOT NULL, artifacts_json TEXT NOT NULL, received_at TEXT NOT NULL);
CREATE TABLE bot_memory_revisions (scope_key TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, "trigger" TEXT NOT NULL, reason TEXT NOT NULL, thread_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (scope_key, revision));
CREATE TABLE bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE bot_home_notices (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, outcome TEXT NOT NULL);
INSERT INTO bot_session_receipts VALUES ('old', 'main', 'done', 'Before tallies.', '[]', '2026-11-01');
`;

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

  it.effect(
    "migrates old receipts without inventing run provenance and keeps recalled entries per delivery",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const sqlitePath = path.join(tempDir, "bots.sqlite");
        const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
        legacy.exec(LEGACY_RECEIPT_SCHEMA);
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

  it.effect(
    "upgrades the early v2 migration numbers without recreating memory or losing receipt tags",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
        const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
        legacy.exec(LEGACY_RECEIPT_SCHEMA);
        legacy.exec(MEMORY_MIGRATION_SQL);
        legacy.exec(`
        ALTER TABLE bot_session_receipts ADD COLUMN read_outside_content INTEGER NOT NULL DEFAULT 0;
        INSERT INTO bot_schema_migrations VALUES (10, 'memory_v2', 'day1'), (11, 'receipt_external_content', 'day2');
        UPDATE bot_session_receipts SET read_outside_content = 1, domains_json = '["Prior"]' WHERE thread_id = 'old';
        INSERT INTO bot_facts(entity, text, source, status, created_at, updated_at)
          VALUES ('Alice', 'Alice works at the lab.', 'user', 'active', '2026-11-01', '2026-11-01');
        INSERT INTO bot_settings VALUES ('memory-handback:past', '2026-11-01T00:00:00Z');
      `);
        legacy.close();
        const store = yield* openBotStore(sqlitePath);
        expect((yield* store.memory.get("fact", 1))?.text).toBe("Alice works at the lab.");
        expect((yield* store.memory.listReceiptTags())[0]?.domains).toEqual(["Prior"]);
        expect(yield* store.memory.readOutsideContent("old")).toBe(true);
        yield* store.upsertSessionReceipt(
          "main",
          "old",
          { status: "done", outcome: "Recovered.", artifacts: [] },
          "past",
        );
        yield* store.recordDeliveryMemory("old", "bot:receipt:past", ["Previous report"], null);
        expect((yield* store.listSessionReceipts("main"))[0]?.runId).toBe("past");
        expect(yield* store.memory.readOutsideContent("old")).toBe(true);
        expect(yield* store.readDeliveryTallies(["bot:receipt:past"])).toEqual([
          { deliveryId: "bot:receipt:past", recalled: ["Previous report"], saved: [] },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps existing delivery history when adding v2 memory to a dev database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
      legacy.exec(LEGACY_RECEIPT_SCHEMA);
      legacy.exec(`
        INSERT INTO bot_schema_migrations VALUES (10, 'session_receipt_recalled', ''), (11, 'delivery_memory_sources', ''), (12, 'reset_escalated_retry_budgets', '');
        ALTER TABLE bot_session_receipts ADD COLUMN recalled_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE bot_session_receipts ADD COLUMN run_id TEXT;
        CREATE TABLE bot_delivery_memory (delivery_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER, recalled_json TEXT NOT NULL, sources_json TEXT NOT NULL);
        CREATE TABLE bot_memory_line_changes (scope_key TEXT NOT NULL, revision INTEGER NOT NULL, line TEXT NOT NULL, source_message_id TEXT NOT NULL, added INTEGER NOT NULL, PRIMARY KEY (scope_key, revision, line));
        INSERT INTO bot_delivery_memory VALUES ('bot:receipt:first', 'old', 1, '["Recalled before upgrade"]', '[{"ordinal":1,"messageId":"u1"}]');
        INSERT INTO bot_memory_line_changes VALUES ('shared', 1, 'Saved before upgrade', 'u1', 1);
      `);
      legacy.close();
      const store = yield* openBotStore(sqlitePath);
      const item: NewMemoryItem = {
        kind: "note",
        text: "Remembered later from Home",
        source: "user",
        status: "temp",
        domains: [],
        pinned: false,
        threadId: "home",
        messageId: "u1",
      };
      yield* store.memory.insert([item], "2026-12-01");
      expect(yield* store.readDeliveryTallies(["bot:receipt:first"])).toEqual([
        {
          deliveryId: "bot:receipt:first",
          recalled: ["Recalled before upgrade"],
          saved: ["Remembered later from Home", "Saved before upgrade"],
        },
      ]);
      const guessed: NewMemoryItem = {
        ...item,
        text: "Keep the backup",
        source: "inferred",
        threadId: "old",
        messageId: null,
      };
      yield* store.memory.applyHandback(
        "next",
        [guessed],
        [
          { kind: "note", id: 1 },
          { kind: "note", id: 2 },
        ],
        "2026-12-02",
      );
      yield* store.memory.applyHandback("next", [], [], "2026-12-03");
      yield* store.recordDeliveryMemory("old", "bot:receipt:next", [], { ordinal: 2, sources: [] });
      expect(yield* store.readDeliveryTallies(["bot:receipt:next"])).toEqual([
        {
          deliveryId: "bot:receipt:next",
          recalled: ["Remembered later from Home"],
          saved: ["Keep the backup"],
        },
      ]);
      yield* store.memory.void("note", 2, "2026-12-03");
      expect((yield* store.readDeliveryTallies(["bot:receipt:next"]))[0]?.saved).toEqual([]);
      yield* store.memory.markReadOutsideContent("past-external");
      yield* store.upsertSessionReceipt(
        "main",
        "past-external",
        { status: "done", outcome: "Reopened", artifacts: [] },
        "next",
      );
      expect(yield* store.memory.readOutsideContent("past-external")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "attributes shared Home instructions only to the sibling that actually saved the memory",
    () =>
      Effect.gen(function* () {
        const store = yield* openBotStore(":memory:");
        const now = "2026-12-02";
        const source = { ordinal: 1, sources: [{ ordinal: 1, messageId: "one-home-instruction" }] };
        const note: NewMemoryItem = {
          kind: "note",
          text: "Saved by the first task.",
          source: "user",
          status: "temp",
          domains: [],
          pinned: false,
          threadId: "home",
          messageId: "one-home-instruction",
        };
        yield* store.memory.applyHandback("first", [note], [], now);
        yield* store.recordDeliveryMemory("second-child", "bot:receipt:second", [], source);
        expect((yield* store.readDeliveryTallies(["bot:receipt:second"]))[0]?.saved).toEqual([]);
        yield* store.recordDeliveryMemory("first-child", "bot:receipt:first", [], source);
        yield* store.memory.insert([{ ...note, text: "Learned later in Home." }], now);
        expect(
          yield* store.readDeliveryTallies(["bot:receipt:first", "bot:receipt:second"]),
        ).toEqual([
          { deliveryId: "bot:receipt:first", recalled: [], saved: ["Saved by the first task."] },
          { deliveryId: "bot:receipt:second", recalled: [], saved: [] },
        ]);
      }).pipe(Effect.scoped),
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
