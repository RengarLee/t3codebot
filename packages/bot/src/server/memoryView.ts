// @effect-diagnostics nodeBuiltinImport:off -- Reads the bot memory tables through built-in node:sqlite.
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BotMemoryViewSchema, type BotMemoryView } from "../contracts.ts";
import { BotStoreError } from "./db.ts";

type Row = Record<string, NodeSqlite.SQLOutputValue>;

const LIVE_ORDER = `WHERE status IN ('temp','active','archived')
  ORDER BY status = 'archived', pinned DESC, COALESCE(last_used_at, updated_at) DESC`;

const QUERIES = {
  bot_facts: `SELECT * FROM bot_facts ${LIVE_ORDER}`,
  bot_notes: `SELECT * FROM bot_notes ${LIVE_ORDER}`,
  bot_domains: "SELECT * FROM bot_domains ORDER BY archived, name",
  bot_bans: "SELECT rowid AS short_id, * FROM bot_bans ORDER BY status = 'void', created_at DESC",
} as const;

function stringList(value: unknown): ReadonlyArray<string> {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

const memoryEntry = (row: Row, prefix: "f" | "n") => ({
  id: `${prefix}${row.id}`,
  text: row.text,
  domains: stringList(row.domains_json),
  source: row.source,
  status: row.status,
  pinned: row.pinned === 1,
  uses: row.uses,
  lastUsedAt: row.last_used_at,
  threadId: row.thread_id,
  ...(typeof row.thread_id === "string" && typeof row.message_id === "string"
    ? { messageId: row.message_id }
    : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const decodeView = Schema.decodeUnknownEffect(BotMemoryViewSchema);

const storeError = (cause: unknown) =>
  new BotStoreError({
    operation: "readMemoryView",
    detail: cause instanceof Error ? cause.message : String(cause),
  });

/** Missing tables read as empty: the memory engine creates them on its first write. */
export function readBotMemoryView(sqlitePath: string): Effect.Effect<BotMemoryView, BotStoreError> {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => new NodeSqlite.DatabaseSync(sqlitePath, { readOnly: true }),
      catch: storeError,
    }),
    (db) =>
      Effect.try({
        try: () => {
          db.exec("PRAGMA busy_timeout = 5000");
          db.exec("BEGIN");
          const present = new Set(
            db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
              .all()
              .map((row) => row.name),
          );
          const read = (table: keyof typeof QUERIES): ReadonlyArray<Row> =>
            present.has(table) ? db.prepare(QUERIES[table]).all() : [];
          return {
            facts: read("bot_facts").map((row) => ({
              ...memoryEntry(row, "f"),
              entity: row.entity,
            })),
            notes: read("bot_notes").map((row) => memoryEntry(row, "n")),
            domains: read("bot_domains").map((row) => ({
              name: row.name,
              about: row.about,
              aliases: stringList(row.aliases_json),
              archived: row.archived === 1,
              updatedAt: row.updated_at,
            })),
            bans: read("bot_bans").map((row) => ({
              id: `b${row.short_id}`,
              action: row.action,
              target: row.target,
              rule: row.rule,
              status: row.status,
              threadId: row.thread_id,
              ...(typeof row.thread_id === "string" && typeof row.message_id === "string"
                ? { messageId: row.message_id }
                : {}),
              createdAt: row.created_at,
            })),
          };
        },
        catch: storeError,
      }).pipe(Effect.flatMap((rows) => decodeView(rows).pipe(Effect.mapError(storeError)))),
    (db) => Effect.sync(() => db.close()),
  );
}
