import type * as NodeSqlite from "node:sqlite";
import type * as Effect from "effect/Effect";
import type { BotStoreError } from "./db.ts";

export const HOME_DISPATCH_MIGRATION = `
  CREATE TABLE bot_home_dispatch_requests (
    home_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    native_thread_id TEXT,
    project_id TEXT,
    PRIMARY KEY (home_id, request_key),
    CHECK ((native_thread_id IS NULL) = (project_id IS NULL))
  );
  CREATE INDEX bot_home_dispatch_by_source ON bot_home_dispatch_requests(home_id, source_message_id);
`;

export function makeHomeDispatchStore(
  db: NodeSqlite.DatabaseSync,
  op: <A>(name: string, f: () => A) => Effect.Effect<A, BotStoreError>,
) {
  return {
    claimDirectVerification: (homeId: string, sourceMessageId: string) =>
      op(
        "claimHomeDirectVerification",
        () =>
          db
            .prepare(`
          INSERT INTO bot_settings(key, value)
          SELECT 'home-direct-verification:' || json_array(?, ?), '1'
          WHERE NOT EXISTS (
            SELECT 1 FROM bot_home_dispatch_requests WHERE home_id = ? AND source_message_id = ?
          ) ON CONFLICT(key) DO NOTHING
        `)
            .run(homeId, sourceMessageId, homeId, sourceMessageId).changes === 1,
      ),
    begin: (homeId: string, sourceMessageId: string, requestKey: string) =>
      op("beginHomeDispatch", () => {
        const insert = db
          .prepare(`
          INSERT INTO bot_home_dispatch_requests(home_id, source_message_id, request_key)
          VALUES (?, ?, ?) ON CONFLICT(home_id, request_key) DO NOTHING
        `)
          .run(homeId, sourceMessageId, requestKey);
        if (insert.changes === 0) throw new Error("This Home launch request key was already used.");
      }),
    reserve: (homeId: string, requestKey: string, nativeThreadId: string, projectId: string) =>
      op("reserveHomeDispatch", () => {
        const updated = db
          .prepare(`
          UPDATE bot_home_dispatch_requests SET native_thread_id = ?, project_id = ?
          WHERE home_id = ? AND request_key = ?
            AND (native_thread_id IS NULL OR (native_thread_id = ? AND project_id = ?))
        `)
          .run(nativeThreadId, projectId, homeId, requestKey, nativeThreadId, projectId);
        if (
          updated.changes === 0 &&
          db
            .prepare(
              "SELECT 1 FROM bot_home_dispatch_requests WHERE home_id = ? AND request_key = ?",
            )
            .get(homeId, requestKey)
        ) {
          throw new Error(
            "This Home launch request already reserved a different session or project.",
          );
        }
      }),
    list: (homeId: string, sourceMessageId: string) =>
      op("listHomeDispatches", () =>
        db
          .prepare(`
          SELECT request_key, native_thread_id, project_id FROM bot_home_dispatch_requests
          WHERE home_id = ? AND source_message_id = ? ORDER BY rowid
        `)
          .all(homeId, sourceMessageId)
          .map((row) => ({
            requestKey: String(row.request_key),
            nativeThreadId: row.native_thread_id === null ? null : String(row.native_thread_id),
            projectId: row.project_id === null ? null : String(row.project_id),
          })),
      ),
  };
}
