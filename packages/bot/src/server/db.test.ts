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
import { readBotMemoryView } from "./memoryView.ts";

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

const DELIVERY_SCHEMA = `
INSERT INTO bot_schema_migrations VALUES (10, 'session_receipt_recalled', ''), (11, 'delivery_memory_sources', ''), (12, 'reset_escalated_retry_budgets', '');
ALTER TABLE bot_session_receipts ADD COLUMN recalled_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE bot_session_receipts ADD COLUMN run_id TEXT;
CREATE TABLE bot_delivery_memory (delivery_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER, recalled_json TEXT NOT NULL, sources_json TEXT NOT NULL);
CREATE TABLE bot_memory_line_changes (scope_key TEXT NOT NULL, revision INTEGER NOT NULL, line TEXT NOT NULL, source_message_id TEXT NOT NULL, added INTEGER NOT NULL, PRIMARY KEY (scope_key, revision, line));
`;

describe("bot sqlite store (bots.sqlite)", () => {
  it.effect.each(["dev", "ledger preview"])("upgrades the %s migration 17", (source) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openBotStore(sqlitePath);
          yield* store.upsertSessionReceipt("main", "old", {
            status: "done",
            outcome: "Before the merge.",
            artifacts: [],
          });
          if (source === "dev") {
            yield* store.bumpSkillReviewCursor("old", "main", "first-run");
          } else {
            yield* store.activity.registerDispatch("old", "main", "acme", "home");
          }
        }),
      );
      const legacy = new NodeSqlite.DatabaseSync(sqlitePath);
      legacy.exec(`
        DELETE FROM bot_schema_migrations WHERE version = 19;
        DROP INDEX bot_activity_day_start;
        DROP INDEX bot_activity_day_carry;
      `);
      if (source === "dev") {
        legacy.exec(`
          DELETE FROM bot_schema_migrations WHERE version = 18;
          DROP TABLE bot_activity_threads;
          DROP TABLE bot_activity_runs;
          DROP TABLE bot_dispatches;
          ALTER TABLE bot_session_receipts DROP COLUMN structured;
        `);
      } else {
        legacy.exec(`
          DELETE FROM bot_schema_migrations WHERE version = 17;
          UPDATE bot_schema_migrations SET version = 17 WHERE version = 18;
          DROP TABLE bot_skill_review_counted_runs;
        `);
      }
      legacy.close();

      const upgraded = yield* openBotStore(sqlitePath);
      expect(yield* upgraded.listSessionReceipts("main")).toMatchObject([
        { threadId: "old", outcome: "Before the merge." },
      ]);
      if (source === "dev") {
        expect(yield* upgraded.bumpSkillReviewCursor("old", "main", "first-run")).toBeNull();
        yield* upgraded.activity.registerDispatch("old", "main", "acme", "home");
      } else {
        expect(yield* upgraded.bumpSkillReviewCursor("old", "main", "first-run")).toMatchObject({
          pendingRuns: 1,
        });
      }
      expect(yield* upgraded.activity.dispatchOwner("old")).toBe("main");
      expect(
        (yield* upgraded.activity.day({
          botId: "main",
          startAt: "1970-01-01T00:00:00.000Z",
          endAt: "1970-01-02T00:00:00.000Z",
        })).runs,
      ).toEqual([]);
      const reopened = yield* openBotStore(sqlitePath);
      expect(yield* reopened.activity.dispatchOwner("old")).toBe("main");
      expect(yield* reopened.bumpSkillReviewCursor("old", "main", "first-run")).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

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
          domains: [],
          skills: [],
          hasStructuredReceipt: false,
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
      expect(
        yield* store.addBan({ action: "open_url", target: "example.com", ...words }),
      ).toBeNull();
      const again = yield* store.addBan({
        action: "open_url",
        target: "example.com",
        ...words,
        messageId: "m2",
      });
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

  it.effect("keeps UUID guard bans and their stable memory references across the v2 upgrade", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      const old = new NodeSqlite.DatabaseSync(sqlitePath);
      old.exec(`${LEGACY_RECEIPT_SCHEMA}
        ${DELIVERY_SCHEMA}
        INSERT INTO bot_schema_migrations VALUES (13, 'bans', '');
        CREATE TABLE bot_bans (id TEXT PRIMARY KEY, action TEXT NOT NULL, target TEXT NOT NULL, rule TEXT NOT NULL,
          status TEXT NOT NULL, thread_id TEXT, message_id TEXT, created_at TEXT NOT NULL);
        CREATE INDEX idx_bot_bans_status ON bot_bans(status);
        INSERT INTO bot_bans(rowid,id,action,target,rule,status,thread_id,message_id,created_at) VALUES
          (7,'uuid-open','open_url','old.test','Never open old.test','active','home','u1','2026-12-01'),
          (9,'uuid-pay','pay','vendor','Never pay vendor','void','home','u2','2026-12-02');
      `);
      old.close();
      const before = (yield* readBotMemoryView(sqlitePath)).bans;
      expect(before.map((ban) => ban.id)).toEqual(["b7", "b9"]);
      const store = yield* openBotStore(sqlitePath);
      expect((yield* readBotMemoryView(sqlitePath)).bans).toEqual(before);
      expect((yield* store.listActiveBans()).map((ban) => ban.id)).toEqual(["uuid-open"]);
      expect(yield* store.memory.listBans()).toMatchObject([
        {
          id: 7,
          action: "open_url",
          target: "old.test",
          status: "active",
          threadId: "home",
          messageId: "u1",
        },
        {
          id: 9,
          action: "pay",
          target: "vendor",
          status: "void",
          threadId: "home",
          messageId: "u2",
        },
      ]);
      for (const ref of ["uuid-open", "buuid-open", "b7"]) {
        expect(yield* store.memory.getBanByRef(ref)).toMatchObject({ id: 7, status: "active" });
      }
      expect(yield* store.memory.getBanByRef("b7xyz")).toBeNull();
      expect(yield* store.voidBans(["buuid-open"])).toBe(1);
      expect((yield* store.memory.getBanByRef("uuid-open"))?.status).toBe("void");
      expect(yield* store.voidBans(["uuid-open"])).toBe(0);
      const next = yield* store.memory.insertBan(
        {
          action: "open_url",
          target: "old.test",
          rule: "Never open old.test again",
          threadId: "home",
          messageId: "u3",
        },
        "2026-12-03",
      );
      expect(next?.id).toBe(10);
      expect((yield* store.listActiveBans()).map((ban) => ban.id)).toEqual(["b10"]);
      expect(yield* store.voidBans(["b10"])).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("preserves memory IDs from the v2 preview that already had delivery tallies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openBotStore(sqlitePath);
          yield* store.memory.insertBan(
            {
              action: "delete",
              target: "archive",
              rule: "Never delete archive",
              threadId: "home",
              messageId: "u1",
            },
            "2026-12-01",
          );
          yield* store.recordDeliveryMemory(
            "child",
            "bot:receipt:run",
            ["Historical recall"],
            null,
          );
        }),
      );
      const preview = new NodeSqlite.DatabaseSync(sqlitePath);
      preview.exec(`
        DELETE FROM bot_schema_migrations WHERE version = 13;
        UPDATE bot_schema_migrations SET version = 13 WHERE version = 14;
        UPDATE bot_schema_migrations SET version = 14 WHERE version = 15;
        UPDATE bot_schema_migrations SET version = 15 WHERE version = 16;
      `);
      preview.close();
      const upgraded = yield* openBotStore(sqlitePath);
      expect((yield* upgraded.listActiveBans()).map((ban) => ban.id)).toEqual(["b1"]);
      expect((yield* upgraded.memory.listBans())[0]).toMatchObject({
        id: 1,
        messageId: "u1",
        status: "active",
      });
      expect((yield* upgraded.readDeliveryTallies(["bot:receipt:run"]))[0]?.recalled).toEqual([
        "Historical recall",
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
        ${DELIVERY_SCHEMA}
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
