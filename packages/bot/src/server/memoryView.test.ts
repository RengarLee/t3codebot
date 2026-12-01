// @effect-diagnostics nodeBuiltinImport:off -- Seeds the engine-owned memory tables with node:sqlite.
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { readBotMemoryView } from "./memoryView.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const ENTRY_COLUMNS = `text TEXT, domains_json TEXT, source TEXT, status TEXT, superseded_by TEXT,
  pinned INTEGER, uses INTEGER, last_used_at TEXT, thread_id TEXT, message_id TEXT,
  created_at TEXT, updated_at TEXT`;

const MEMORY_DDL = [
  `CREATE TABLE bot_facts (id TEXT PRIMARY KEY, entity TEXT, ${ENTRY_COLUMNS})`,
  `CREATE TABLE bot_notes (id TEXT PRIMARY KEY, ${ENTRY_COLUMNS})`,
  `CREATE TABLE bot_domains (name TEXT PRIMARY KEY, about TEXT, aliases_json TEXT,
    archived INTEGER, updated_at TEXT)`,
  `CREATE TABLE bot_bans (id TEXT PRIMARY KEY, action TEXT, target TEXT, rule TEXT, status TEXT,
    thread_id TEXT, message_id TEXT, created_at TEXT)`,
];

type Entry = readonly [
  id: string,
  text: string,
  domainsJson: string | null,
  source: string,
  status: string,
  pinned: number,
  uses: number,
  lastUsedAt: string | null,
  threadId: string | null,
  updatedAt: string,
];

const facts: ReadonlyArray<readonly [entity: string, ...Entry]> = [
  [
    "Alex",
    "f-tea",
    "Prefers green tea",
    '["home"]',
    "user",
    "active",
    0,
    3,
    "2026-11-30T10:00:00Z",
    "thread-1",
    "2026-11-02T00:00:00Z",
  ],
  [
    "Alex",
    "f-city",
    "Lives in Berlin",
    "not json",
    "inferred",
    "temp",
    1,
    0,
    null,
    null,
    "2026-11-20T00:00:00Z",
  ],
  [
    "Acme",
    "f-ship",
    "Ships on Fridays",
    '["work"]',
    "external",
    "archived",
    0,
    1,
    "2026-12-01T00:00:00Z",
    null,
    "2026-11-05T00:00:00Z",
  ],
  [
    "Alex",
    "f-void",
    "Lives in Paris",
    "[]",
    "user",
    "void",
    1,
    9,
    "2026-12-01T00:00:00Z",
    null,
    "2026-11-01T00:00:00Z",
  ],
];

const notes: ReadonlyArray<Entry> = [
  [
    "n-pinned",
    "Keep replies short",
    "[]",
    "user",
    "active",
    1,
    0,
    null,
    null,
    "2026-11-10T00:00:00Z",
  ],
  [
    "n-temp",
    "Draft is due Friday",
    '["work", 7]',
    "inferred",
    "temp",
    0,
    2,
    "2026-11-29T00:00:00Z",
    "thread-2",
    "2026-11-25T00:00:00Z",
  ],
  [
    "n-archived",
    "Used to prefer tabs",
    null,
    "user",
    "archived",
    1,
    5,
    "2026-11-30T00:00:00Z",
    null,
    "2026-11-01T00:00:00Z",
  ],
  [
    "n-active",
    "Likes weekly summaries",
    "[]",
    "user",
    "active",
    0,
    0,
    null,
    null,
    "2026-11-28T00:00:00Z",
  ],
];

function seed(sqlitePath: string, extra: ReadonlyArray<string> = []) {
  const db = new NodeSqlite.DatabaseSync(sqlitePath);
  try {
    for (const statement of MEMORY_DDL) db.exec(statement);
    const fact = db.prepare(
      `INSERT INTO bot_facts VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'msg', '2026-11-01T00:00:00Z', ?)`,
    );
    for (const [entity, id, ...rest] of facts) fact.run(id, entity, ...rest);
    const note = db.prepare(
      `INSERT INTO bot_notes VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'msg', '2026-11-01T00:00:00Z', ?)`,
    );
    for (const row of notes) note.run(...row);
    db.exec(`INSERT INTO bot_domains VALUES
      ('work', 'Day job', '["job","office"]', 0, '2026-11-01T00:00:00Z'),
      ('old-band', 'A band I left', '["gigs"]', 1, '2026-11-02T00:00:00Z'),
      ('home', 'Family and the flat', '{}', 0, '2026-11-03T00:00:00Z')`);
    db.exec(`INSERT INTO bot_bans VALUES
      ('b-url', 'open_url', 'ads.test', 'Never open that site', 'active', 'thread-3', 'm', '2026-11-01T00:00:00Z'),
      ('b-delete', 'delete', '~/photos', 'Do not delete my photos', 'void', NULL, NULL, '2026-11-20T00:00:00Z'),
      ('b-wire', 'wire', 'bank', 'Never wire money', 'active', NULL, NULL, '2026-11-15T00:00:00Z')`);
    for (const statement of extra) db.exec(statement);
  } finally {
    db.close();
  }
}

describe("bot memory view", () => {
  it.effect("reads four empty lists before the memory engine creates its tables", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots", "bots.sqlite");
      yield* openBotStore(sqlitePath);

      expect(yield* readBotMemoryView(sqlitePath)).toEqual({
        facts: [],
        notes: [],
        domains: [],
        bans: [],
      });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("orders what it remembers, hides void entries, and keeps lifted bans", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      seed(sqlitePath);

      const view = yield* readBotMemoryView(sqlitePath);
      expect(view.facts).toEqual([
        {
          id: "f-city",
          entity: "Alex",
          text: "Lives in Berlin",
          domains: [],
          source: "inferred",
          status: "temp",
          pinned: true,
          uses: 0,
          lastUsedAt: null,
          threadId: null,
          createdAt: "2026-11-01T00:00:00Z",
          updatedAt: "2026-11-20T00:00:00Z",
        },
        {
          id: "f-tea",
          entity: "Alex",
          text: "Prefers green tea",
          domains: ["home"],
          source: "user",
          status: "active",
          pinned: false,
          uses: 3,
          lastUsedAt: "2026-11-30T10:00:00Z",
          threadId: "thread-1",
          createdAt: "2026-11-01T00:00:00Z",
          updatedAt: "2026-11-02T00:00:00Z",
        },
        {
          id: "f-ship",
          entity: "Acme",
          text: "Ships on Fridays",
          domains: ["work"],
          source: "external",
          status: "archived",
          pinned: false,
          uses: 1,
          lastUsedAt: "2026-12-01T00:00:00Z",
          threadId: null,
          createdAt: "2026-11-01T00:00:00Z",
          updatedAt: "2026-11-05T00:00:00Z",
        },
      ]);
      expect(view.notes.map((note) => [note.id, note.status, note.pinned, note.domains])).toEqual([
        ["n-pinned", "active", true, []],
        ["n-temp", "temp", false, ["work"]],
        ["n-active", "active", false, []],
        ["n-archived", "archived", true, []],
      ]);
      expect(view.notes[1]).toMatchObject({ uses: 2, threadId: "thread-2", source: "inferred" });
      expect(view.domains).toEqual([
        {
          name: "home",
          about: "Family and the flat",
          aliases: [],
          archived: false,
          updatedAt: "2026-11-03T00:00:00Z",
        },
        {
          name: "work",
          about: "Day job",
          aliases: ["job", "office"],
          archived: false,
          updatedAt: "2026-11-01T00:00:00Z",
        },
        {
          name: "old-band",
          about: "A band I left",
          aliases: ["gigs"],
          archived: true,
          updatedAt: "2026-11-02T00:00:00Z",
        },
      ]);
      expect(view.bans).toEqual([
        {
          id: "b-wire",
          action: "wire",
          target: "bank",
          rule: "Never wire money",
          status: "active",
          threadId: null,
          createdAt: "2026-11-15T00:00:00Z",
        },
        {
          id: "b-url",
          action: "open_url",
          target: "ads.test",
          rule: "Never open that site",
          status: "active",
          threadId: "thread-3",
          createdAt: "2026-11-01T00:00:00Z",
        },
        {
          id: "b-delete",
          action: "delete",
          target: "~/photos",
          rule: "Do not delete my photos",
          status: "void",
          threadId: null,
          createdAt: "2026-11-20T00:00:00Z",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("fails as a store error when a row breaks the contract", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sqlitePath = path.join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
      seed(sqlitePath, [
        `INSERT INTO bot_bans VALUES ('b-bad', 'send', 'x', 'y', 'pending', NULL, NULL, '2026-11-01')`,
      ]);

      const error = yield* Effect.flip(readBotMemoryView(sqlitePath));
      expect(error).toMatchObject({ _tag: "BotStoreError", operation: "readMemoryView" });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
