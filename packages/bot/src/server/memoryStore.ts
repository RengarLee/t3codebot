// @effect-diagnostics nodeBuiltinImport:off -- Short memory ids use node:crypto; rows live in node:sqlite.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";

import type {
  BotMemoriesResponse,
  BotMemoryKind,
  BotMemorySource,
  BotMemoryStatus,
  BotTempSkill,
} from "../contracts.ts";
import type { BotStoreError } from "./db.ts";

/** One memory: a single sentence plus where it came from. Provenance lives here, not in the text. */
export interface BotMemoryRecord {
  readonly id: string;
  readonly text: string;
  readonly kind: BotMemoryKind;
  readonly source: BotMemorySource;
  readonly status: BotMemoryStatus;
  readonly domains: ReadonlyArray<string>;
  readonly threadId: string | null;
  /** Set when the user's words left it unclear whether it is standing. */
  readonly unsure: boolean;
  readonly uses: number;
  readonly lastUsedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NewBotMemory {
  readonly text: string;
  readonly kind: BotMemoryKind;
  readonly source: BotMemorySource;
  readonly status: Exclude<BotMemoryStatus, "void">;
  readonly domains: ReadonlyArray<string>;
  readonly threadId: string | null;
  readonly unsure: boolean;
}

export type BotMemoryPatch = Partial<
  Pick<BotMemoryRecord, "text" | "kind" | "status" | "domains" | "unsure">
>;

/** A domain is only a name, what it is about, and the words the user calls it by. */
export interface BotDomainRecord {
  readonly name: string;
  readonly about: string;
  readonly aliases: ReadonlyArray<string>;
  readonly archived: boolean;
  readonly updatedAt: string;
}

export interface BotTempSkillRecord extends BotTempSkill {
  readonly id: string;
  readonly threadId: string | null;
  readonly status: "temp" | "applied" | "void";
  readonly createdAt: string;
}

/** A hard ban: the program refuses the action whatever the model thinks. */
export interface BotBanRecord {
  readonly id: string;
  readonly action: "open_url" | "delete" | "send" | "pay";
  readonly target: string;
  readonly rule: string;
  readonly createdAt: string;
}

export interface BotMemoryStoreShape {
  readonly insertMemory: (input: NewBotMemory) => Effect.Effect<BotMemoryRecord, BotStoreError>;
  readonly getMemory: (id: string) => Effect.Effect<BotMemoryRecord | null, BotStoreError>;
  /** Newest first. */
  readonly listMemories: (
    status: BotMemoryStatus,
  ) => Effect.Effect<ReadonlyArray<BotMemoryRecord>, BotStoreError>;
  readonly readVisibleMemories: () => Effect.Effect<BotMemoriesResponse, BotStoreError>;
  readonly countMemories: (threadId?: string) => Effect.Effect<number, BotStoreError>;
  /** Null when the id is unknown. */
  readonly updateMemory: (
    id: string,
    patch: BotMemoryPatch,
  ) => Effect.Effect<BotMemoryRecord | null, BotStoreError>;
  /** Records one use per known id and returns those ids. */
  readonly recordUses: (
    ids: ReadonlyArray<string>,
    at: string,
  ) => Effect.Effect<ReadonlyArray<string>, BotStoreError>;
  readonly upsertDomain: (
    input: Pick<BotDomainRecord, "name" | "about" | "aliases" | "archived">,
  ) => Effect.Effect<BotDomainRecord, BotStoreError>;
  readonly listDomains: () => Effect.Effect<ReadonlyArray<BotDomainRecord>, BotStoreError>;
  readonly insertTempSkill: (
    input: BotTempSkill & { readonly threadId: string | null },
  ) => Effect.Effect<BotTempSkillRecord, BotStoreError>;
  readonly listTempSkills: (
    status: BotTempSkillRecord["status"],
  ) => Effect.Effect<ReadonlyArray<BotTempSkillRecord>, BotStoreError>;
  readonly setTempSkillStatus: (
    id: string,
    status: BotTempSkillRecord["status"],
  ) => Effect.Effect<void, BotStoreError>;
  readonly insertBan: (
    input: Omit<BotBanRecord, "id" | "createdAt">,
  ) => Effect.Effect<BotBanRecord, BotStoreError>;
  readonly listBans: () => Effect.Effect<ReadonlyArray<BotBanRecord>, BotStoreError>;
  /** Lifts a ban; false when the id is unknown. */
  readonly removeBan: (id: string) => Effect.Effect<boolean, BotStoreError>;
  /** A small value kept across restarts (the dream's bookkeeping); null when unset. */
  readonly getSetting: (key: string) => Effect.Effect<string | null, BotStoreError>;
  /** Null removes the key. */
  readonly setSetting: (key: string, value: string | null) => Effect.Effect<void, BotStoreError>;
}

/** Run inside `runMigrations` (version 9): memories, domains, temporary skills and bans. */
export const MEMORY_STORE_MIGRATION_SQL = `
  CREATE TABLE bot_memories (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    kind TEXT NOT NULL
      CHECK (kind IN ('rule', 'lesson', 'state', 'fact', 'decision', 'approval')),
    source TEXT NOT NULL CHECK (source IN ('user', 'inferred', 'external')),
    status TEXT NOT NULL CHECK (status IN ('temp', 'formal', 'void')),
    domains_json TEXT NOT NULL,
    thread_id TEXT,
    unsure INTEGER NOT NULL DEFAULT 0,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_bot_memories_status ON bot_memories (status, updated_at DESC);

  CREATE TABLE bot_domains (
    name TEXT PRIMARY KEY,
    about TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE bot_temp_skills (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('update', 'new')),
    skill TEXT NOT NULL,
    note TEXT NOT NULL,
    thread_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('temp', 'applied', 'void')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_bot_temp_skills_status ON bot_temp_skills (status, created_at DESC);

  CREATE TABLE bot_bans (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL CHECK (action IN ('open_url', 'delete', 'send', 'pay')),
    target TEXT NOT NULL,
    rule TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  ALTER TABLE bot_session_receipts ADD COLUMN details_json TEXT NOT NULL DEFAULT '{}';
`;

/** A short id a model can quote back: `m` plus six base-36 characters. */
export function newShortId(prefix: string): string {
  return `${prefix}${NodeCrypto.randomBytes(5).readUInt32BE(0).toString(36).padStart(6, "0").slice(-6)}`;
}

interface RawMemoryRow {
  readonly id: string;
  readonly text: string;
  readonly kind: BotMemoryKind;
  readonly source: BotMemorySource;
  readonly status: BotMemoryStatus;
  readonly domains_json: string;
  readonly thread_id: string | null;
  readonly unsure: number;
  readonly uses: number;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const parseList = (json: string): ReadonlyArray<string> => {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
};

/** Trims a domain name and folds inner whitespace; lists of names also dedupe case-insensitively. */
export function normalizeDomainName(name: string): string {
  return name.trim().replaceAll(/\s+/g, " ");
}

/** The first spelling of each name wins. */
const normalizeDomains = (domains: ReadonlyArray<string>) => {
  const byKey = new Map<string, string>();
  for (const name of domains.map(normalizeDomainName)) {
    if (name.length > 0 && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  }
  return [...byKey.values()];
};

function mapMemoryRow(row: RawMemoryRow): BotMemoryRecord {
  return {
    id: row.id,
    text: row.text,
    kind: row.kind,
    source: row.source,
    status: row.status,
    domains: parseList(row.domains_json),
    threadId: row.thread_id,
    unsure: row.unsure === 1,
    uses: row.uses,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const MEMORY_COLUMNS =
  "id, text, kind, source, status, domains_json, thread_id, unsure, uses, last_used_at, created_at, updated_at";

/** Memories that came from outside can only ever be facts (第 17 条). */
function guardKind(source: BotMemorySource, kind: BotMemoryKind): BotMemoryKind {
  return source === "external" ? "fact" : kind;
}

export function makeBotMemoryStore(
  db: NodeSqlite.DatabaseSync,
  now: Effect.Effect<string>,
  tryOp: <A>(operation: string, thunk: () => A) => Effect.Effect<A, BotStoreError>,
): BotMemoryStoreShape {
  const select = (id: string): BotMemoryRecord | null => {
    const row = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM bot_memories WHERE id = ?`).get(id) as
      | RawMemoryRow
      | undefined;
    return row ? mapMemoryRow(row) : null;
  };

  return {
    insertMemory: Effect.fn("bot.memory.insert")(function* (input) {
      const at = yield* now;
      return yield* tryOp("insertMemory", () => {
        const id = newShortId("m");
        db.prepare(
          `INSERT INTO bot_memories
             (id, text, kind, source, status, domains_json, thread_id, unsure, uses, last_used_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        ).run(
          id,
          input.text.trim(),
          guardKind(input.source, input.kind),
          input.source,
          input.status,
          JSON.stringify(normalizeDomains(input.domains)),
          input.threadId,
          input.unsure ? 1 : 0,
          at,
          at,
        );
        const inserted = select(id);
        if (inserted === null) throw new Error(`Memory ${id} vanished after insert.`);
        return inserted;
      });
    }),

    getMemory: (id) => tryOp("getMemory", () => select(id)),

    listMemories: (status) =>
      tryOp("listMemories", () =>
        (
          db
            .prepare(
              `SELECT ${MEMORY_COLUMNS} FROM bot_memories WHERE status = ?
                ORDER BY updated_at DESC, id`,
            )
            .all(status) as unknown as ReadonlyArray<RawMemoryRow>
        ).map(mapMemoryRow),
      ),

    readVisibleMemories: () =>
      tryOp("readVisibleMemories", () => {
        const rows = db
          .prepare(
            "SELECT status, text FROM bot_memories WHERE status IN ('formal', 'temp') GROUP BY status, text ORDER BY MAX(updated_at) DESC, text",
          )
          .all() as { status: "formal" | "temp"; text: string }[];
        const memories: { formal: string[]; temp: string[] } = { formal: [], temp: [] };
        for (const row of rows) memories[row.status].push(row.text);
        return memories;
      }),

    countMemories: (threadId) =>
      tryOp("countMemories", () => {
        const row =
          threadId === undefined
            ? db.prepare("SELECT COUNT(*) AS n FROM bot_memories").get()
            : db
                .prepare("SELECT COUNT(*) AS n FROM bot_memories WHERE thread_id = ?")
                .get(threadId);
        return Number(row?.n ?? 0);
      }),

    updateMemory: Effect.fn("bot.memory.update")(function* (id, patch) {
      const at = yield* now;
      return yield* tryOp("updateMemory", () => {
        const current = select(id);
        if (current === null) return null;
        const next = { ...current, ...patch };
        db.prepare(
          `UPDATE bot_memories
              SET text = ?, kind = ?, status = ?, domains_json = ?, unsure = ?, updated_at = ?
            WHERE id = ?`,
        ).run(
          next.text.trim(),
          guardKind(current.source, next.kind),
          next.status,
          JSON.stringify(normalizeDomains(next.domains)),
          next.unsure ? 1 : 0,
          at,
          id,
        );
        return select(id);
      });
    }),

    recordUses: (ids, at) =>
      tryOp("recordUses", () => {
        const update = db.prepare(
          "UPDATE bot_memories SET uses = uses + 1, last_used_at = ? WHERE id = ?",
        );
        return [...new Set(ids)].filter((id) => update.run(at, id).changes > 0);
      }),

    upsertDomain: Effect.fn("bot.memory.upsertDomain")(function* (input) {
      const at = yield* now;
      return yield* tryOp("upsertDomain", () => {
        const name = normalizeDomainName(input.name);
        db.prepare(
          `INSERT INTO bot_domains (name, about, aliases_json, archived, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             about = excluded.about,
             aliases_json = excluded.aliases_json,
             archived = excluded.archived,
             updated_at = excluded.updated_at`,
        ).run(
          name,
          input.about.trim(),
          JSON.stringify(normalizeDomains(input.aliases)),
          input.archived ? 1 : 0,
          at,
        );
        return {
          name,
          about: input.about.trim(),
          aliases: normalizeDomains(input.aliases),
          archived: input.archived,
          updatedAt: at,
        };
      });
    }),

    listDomains: () =>
      tryOp("listDomains", () =>
        (
          db
            .prepare(
              "SELECT name, about, aliases_json, archived, updated_at FROM bot_domains ORDER BY name",
            )
            .all() as unknown as ReadonlyArray<{
            readonly name: string;
            readonly about: string;
            readonly aliases_json: string;
            readonly archived: number;
            readonly updated_at: string;
          }>
        ).map((row) => ({
          name: row.name,
          about: row.about,
          aliases: parseList(row.aliases_json),
          archived: row.archived === 1,
          updatedAt: row.updated_at,
        })),
      ),

    insertTempSkill: Effect.fn("bot.memory.insertTempSkill")(function* (input) {
      const at = yield* now;
      return yield* tryOp("insertTempSkill", () => {
        const record: BotTempSkillRecord = {
          id: newShortId("s"),
          kind: input.kind,
          skill: input.skill.trim(),
          note: input.note.trim(),
          threadId: input.threadId,
          status: "temp",
          createdAt: at,
        };
        db.prepare(
          `INSERT INTO bot_temp_skills (id, kind, skill, note, thread_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.id,
          record.kind,
          record.skill,
          record.note,
          record.threadId,
          record.status,
          at,
        );
        return record;
      });
    }),

    listTempSkills: (status) =>
      tryOp("listTempSkills", () =>
        (
          db
            .prepare(
              `SELECT id, kind, skill, note, thread_id, status, created_at
                 FROM bot_temp_skills WHERE status = ? ORDER BY created_at, id`,
            )
            .all(status) as unknown as ReadonlyArray<{
            readonly id: string;
            readonly kind: "update" | "new";
            readonly skill: string;
            readonly note: string;
            readonly thread_id: string | null;
            readonly status: BotTempSkillRecord["status"];
            readonly created_at: string;
          }>
        ).map((row) => ({
          id: row.id,
          kind: row.kind,
          skill: row.skill,
          note: row.note,
          threadId: row.thread_id,
          status: row.status,
          createdAt: row.created_at,
        })),
      ),

    setTempSkillStatus: (id, status) =>
      tryOp("setTempSkillStatus", () => {
        db.prepare("UPDATE bot_temp_skills SET status = ? WHERE id = ?").run(status, id);
      }),

    insertBan: Effect.fn("bot.memory.insertBan")(function* (input) {
      const at = yield* now;
      return yield* tryOp("insertBan", () => {
        const record: BotBanRecord = {
          id: newShortId("b"),
          action: input.action,
          target: input.target.trim(),
          rule: input.rule.trim(),
          createdAt: at,
        };
        db.prepare(
          "INSERT INTO bot_bans (id, action, target, rule, created_at) VALUES (?, ?, ?, ?, ?)",
        ).run(record.id, record.action, record.target, record.rule, at);
        return record;
      });
    }),

    getSetting: (key) =>
      tryOp("getSetting", () => {
        const row = db.prepare("SELECT value FROM bot_settings WHERE key = ?").get(key) as
          | { readonly value: string }
          | undefined;
        return row?.value ?? null;
      }),

    setSetting: (key, value) =>
      tryOp("setSetting", () => {
        if (value === null) {
          db.prepare("DELETE FROM bot_settings WHERE key = ?").run(key);
          return;
        }
        db.prepare(
          `INSERT INTO bot_settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(key, value);
      }),

    listBans: () =>
      tryOp(
        "listBans",
        () =>
          db
            .prepare(
              "SELECT id, action, target, rule, created_at AS createdAt FROM bot_bans ORDER BY created_at",
            )
            .all() as unknown as ReadonlyArray<BotBanRecord>,
      ),

    removeBan: (id) =>
      tryOp("removeBan", () => db.prepare("DELETE FROM bot_bans WHERE id = ?").run(id).changes > 0),
  };
}
