// @effect-diagnostics nodeBuiltinImport:off -- Activity reads the Bot's private SQLite ledger.
import type * as NodeSqlite from "node:sqlite";
import { OrchestrationV2RunStatus } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  BOT_ACTIVITY_DAY_WAIT_LIMIT,
  BotActivityDayRunSchema,
  type BotActivityDayPage,
  type BotActivityDayRequest,
} from "../contracts.ts";
import type { BotStoreError } from "./db.ts";
import type { BotHostError, BotHostOrchestrationShape } from "./host.ts";

const pageSize = 64;
const activeStatuses = "('preparing','queued','starting','running','waiting')";
const mayCrossUtcMidnight =
  "ended_at IS NULL OR substr(requested_at, 1, 10) != substr(ended_at, 1, 10)";
const latestPossibleEnd = `coalesce(ended_at, CASE WHEN status IN ${activeStatuses}
  THEN '9999-12-31T23:59:59.999Z' ELSE coalesce(started_at, requested_at) END)`;
export const ACTIVITY_DAY_MIGRATION = `
  CREATE INDEX bot_activity_day_start ON bot_activity_runs(requested_at, run_id);
  CREATE INDEX bot_activity_day_carry ON bot_activity_runs(${latestPossibleEnd})
    WHERE ${mayCrossUtcMidnight};
`;

const pageSelect = (index: string) => `
  SELECT r.run_id AS runId, r.thread_id AS threadId, d.parent_id AS parentThreadId,
    t.title, t.deleted AS threadDeleted, r.ordinal, r.requested_at AS requestedAt,
    r.started_at AS startedAt, r.ended_at AS completedAt,
    CASE WHEN t.deleted AND r.ended_at IS NULL AND r.status IN ${activeStatuses}
      THEN 'unknown' ELSE r.status END AS status
  FROM bot_activity_runs r INDEXED BY ${index}
  CROSS JOIN bot_activity_threads t ON t.thread_id = r.thread_id
  LEFT JOIN bot_dispatches d ON d.thread_id = r.thread_id AND d.bot_id = t.bot_id
  WHERE t.bot_id = @botId
    AND r.thread_id NOT IN (SELECT home_thread_id FROM bot_homes WHERE home_thread_id IS NOT NULL)
    AND r.requested_at < @endAt AND r.requested_at <= @now
    AND (r.requested_at >= @startAt OR r.ended_at > @startAt OR
      (r.ended_at IS NULL AND (r.started_at >= @startAt OR
        (t.deleted = 0 AND r.status IN ${activeStatuses} AND @now > @startAt))))
`;
const daySql = `
  ${pageSelect("bot_activity_day_start")}
    AND (r.requested_at,r.run_id) > (max(@utcMidnight,@cursorAt), CASE WHEN @cursorAt >= @utcMidnight THEN @cursorId ELSE '' END)
  UNION ALL
  ${pageSelect("bot_activity_day_carry")} AND @cursorAt < @utcMidnight AND r.requested_at < @utcMidnight
    AND (r.requested_at,r.run_id) > (@cursorAt,@cursorId)
    AND (${mayCrossUtcMidnight}) AND ${latestPossibleEnd} >= @startAt
  ORDER BY requestedAt, runId LIMIT ${pageSize + 1}
`;
const decodeRun = Schema.decodeUnknownSync(BotActivityDayRunSchema);
const isRunStatus = Schema.is(OrchestrationV2RunStatus);

export function makeActivityDay(
  db: NodeSqlite.DatabaseSync,
  op: <A>(name: string, f: () => A) => Effect.Effect<A, BotStoreError>,
) {
  return Effect.fn("BotStore.activity.day")(function* (
    input: BotActivityDayRequest,
    readEvidence?: BotHostOrchestrationShape["readActivityDayEvidence"],
  ): Effect.fn.Return<BotActivityDayPage, BotStoreError | BotHostError> {
    const now = DateTime.formatIso(yield* DateTime.now);
    if (input.startAt > now) return { runs: [], nextCursor: null };
    const rows = yield* op("readActivityDay", () =>
      db.prepare(daySql).all({
        botId: input.botId,
        startAt: input.startAt,
        endAt: input.endAt,
        utcMidnight: input.startAt.slice(0, 10) + "T00:00:00.000Z",
        cursorAt: input.cursor?.requestedAt ?? "",
        cursorId: input.cursor?.runId ?? "",
        now,
      }),
    );
    const page = rows.slice(0, pageSize);
    const evidence =
      readEvidence && page.length > 0
        ? yield* readEvidence({
            runIds: page.map((r) => String(r.runId)),
            startAt: input.startAt,
            endAt: input.endAt,
          })
        : [];
    const byRun = new Map(evidence.map((entry) => [entry.runId, entry]));
    const runs = yield* op("decodeActivityDay", () =>
      page.map((row) => {
        const metadata = byRun.get(String(row.runId));
        const waits = metadata?.waits ?? [];
        return decodeRun({
          ...row,
          parentThreadId: row.parentThreadId ?? metadata?.parentThreadId ?? null,
          threadDeleted: Boolean(row.threadDeleted),
          status: isRunStatus(row.status) ? row.status : "unknown",
          workStartedAt: metadata?.workStartedAt ?? null,
          waits: waits.slice(0, BOT_ACTIVITY_DAY_WAIT_LIMIT),
          waitsTruncated:
            Boolean(metadata?.waitsTruncated) || waits.length > BOT_ACTIVITY_DAY_WAIT_LIMIT,
        });
      }),
    );
    const last = runs.at(-1);
    return {
      runs,
      nextCursor:
        rows.length > pageSize && last
          ? { requestedAt: last.requestedAt, runId: last.runId }
          : null,
    };
  });
}
