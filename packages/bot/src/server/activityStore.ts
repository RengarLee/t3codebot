// @effect-diagnostics nodeBuiltinImport:off -- The Bot ledger uses its private SQLite connection.
import type * as NodeSqlite from "node:sqlite";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  BotActivitySchema,
  DREAM_TITLE_PREFIX,
  SKILL_REVIEW_TITLE_PREFIX,
  type BotActivity,
  type BotActivityRequestSchema,
  type BotSessionReceipt,
} from "../contracts.ts";
import type { BotStoreError } from "./db.ts";
import { makeActivityDay } from "./activityDay.ts";
import type { BotHostThreadInfo, BotHostThreadRunResult } from "./host.ts";

export const ACTIVITY_MIGRATION = `
  ALTER TABLE bot_session_receipts ADD COLUMN structured INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE bot_dispatches(thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, project_id TEXT NOT NULL, parent_id TEXT NOT NULL);
  CREATE TABLE bot_activity_threads(thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, project_id TEXT,
    project_title TEXT, title TEXT NOT NULL, branch TEXT, created_at TEXT, settled_at TEXT,
    deleted INTEGER NOT NULL DEFAULT 0, maintenance TEXT);
  CREATE INDEX bot_activity_by_bot ON bot_activity_threads(bot_id, created_at DESC);
  CREATE TABLE bot_activity_runs(run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    status TEXT NOT NULL, requested_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, duration_ms INTEGER NOT NULL,
    provider TEXT, model TEXT, schedule_id TEXT, schedule_title TEXT, no_action INTEGER NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER, token_status TEXT NOT NULL,
    receipt_json TEXT, structured INTEGER NOT NULL);
  CREATE INDEX bot_activity_by_thread ON bot_activity_runs(thread_id, ordinal DESC);
  INSERT INTO bot_activity_threads(thread_id,bot_id,title) SELECT thread_id,bot_id,thread_id FROM bot_session_receipts;
`;

export function maintenanceKind(title: string): BotActivity["maintenanceKind"] {
  if (title === "Update memory") return "update_memory";
  if (title === "Update working folders") return "update_working_folders";
  if (title.startsWith(DREAM_TITLE_PREFIX) || title === "Memory tidy-up") return "memory_tidy";
  return title.startsWith(SKILL_REVIEW_TITLE_PREFIX) ? "skill_review" : null;
}

const decodeActivity = Schema.decodeUnknownSync(BotActivitySchema);
type Request = typeof BotActivityRequestSchema.Type;

export function makeActivityStore(
  db: NodeSqlite.DatabaseSync,
  op: <A>(name: string, f: () => A) => Effect.Effect<A, BotStoreError>,
) {
  return {
    day: makeActivityDay(db, op),
    registerDispatch: (threadId: string, botId: string, projectId: string, parentId: string) =>
      op("registerDispatch", () => {
        db.prepare(
          "INSERT INTO bot_dispatches VALUES (?,?,?,?) ON CONFLICT(thread_id) DO NOTHING",
        ).run(threadId, botId, projectId, parentId);
      }),
    dispatchOwner: (threadId: string) =>
      op(
        "dispatchOwner",
        () =>
          db.prepare("SELECT bot_id FROM bot_dispatches WHERE thread_id=?").get(threadId)
            ?.bot_id as string | undefined,
      ),
    dispatchParents: () =>
      op("dispatchParents", () =>
        db
          .prepare("SELECT thread_id, parent_id FROM bot_dispatches")
          .all()
          .map((row) => ({ threadId: String(row.thread_id), parentId: String(row.parent_id) })),
      ),
    crossThreadIds: (botId?: string) =>
      op("crossThreadIds", () =>
        db
          .prepare(`SELECT d.thread_id FROM bot_dispatches d LEFT JOIN bot_activity_threads t USING(thread_id)
        WHERE coalesce(t.deleted,0)=0 AND (? IS NULL OR d.bot_id=?)`)
          .all(botId ?? null, botId ?? null)
          .map((row) => String(row.thread_id)),
      ),
    recentSettledDispatches: (botId: string) =>
      op("recentSettledDispatches", () =>
        db
          .prepare(`SELECT d.thread_id, d.project_id FROM bot_dispatches d JOIN bot_activity_threads t USING(thread_id)
          WHERE d.bot_id=? AND t.deleted=0 AND t.settled_at IS NOT NULL
          ORDER BY t.settled_at DESC, d.thread_id LIMIT 50`)
          .all(botId)
          .map((row) => ({ threadId: String(row.thread_id), projectId: String(row.project_id) })),
      ),
    hasRun: (runId: string, status: string | null) =>
      op("hasRun", () =>
        Boolean(
          db
            .prepare(
              "SELECT 1 FROM bot_activity_runs WHERE run_id=? AND status=? AND ended_at IS NOT NULL",
            )
            .get(runId, status),
        ),
      ),
    observeThread: (
      botId: string,
      thread: BotHostThreadInfo,
      maintenance: BotActivity["maintenanceKind"],
    ) =>
      op("observeThread", () => {
        db.prepare(`INSERT INTO bot_activity_threads(thread_id, bot_id, project_id,project_title,title,branch,created_at,settled_at,maintenance)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET project_id=excluded.project_id,
          project_title=coalesce(excluded.project_title,project_title),title=excluded.title,branch=excluded.branch,
          created_at=coalesce(created_at,excluded.created_at),settled_at=excluded.settled_at,maintenance=coalesce(maintenance,excluded.maintenance)`).run(
          thread.threadId,
          botId,
          thread.projectId,
          thread.projectTitle ?? null,
          thread.title,
          thread.branch ?? null,
          thread.createdAt ?? null,
          thread.settledAt ?? null,
          maintenance,
        );
      }),
    hiddenTickets: (ids: readonly string[]) =>
      op(
        "hiddenTickets",
        () =>
          new Set(
            db
              .prepare(
                `SELECT t.thread_id FROM bot_activity_threads t WHERE t.thread_id IN (SELECT value FROM json_each(?)) AND (maintenance IS NOT NULL OR (SELECT no_action FROM bot_activity_runs WHERE thread_id=t.thread_id ORDER BY ordinal DESC LIMIT 1)=1)`,
              )
              .all(JSON.stringify(ids))
              .map((row) => String(row.thread_id)),
          ),
      ),
    markDeleted: (threadId: string) =>
      op("markDeleted", () => {
        db.prepare("UPDATE bot_activity_threads SET deleted=1 WHERE thread_id=?").run(threadId);
      }),
    observeRun: (
      run: BotHostThreadRunResult,
      receipt: BotSessionReceipt | null,
      structured: boolean,
    ) =>
      op("observeRun", () => {
        const a = run.activity;
        if (!a) return;
        const duration =
          a.startedAt && a.endedAt
            ? Math.max(0, Date.parse(a.endedAt) - Date.parse(a.startedAt))
            : 0;
        db.prepare(`INSERT INTO bot_activity_runs(run_id,thread_id,ordinal,status,requested_at,started_at,ended_at,duration_ms,
        provider,model,schedule_id,schedule_title,no_action,input_tokens,output_tokens,cache_read,cache_write,token_status,receipt_json,structured)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,
        started_at=excluded.started_at, ended_at=excluded.ended_at, duration_ms=excluded.duration_ms, model=excluded.model,
        no_action=excluded.no_action,input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,
        cache_read=excluded.cache_read,cache_write=excluded.cache_write,token_status=excluded.token_status,
        receipt_json=coalesce(excluded.receipt_json,receipt_json),structured=max(structured,excluded.structured)`).run(
          run.runId,
          run.threadId,
          a.ordinal,
          run.status ?? "unknown",
          a.requestedAt,
          a.startedAt,
          a.endedAt,
          duration,
          a.provider,
          a.model,
          run.scheduledTaskId ?? null,
          a.scheduledTaskTitle,
          Number(
            run.scheduledTaskId !== undefined &&
              run.status === "completed" &&
              run.assistantText?.trim() === "NO_ACTION" &&
              !structured,
          ),
          a.inputTokens,
          a.outputTokens,
          a.cacheReadTokens,
          a.cacheWriteTokens,
          a.tokenStatus,
          receipt
            ? JSON.stringify({
                status: receipt.status,
                outcome: receipt.outcome,
                artifacts: receipt.artifacts,
                domains: receipt.domains ?? [],
                skills: receipt.skills ?? [],
              })
            : null,
          Number(structured),
        );
      }),
    list: (request: Request) =>
      op("listActivity", () => {
        const rows = db
          .prepare(`WITH runs AS (
        SELECT r.*, CASE WHEN schedule_id IS NULL THEN thread_id ELSE 'scheduled:' || run_id END AS activity_id
        FROM bot_activity_runs r JOIN bot_activity_threads t USING(thread_id) WHERE t.bot_id=?
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY activity_id ORDER BY ordinal DESC) AS rank FROM runs
      ), totals AS (
        SELECT activity_id, min(coalesce(started_at,requested_at)) AS first_start, max(ended_at) AS last_end,
          sum(duration_ms) AS duration,sum(input_tokens) AS inputs,sum(output_tokens) AS outputs,
          sum(cache_read) AS reads,sum(cache_write) AS writes,
          CASE WHEN max(token_status!='unavailable')=0 THEN 'unavailable' WHEN min(token_status='exact')=1 THEN 'exact' ELSE 'partial' END AS coverage
        FROM runs GROUP BY activity_id
      ), entries AS (
        SELECT coalesce(r.activity_id,t.thread_id) AS id,t.bot_id AS botId,t.thread_id AS threadId,t.title,t.project_id AS projectId,
          t.project_title AS projectTitle,t.branch,t.maintenance AS maintenanceKind,
          CASE WHEN maintenance IS NOT NULL THEN 'maintenance' WHEN r.schedule_id IS NOT NULL THEN 'scheduled'
            WHEN d.thread_id IS NOT NULL THEN 'cross_project' ELSE 'session' END AS kind,
          r.schedule_id AS scheduledTaskId,r.schedule_title AS scheduledTaskTitle,t.settled_at AS settledAt,t.deleted AS threadDeleted,
          r.provider,r.model,coalesce(g.first_start,t.created_at) AS startedAt,g.last_end AS endedAt,coalesce(g.duration,0) AS activeDurationMs,
          g.inputs AS inputTokens,g.outputs AS outputTokens,g.reads AS cacheReadTokens,g.writes AS cacheWriteTokens,
          CASE WHEN g.inputs IS NOT NULL OR g.outputs IS NOT NULL THEN coalesce(g.inputs,0)+coalesce(g.outputs,0) END AS totalTokens,
          coalesce(g.coverage,'unavailable') AS tokenStatus,r.status AS runStatus,r.no_action,
          coalesce(b.status,json_extract(r.receipt_json,'$.status')) AS receiptStatus,
          (SELECT json_extract(previous.receipt_json,'$.status') FROM runs previous WHERE previous.activity_id=r.activity_id
            AND previous.structured=1 ORDER BY previous.ordinal DESC LIMIT 1) AS lastReceiptStatus,
          coalesce(b.outcome,json_extract(r.receipt_json,'$.outcome')) AS outcome,
          coalesce(json_extract(r.receipt_json,'$.artifacts'),b.artifacts_json,'[]') AS artifacts,
          coalesce(json_extract(r.receipt_json,'$.domains'),b.domains_json,'[]') AS domains,
          coalesce(json_extract(r.receipt_json,'$.skills'),b.skills_json,'[]') AS skills,
          coalesce(nullif(r.structured,0),b.structured,0) AS hasStructuredReceipt
        FROM bot_activity_threads t LEFT JOIN ranked r ON r.thread_id=t.thread_id AND r.rank=1
        LEFT JOIN totals g ON g.activity_id=r.activity_id LEFT JOIN bot_dispatches d ON d.thread_id=t.thread_id
        LEFT JOIN bot_session_receipts b ON b.thread_id=t.thread_id AND (r.run_id IS NULL OR b.run_id=r.run_id OR
          (b.run_id IS NULL AND b.received_at>=r.requested_at AND r.ordinal=(SELECT max(latest.ordinal) FROM bot_activity_runs latest WHERE latest.thread_id=t.thread_id)))
        WHERE t.bot_id=? AND NOT EXISTS (SELECT 1 FROM bot_homes h WHERE h.home_thread_id=t.thread_id)
      ) SELECT * FROM entries WHERE ? IS NULL OR (coalesce(startedAt,''),id)<(?,?)
        ORDER BY coalesce(startedAt,'') DESC,id DESC LIMIT 51`)
          .all(
            request.botId,
            request.botId,
            request.cursor?.id ?? null,
            request.cursor?.startedAt ?? "",
            request.cursor?.id ?? "",
          );
        const entries = rows.slice(0, 50).map((row) => {
          const receipt = row.receiptStatus;
          const state = row.no_action
            ? "no_action"
            : row.settledAt
              ? "settled"
              : row.runStatus === "failed"
                ? "failed"
                : row.runStatus === "interrupted" || row.runStatus === "cancelled"
                  ? "cancelled"
                  : receipt === "needs_decision"
                    ? receipt
                    : row.runStatus && row.runStatus !== "completed"
                      ? "running"
                      : receipt === "done" || (!receipt && row.runStatus === "completed")
                        ? "awaiting_confirmation"
                        : (receipt ?? "idle");
          return decodeActivity({
            ...row,
            lifecycleState: state,
            lastReceiptStatus: row.lastReceiptStatus ?? (row.hasStructuredReceipt ? receipt : null),
            hasStructuredReceipt: Boolean(row.hasStructuredReceipt),
            threadDeleted: Boolean(row.threadDeleted),
            artifacts: JSON.parse(String(row.artifacts)),
            domains: JSON.parse(String(row.domains)),
            skills: JSON.parse(String(row.skills)),
          });
        });
        const last = entries.at(-1);
        return {
          entries,
          nextCursor:
            rows.length > 50 && last ? { id: last.id, startedAt: last.startedAt ?? "" } : null,
        };
      }),
  };
}
