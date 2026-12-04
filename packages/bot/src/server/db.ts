// @effect-diagnostics nodeBuiltinImport:off -- Isolated bot SQLite store backed by built-in node:sqlite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  BOT_SESSION_RECEIPT_JSON_SCHEMA,
  DEFAULT_SKILL_REVIEW_SETTINGS,
  MAIN_BOT_ID,
  type BotHomeRecord,
  type BotSessionReceipt,
  type SkillReviewSettings,
  type SkillTrigger,
} from "../contracts.ts";
import { BotServerHost, type BotDeliveryMemoryContext } from "./host.ts";
import {
  BAN_IDS_BY_REF_SQL,
  MEMORY_BAN_FIELDS,
  MEMORY_MIGRATION_SQL,
  formatShortId,
  makeMemoryStore,
  type MemoryBan,
  type NewMemoryBan,
  type MemoryStoreShape,
} from "./memoryStore.ts";
import { ACTIVITY_MIGRATION, makeActivityStore } from "./activityStore.ts";
import { ACTIVITY_DAY_MIGRATION } from "./activityDay.ts";
import { HOME_DISPATCH_MIGRATION, makeHomeDispatchStore } from "./homeDispatchStore.ts";
import { resolveBotStoragePaths } from "./storage.ts";

/** Where a bot's sessions live: its T3 project and its Home thread there. */
export interface BotHome {
  readonly projectId: string;
  readonly homeThreadId: string | null;
}

export interface HomeMessageKey {
  readonly threadId: string;
  readonly messageId: string;
  readonly commandId: string;
}

export interface HomeHandoffCandidate extends HomeMessageKey {
  readonly runId: string | null;
}

/**
 * One row of a skill's history. `scopeKey` is `shared` or `bot:<id>`; `content` is null when the
 * skill was deleted at this revision (a tombstone, which has an empty `contentHash`).
 */
export interface SkillRevisionRecord {
  readonly scopeKey: string;
  readonly skill: string;
  readonly revision: number;
  readonly parentRevision: number | null;
  readonly content: string | null;
  readonly contentHash: string;
  readonly trigger: SkillTrigger;
  readonly reason: string;
  readonly threadId: string | null;
  readonly botId: string | null;
  readonly suggestionId: string | null;
  readonly createdAt: string;
}

export type NewSkillRevision = Omit<SkillRevisionRecord, "createdAt">;

/** A revision without its content, for listing a long history cheaply. */
export type SkillRevisionHeader = Omit<SkillRevisionRecord, "content"> & {
  readonly deleted: boolean;
};

export type SkillSuggestionStatus = "pending" | "accepted" | "dismissed";

export interface SkillSuggestionRecord {
  readonly id: string;
  readonly scopeKey: string;
  readonly skill: string;
  readonly action: "create" | "update";
  readonly signal: "correction" | "technique" | "outdated_skill";
  readonly message: string;
  readonly threadId: string | null;
  readonly botId: string;
  readonly status: SkillSuggestionStatus;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export type NewSkillSuggestion = Omit<SkillSuggestionRecord, "status" | "createdAt" | "decidedAt">;

/** Where background review of one chat stopped, and how many runs finished since. */
export interface SkillReviewCursorRecord {
  readonly threadId: string;
  readonly botId: string;
  /** The last message a review read; null before the first review. */
  readonly lastMessageId: string | null;
  readonly pendingRuns: number;
  readonly updatedAt: string;
}

/** A review in flight, kept so its output can be matched after a restart. */
export interface SkillReviewRecord {
  readonly reviewThreadId: string;
  readonly botId: string;
  readonly reviewedThreadId: string;
  /** The last message the review was shown. */
  readonly uptoMessageId: string;
  readonly createdAt: string;
}

export type NewSkillReview = Omit<SkillReviewRecord, "createdAt">;

/** The validated receipt a session last handed back, keyed by its T3 thread id. */
export interface BotSessionReceiptRecord extends BotSessionReceipt {
  readonly hasStructuredReceipt: boolean;
  readonly threadId: string;
  readonly receivedAt: string;
  readonly runId?: string;
}

export type BotBanAction = MemoryBan["action"];
export type BotBan = Omit<MemoryBan, "id"> & { readonly id: string };
export type NewBotBan = NewMemoryBan;

const HomeNoticeRow = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  kind: Schema.Literals(["delivery", "urgent", "reminder"]),
  title: Schema.String,
  text: Schema.String,
  outcome: Schema.Literals(["completed", "failed", "updated"]),
  availableAt: Schema.Number,
  batchId: Schema.NullOr(Schema.String),
});
const decodeHomeNotices = Schema.decodeUnknownSync(Schema.Array(HomeNoticeRow));
export type BotHomeNotice = typeof HomeNoticeRow.Type;

export class BotStoreError extends Schema.TaggedError<
  BotStoreError,
  { readonly brand: unique symbol }
>()("BotStoreError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `BotStore.${this.operation}: ${this.detail}`;
  }
}

export interface BotStoreShape {
  readonly activity: ReturnType<typeof makeActivityStore>;
  readonly homeDispatches: ReturnType<typeof makeHomeDispatchStore>;
  readonly sqlitePath: string;
  readonly memory: MemoryStoreShape;
  readonly getHome: (botId: string) => Effect.Effect<BotHomeRecord | null, BotStoreError>;
  readonly getHomesByBot: () => Effect.Effect<ReadonlyMap<string, BotHome>, BotStoreError>;
  readonly isHomeThread: (threadId: string) => Effect.Effect<boolean, BotStoreError>;
  readonly homeHandoffKeys: (
    threadId: string,
  ) => Effect.Effect<
    ReadonlyArray<HomeHandoffCandidate & { readonly slot: "current" | "previous" }>,
    BotStoreError
  >;
  readonly stageHomeHandoff: (
    key: HomeMessageKey,
    text: string,
    keep: HomeHandoffCandidate | null,
  ) => Effect.Effect<boolean, BotStoreError>;
  readonly bindHomeHandoffRun: (
    key: HomeMessageKey,
    runId: string,
  ) => Effect.Effect<void, BotStoreError>;
  readonly readHomeHandoffs: (
    threadId: string,
    messageId: string,
    runId: string,
  ) => Effect.Effect<
    ReadonlyArray<{
      readonly commandId: string;
      readonly runId: string | null;
      readonly text: string;
    }>,
    BotStoreError
  >;
  readonly upsertHome: (
    botId: string,
    input: { readonly homeThreadId: string | null; readonly projectId: string | null },
  ) => Effect.Effect<BotHomeRecord, BotStoreError>;
  readonly upsertSessionReceipt: (
    botId: string,
    threadId: string,
    receipt: BotSessionReceipt,
    runId?: string,
    structured?: boolean,
  ) => Effect.Effect<void, BotStoreError>;
  readonly listSessionReceipts: (
    botId: string,
    threadIds?: readonly string[],
  ) => Effect.Effect<ReadonlyArray<BotSessionReceiptRecord>, BotStoreError>;
  readonly lastDeliveryOrdinal: (threadId: string) => Effect.Effect<number, BotStoreError>;
  readonly recordDeliveryMemory: (
    threadId: string,
    deliveryId: string,
    recalled: readonly string[],
    context: BotDeliveryMemoryContext | null,
  ) => Effect.Effect<void, BotStoreError>;
  readonly readDeliveryTallies: (ids: readonly string[]) => Effect.Effect<
    ReadonlyArray<{
      readonly deliveryId: string;
      readonly recalled: ReadonlyArray<string>;
      readonly saved: ReadonlyArray<string>;
    }>,
    BotStoreError
  >;
  readonly getSetting: (key: string) => Effect.Effect<string | null, BotStoreError>;
  /** `null` deletes the key. */
  readonly setSetting: (key: string, value: string | null) => Effect.Effect<void, BotStoreError>;
  readonly listSettings: (
    prefix: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly key: string; readonly value: string }>,
    BotStoreError
  >;
  readonly queueHomeNotice: (
    notice: Omit<BotHomeNotice, "batchId">,
  ) => Effect.Effect<void, BotStoreError>;
  readonly hasHomeDeliveryNotices: (
    ids: readonly string[],
  ) => Effect.Effect<boolean, BotStoreError>;
  readonly readyHomeNotices: (
    now: number,
  ) => Effect.Effect<readonly BotHomeNotice[], BotStoreError>;
  readonly reserveHomeNotices: (
    batchId: string,
    ids: readonly string[],
  ) => Effect.Effect<void, BotStoreError>;
  readonly finishHomeNotices: (ids: readonly string[]) => Effect.Effect<void, BotStoreError>;
  readonly cancelHomeReminders: (
    threadId: string,
    availableAfter: number,
    keepId?: string,
  ) => Effect.Effect<void, BotStoreError>;
  /** Fails when `(scopeKey, skill, revision)` already exists, so two writers cannot both claim a number. */
  readonly insertSkillRevision: (
    input: NewSkillRevision,
  ) => Effect.Effect<SkillRevisionRecord, BotStoreError>;
  readonly getSkillRevision: (
    scopeKey: string,
    skill: string,
    revision: number,
  ) => Effect.Effect<SkillRevisionRecord | null, BotStoreError>;
  readonly latestSkillRevision: (
    scopeKey: string,
    skill: string,
  ) => Effect.Effect<SkillRevisionRecord | null, BotStoreError>;
  /** The newest revision of every skill in the scope, deleted ones included. */
  readonly listLatestSkillRevisions: (
    scopeKey: string,
  ) => Effect.Effect<ReadonlyArray<SkillRevisionRecord>, BotStoreError>;
  /** Newest first. */
  readonly listSkillRevisions: (
    scopeKey: string,
    skill: string,
  ) => Effect.Effect<ReadonlyArray<SkillRevisionHeader>, BotStoreError>;
  /** A suggestion with this id already stored is returned as is, so re-reading an inbox file is safe. */
  readonly insertSkillSuggestion: (
    input: NewSkillSuggestion,
  ) => Effect.Effect<SkillSuggestionRecord, BotStoreError>;
  readonly getSkillSuggestion: (
    id: string,
  ) => Effect.Effect<SkillSuggestionRecord | null, BotStoreError>;
  /** Newest first. */
  readonly listSkillSuggestions: (
    status: SkillSuggestionStatus,
  ) => Effect.Effect<ReadonlyArray<SkillSuggestionRecord>, BotStoreError>;
  /** Only a pending suggestion changes; any other is returned untouched. Null when unknown. */
  readonly decideSkillSuggestion: (
    id: string,
    status: "accepted" | "dismissed",
  ) => Effect.Effect<SkillSuggestionRecord | null, BotStoreError>;
  /** The newest suggestions this bot made, any status, for the review prompt. */
  readonly listBotSkillSuggestions: (
    botId: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<SkillSuggestionRecord>, BotStoreError>;
  readonly getSkillReviewCursor: (
    threadId: string,
  ) => Effect.Effect<SkillReviewCursorRecord | null, BotStoreError>;
  /** Counts a finished run once, creating the cursor on the first run. Returns null for duplicates. */
  readonly bumpSkillReviewCursor: (
    threadId: string,
    botId: string,
    runId: string,
  ) => Effect.Effect<SkillReviewCursorRecord | null, BotStoreError>;
  /** Moves the cursor to `lastMessageId` (null keeps the old one) and zeroes the run count. */
  readonly advanceSkillReviewCursor: (
    threadId: string,
    botId: string,
    lastMessageId: string | null,
  ) => Effect.Effect<SkillReviewCursorRecord, BotStoreError>;
  /** Chats with runs nobody reviewed yet, newest activity first; one bot's when `botId` is given. */
  readonly listSkillReviewCursors: (
    botId?: string,
  ) => Effect.Effect<ReadonlyArray<SkillReviewCursorRecord>, BotStoreError>;
  readonly deleteSkillReviewCursor: (threadId: string) => Effect.Effect<void, BotStoreError>;
  /** A review already stored for this thread is kept as is. */
  readonly insertSkillReview: (
    input: NewSkillReview,
  ) => Effect.Effect<SkillReviewRecord, BotStoreError>;
  readonly getSkillReview: (
    reviewThreadId: string,
  ) => Effect.Effect<SkillReviewRecord | null, BotStoreError>;
  readonly deleteSkillReview: (reviewThreadId: string) => Effect.Effect<void, BotStoreError>;
  /** Oldest first. */
  readonly listActiveBans: () => Effect.Effect<ReadonlyArray<BotBan>, BotStoreError>;
  /** Null, writing nothing, when an active ban with the same action and target exists. */
  readonly addBan: (input: NewBotBan) => Effect.Effect<BotBan | null, BotStoreError>;
  /** Marks active bans void and returns how many changed. */
  readonly voidBans: (ids: ReadonlyArray<string>) => Effect.Effect<number, BotStoreError>;
  readonly getSkillReviewSettings: () => Effect.Effect<SkillReviewSettings, BotStoreError>;
  readonly setSkillReviewSettings: (
    settings: SkillReviewSettings,
  ) => Effect.Effect<SkillReviewSettings, BotStoreError>;
}

export class BotStore extends Context.Service<BotStore, BotStoreShape>()(
  "@t3tools/bot/server/db/BotStore",
) {}

export const botStoreLayer = (stateDir: string) =>
  Layer.effect(
    BotStore,
    resolveBotStoragePaths(stateDir).pipe(
      Effect.flatMap((paths) => openBotStore(paths.sqlitePath)),
    ),
  );

/** Reserve ownership before the host can publish thread.created. Only a native thread is visible as a ticket. */
export const prepareBotLaunch = Effect.fn("bot.prepareLaunch")(function* (
  callerId: string | undefined,
  threadId: string,
  projectId: string,
  input: {
    readonly clientRequestId?: string | undefined;
    readonly message?: string | undefined;
    readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  },
) {
  if (callerId === undefined) return input;
  const store = yield* Effect.serviceOption(BotStore);
  if (store._tag === "None") return input;
  const home = yield* store.value.getHome(MAIN_BOT_ID);
  if (home?.homeThreadId !== callerId) return input;
  if (input.clientRequestId !== undefined) {
    yield* store.value.homeDispatches.reserve(callerId, input.clientRequestId, threadId, projectId);
  }
  if (home.projectId !== projectId) {
    yield* store.value.activity.registerDispatch(threadId, MAIN_BOT_ID, projectId, callerId);
  }
  if (!input.message?.trim()) return input;
  return {
    message: input.message.trimStart().startsWith("[Bot session]")
      ? input.message
      : `[Bot session] ${input.message}`,
    outputSchema: input.outputSchema ?? BOT_SESSION_RECEIPT_JSON_SCHEMA,
  };
});

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

// One Home message can dispatch multiple tasks. Only an unambiguous source turn can credit a later review.
const indexDeliverySources = (filter: string) => `
  INSERT INTO bot_settings(key, value)
  SELECT 'memory-delivery-source:' || json_extract(s.value, '$.messageId'),
         json_array(d.thread_id, json_extract(s.value, '$.ordinal'))
  FROM bot_delivery_memory d, json_each(d.sources_json) s WHERE ${filter}
  ON CONFLICT(key) DO UPDATE SET value = '' WHERE value <> excluded.value;`;

const MIGRATIONS: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "init_bot_homes_tasks_cards",
    sql: `
      CREATE TABLE IF NOT EXISTS bot_homes (
        bot_id TEXT PRIMARY KEY,
        home_thread_id TEXT,
        project_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_tasks (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        child_thread_id TEXT,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'waiting_user', 'completed', 'archived')),
        latest_decision TEXT,
        latest_summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_bot_tasks_bot_status
        ON bot_tasks (bot_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS bot_home_cards (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        task_id TEXT REFERENCES bot_tasks(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('task_dispatched', 'task_decision', 'task_status')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_home_cards_bot_created
        ON bot_home_cards (bot_id, created_at DESC);
    `,
  },
  {
    version: 2,
    name: "idx_bot_tasks_child_thread",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_child_thread
        ON bot_tasks (child_thread_id)
        WHERE child_thread_id IS NOT NULL;
    `,
  },
  {
    version: 3,
    name: "drop_tasks_and_cards",
    sql: `
      DROP TABLE IF EXISTS bot_home_cards;
      DROP TABLE IF EXISTS bot_tasks;
    `,
  },
  {
    version: 4,
    name: "session_receipts",
    sql: `
      CREATE TABLE IF NOT EXISTS bot_session_receipts (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('done', 'blocked', 'needs_decision')),
        outcome TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_session_receipts_bot
        ON bot_session_receipts (bot_id, received_at DESC);

      DROP TABLE IF EXISTS bot_session_summaries;
    `,
  },
  {
    version: 5,
    name: "session_receipt_waiting_user",
    sql: `
      CREATE TABLE bot_session_receipts_next (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('done', 'blocked', 'needs_decision', 'waiting_user')),
        outcome TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      INSERT INTO bot_session_receipts_next SELECT * FROM bot_session_receipts;
      DROP TABLE bot_session_receipts;
      ALTER TABLE bot_session_receipts_next RENAME TO bot_session_receipts;
      CREATE INDEX idx_bot_session_receipts_bot ON bot_session_receipts (bot_id, received_at DESC);
    `,
  },
  {
    version: 6,
    name: "skill_revisions_and_suggestions",
    sql: `
      CREATE TABLE bot_skill_revisions (
        scope_key TEXT NOT NULL,
        skill TEXT NOT NULL,
        revision INTEGER NOT NULL,
        parent_revision INTEGER,
        content TEXT,
        content_hash TEXT NOT NULL,
        "trigger" TEXT NOT NULL
          CHECK ("trigger" IN ('builtin', 'user_manual', 'user_request', 'suggested', 'external')),
        reason TEXT NOT NULL,
        thread_id TEXT,
        bot_id TEXT,
        suggestion_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, skill, revision)
      );

      CREATE TABLE bot_skill_suggestions (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        skill TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'update')),
        signal TEXT NOT NULL CHECK (signal IN ('correction', 'technique', 'outdated_skill')),
        message TEXT NOT NULL,
        thread_id TEXT,
        bot_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'dismissed')),
        created_at TEXT NOT NULL,
        decided_at TEXT
      );

      CREATE INDEX idx_bot_skill_suggestions_status
        ON bot_skill_suggestions (status, created_at DESC);
    `,
  },
  {
    version: 7,
    name: "skill_review",
    sql: `
      CREATE TABLE bot_skill_review_cursors (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        last_message_id TEXT,
        pending_runs INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX idx_bot_skill_review_cursors_bot
        ON bot_skill_review_cursors (bot_id, updated_at DESC);

      CREATE TABLE bot_skill_reviews (
        review_thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        reviewed_thread_id TEXT NOT NULL,
        upto_message_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE bot_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 8,
    name: "memory_revisions",
    sql: `
      CREATE TABLE bot_memory_revisions (
        scope_key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        "trigger" TEXT NOT NULL
          CHECK ("trigger" IN ('review', 'user_manual', 'migration', 'external')),
        reason TEXT NOT NULL,
        thread_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, revision)
      );
    `,
  },
  {
    version: 9,
    name: "home_notices",
    sql: `
      CREATE TABLE bot_home_notices (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('delivery', 'urgent', 'reminder')),
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        outcome TEXT NOT NULL,
        available_at INTEGER NOT NULL,
        batch_id TEXT,
        finished INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_bot_home_notices_pending ON bot_home_notices (available_at)
        WHERE finished = 0;
      CREATE INDEX idx_bot_home_notices_thread ON bot_home_notices (thread_id);
    `,
  },
  {
    version: 10,
    name: "session_receipt_recalled",
    sql: `
      ALTER TABLE bot_session_receipts ADD COLUMN recalled_json TEXT NOT NULL DEFAULT '[]';
      CREATE INDEX idx_bot_memory_revisions_thread ON bot_memory_revisions (thread_id)
        WHERE thread_id IS NOT NULL;
    `,
  },
  {
    version: 11,
    name: "delivery_memory_sources",
    sql: `
      ALTER TABLE bot_session_receipts ADD COLUMN run_id TEXT;
      CREATE TABLE bot_delivery_memory (
        delivery_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER,
        recalled_json TEXT NOT NULL, sources_json TEXT NOT NULL
      );
      CREATE INDEX idx_bot_delivery_thread_ordinal ON bot_delivery_memory(thread_id, ordinal);
      CREATE TABLE bot_memory_line_changes (
        scope_key TEXT NOT NULL, revision INTEGER NOT NULL, line TEXT NOT NULL,
        source_message_id TEXT NOT NULL, added INTEGER NOT NULL,
        PRIMARY KEY (scope_key, revision, line),
        FOREIGN KEY (scope_key, revision) REFERENCES bot_memory_revisions(scope_key, revision)
      );
      CREATE INDEX idx_bot_memory_line_source ON bot_memory_line_changes(source_message_id);
    `,
  },
  {
    version: 12,
    name: "reset_escalated_retry_budgets",
    sql: `
      UPDATE bot_settings AS state SET value = json_set(value, '$.attempts', 0)
      WHERE key GLOB 'session_recovery:*' AND json_valid(value)
        AND json_extract(value, '$.attempts') > 0 AND json_extract(value, '$.silenceStop') IS NULL
        AND EXISTS (
          SELECT 1 FROM bot_home_notices n
          WHERE n.id = 'bot:receipt:' || json_extract(state.value, '$.handledRunId')
            AND state.key = 'session_recovery:' || n.thread_id AND n.outcome = 'failed'
        );
    `,
  },
  {
    version: 13,
    name: "bans",
    sql: `
      CREATE TABLE IF NOT EXISTS bot_bans (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL CHECK (action IN ('open_url', 'delete', 'send', 'pay')),
        target TEXT NOT NULL,
        rule TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'void')),
        thread_id TEXT,
        message_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_bans_status ON bot_bans (status);
    `,
  },
  {
    version: 14,
    name: "memory_v2",
    sql: `
      ALTER TABLE bot_bans RENAME TO bot_bans_before_v2;
      ${MEMORY_MIGRATION_SQL}
      INSERT INTO bot_settings(key, value)
        SELECT 'memory-ban-id:b' || rowid, id FROM bot_bans_before_v2 WHERE id IS NOT NULL;
      INSERT INTO bot_bans(id, action, target, rule, status, thread_id, message_id, created_at)
        SELECT rowid, action, target, rule, status, thread_id, message_id, created_at FROM bot_bans_before_v2;
      DROP TABLE bot_bans_before_v2;
      CREATE INDEX idx_bot_bans_status ON bot_bans(status);
    `,
  },
  {
    version: 15,
    name: "receipt_external_content",
    sql: "ALTER TABLE bot_session_receipts ADD COLUMN read_outside_content INTEGER NOT NULL DEFAULT 0",
  },
  {
    version: 16,
    name: "v2_delivery_sources",
    sql: `
      CREATE INDEX idx_bot_facts_source_message ON bot_facts(message_id) WHERE message_id IS NOT NULL;
      CREATE INDEX idx_bot_notes_source_message ON bot_notes(message_id) WHERE message_id IS NOT NULL;
      CREATE INDEX idx_bot_handback_refs ON bot_settings(value) WHERE key GLOB 'memory-handback-ref:*';
      ${indexDeliverySources("1")}
      CREATE TRIGGER bot_delivery_sources_insert AFTER INSERT ON bot_delivery_memory BEGIN
        ${indexDeliverySources("d.delivery_id = NEW.delivery_id")}
      END;
      CREATE TRIGGER bot_delivery_sources_update AFTER UPDATE OF sources_json ON bot_delivery_memory BEGIN
        ${indexDeliverySources("d.delivery_id = NEW.delivery_id")}
      END;
    `,
  },
  {
    version: 17,
    name: "skill_review_counted_runs",
    sql: `
      CREATE TABLE bot_skill_review_counted_runs (
        thread_id TEXT NOT NULL REFERENCES bot_skill_review_cursors(thread_id)
          ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        run_id TEXT NOT NULL,
        PRIMARY KEY (thread_id, run_id)
      ) WITHOUT ROWID;
    `,
  },
  { version: 18, name: "session_activity", sql: ACTIVITY_MIGRATION },
  { version: 19, name: "activity_day_indexes", sql: ACTIVITY_DAY_MIGRATION },
  {
    version: 20,
    name: "home_message_handoff",
    sql: `CREATE TABLE bot_home_handoffs (
      bot_id TEXT NOT NULL REFERENCES bot_homes(bot_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL, message_id TEXT NOT NULL, command_id TEXT NOT NULL,
      run_id TEXT, text TEXT NOT NULL, slot TEXT NOT NULL CHECK(slot IN ('current', 'previous')),
      PRIMARY KEY (bot_id, slot), UNIQUE (bot_id, command_id)
    )`,
  },
  { version: 21, name: "home_dispatch_requests", sql: HOME_DISPATCH_MIGRATION },
];

const SKILL_REVIEW_ENABLED_KEY = "skill_review_enabled";

interface RawSkillReviewCursorRow {
  readonly thread_id: string;
  readonly bot_id: string;
  readonly last_message_id: string | null;
  readonly pending_runs: number;
  readonly updated_at: string;
}

interface RawSkillReviewRow {
  readonly review_thread_id: string;
  readonly bot_id: string;
  readonly reviewed_thread_id: string;
  readonly upto_message_id: string;
  readonly created_at: string;
}

function mapSkillReviewCursorRow(row: RawSkillReviewCursorRow): SkillReviewCursorRecord {
  return {
    threadId: row.thread_id,
    botId: row.bot_id,
    lastMessageId: row.last_message_id,
    pendingRuns: row.pending_runs,
    updatedAt: row.updated_at,
  };
}

function mapSkillReviewRow(row: RawSkillReviewRow): SkillReviewRecord {
  return {
    reviewThreadId: row.review_thread_id,
    botId: row.bot_id,
    reviewedThreadId: row.reviewed_thread_id,
    uptoMessageId: row.upto_message_id,
    createdAt: row.created_at,
  };
}

interface RawSkillRevisionRow {
  readonly scope_key: string;
  readonly skill: string;
  readonly revision: number;
  readonly parent_revision: number | null;
  readonly content: string | null;
  readonly content_hash: string;
  readonly trigger: SkillTrigger;
  readonly reason: string;
  readonly thread_id: string | null;
  readonly bot_id: string | null;
  readonly suggestion_id: string | null;
  readonly created_at: string;
}

interface RawSkillSuggestionRow {
  readonly id: string;
  readonly scope_key: string;
  readonly skill: string;
  readonly action: SkillSuggestionRecord["action"];
  readonly signal: SkillSuggestionRecord["signal"];
  readonly message: string;
  readonly thread_id: string | null;
  readonly bot_id: string;
  readonly status: SkillSuggestionStatus;
  readonly created_at: string;
  readonly decided_at: string | null;
}

const SKILL_REVISION_COLUMNS = `scope_key, skill, revision, parent_revision, content, content_hash,
  "trigger" AS "trigger", reason, thread_id, bot_id, suggestion_id, created_at`;

const SKILL_SUGGESTION_COLUMNS = `id, scope_key, skill, action, signal, message, thread_id, bot_id,
  status, created_at, decided_at`;

function mapSkillRevisionRow(row: RawSkillRevisionRow): SkillRevisionRecord {
  return {
    scopeKey: row.scope_key,
    skill: row.skill,
    revision: row.revision,
    parentRevision: row.parent_revision,
    content: row.content,
    contentHash: row.content_hash,
    trigger: row.trigger,
    reason: row.reason,
    threadId: row.thread_id,
    botId: row.bot_id,
    suggestionId: row.suggestion_id,
    createdAt: row.created_at,
  };
}

function mapSkillSuggestionRow(row: RawSkillSuggestionRow): SkillSuggestionRecord {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    skill: row.skill,
    action: row.action,
    signal: row.signal,
    message: row.message,
    threadId: row.thread_id,
    botId: row.bot_id,
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

interface RawHomeRow {
  readonly bot_id: string;
  readonly home_thread_id: string | null;
  readonly project_id: string | null;
  readonly updated_at: string;
}

const decodeStringArray = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

function mapHomeRow(row: RawHomeRow): BotHomeRecord {
  return {
    botId: row.bot_id,
    homeThreadId: row.home_thread_id,
    projectId: row.project_id,
    updatedAt: row.updated_at,
  };
}

function runMigrations(db: NodeSqlite.DatabaseSync, appliedAt: string): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS bot_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    // Preview branches used migration numbers that were later assigned to other migrations.
    db.exec(`
      UPDATE bot_schema_migrations SET version = 18 WHERE version = 17 AND name = 'session_activity';
      UPDATE bot_schema_migrations SET version = 16 WHERE version = 15 AND name = 'v2_delivery_sources';
      UPDATE bot_schema_migrations SET version = 15 WHERE version IN (11, 14) AND name = 'receipt_external_content';
      UPDATE bot_schema_migrations SET version = 14 WHERE version IN (10, 13) AND name = 'memory_v2';
    `);
    const applied = new Set(
      db
        .prepare("SELECT version FROM bot_schema_migrations")
        .all()
        .map((row) => Number(row.version)),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      db.exec(migration.sql);
      db.prepare(
        "INSERT INTO bot_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, appliedAt);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function makeBotStoreError(operation: string, cause: unknown): BotStoreError {
  return new BotStoreError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });
}

const currentIsoNow = Effect.map(DateTime.now, DateTime.formatIso);

/** Legacy projects can outlive either their workspace or their entry in bots.sqlite. */
export const getRetiredBotProjectIds = Effect.fn("bot.getRetiredProjectIds")(function* <
  Id extends string,
>(stateDir: string, projects: ReadonlyArray<{ readonly id: Id; readonly workspaceRoot: string }>) {
  const directory = NodePath.join(stateDir, "bots");
  const homes = yield* Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(NodePath.join(directory, "bots.sqlite"), {
        readOnly: true,
      });
      try {
        return db
          .prepare("SELECT bot_id, project_id FROM bot_homes WHERE project_id IS NOT NULL")
          .all();
      } finally {
        db.close();
      }
    },
    catch: (cause) => makeBotStoreError("readRetiredBotHomes", cause),
  }).pipe(Effect.orElseSucceed(() => []));
  const mainId = homes.find((row) => row.bot_id === MAIN_BOT_ID)?.project_id;
  const retired = new Set(
    homes.filter((row) => row.bot_id !== MAIN_BOT_ID).map((row) => row.project_id),
  );
  return projects
    .filter(({ id, workspaceRoot }) => {
      const relative = NodePath.relative(directory, workspaceRoot);
      const normalized = NodePath.sep === "\\" ? relative.toLowerCase() : relative;
      const segments = normalized.split(NodePath.sep);
      const [bot, leaf] = segments;
      const managed = segments.length === 2 && leaf === "workspace";
      if (id === mainId || (managed && bot === MAIN_BOT_ID)) return false;
      return retired.has(id) || (managed && !!bot && !bot.startsWith(".") && !bot.startsWith("_"));
    })
    .map((project) => project.id);
});

export function openBotStore(
  sqlitePath: string,
): Effect.Effect<BotStoreShape, BotStoreError, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const appliedAt = yield* currentIsoNow;
      return yield* Effect.try({
        try: () => {
          if (sqlitePath !== ":memory:") {
            NodeFS.mkdirSync(NodePath.dirname(sqlitePath), { recursive: true });
          }
          const db = new NodeSqlite.DatabaseSync(sqlitePath);
          try {
            runMigrations(db, appliedAt);
            return db;
          } catch (error) {
            db.close();
            throw error;
          }
        },
        catch: (cause) => makeBotStoreError("open", cause),
      });
    }),
    (db) =>
      Effect.sync(() => {
        try {
          db.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }),
  ).pipe(Effect.map((db) => createBotStoreFromDb(sqlitePath, db)));
}

function createBotStoreFromDb(sqlitePath: string, db: NodeSqlite.DatabaseSync): BotStoreShape {
  const tryOp = <A>(operation: string, thunk: () => A): Effect.Effect<A, BotStoreError> =>
    Effect.try({
      try: thunk,
      catch: (cause) => makeBotStoreError(operation, cause),
    });

  const selectHome = (botId: string): BotHomeRecord | null => {
    const row = db
      .prepare(
        "SELECT bot_id, home_thread_id, project_id, updated_at FROM bot_homes WHERE bot_id = ?",
      )
      .get(botId) as unknown as RawHomeRow | undefined;
    return row ? mapHomeRow(row) : null;
  };

  const selectReviewCursor = (threadId: string): SkillReviewCursorRecord | null => {
    const row = db
      .prepare(
        `SELECT thread_id, bot_id, last_message_id, pending_runs, updated_at
           FROM bot_skill_review_cursors WHERE thread_id = ?`,
      )
      .get(threadId) as unknown as RawSkillReviewCursorRow | undefined;
    return row ? mapSkillReviewCursorRow(row) : null;
  };

  const selectReview = (reviewThreadId: string): SkillReviewRecord | null => {
    const row = db
      .prepare(
        `SELECT review_thread_id, bot_id, reviewed_thread_id, upto_message_id, created_at
           FROM bot_skill_reviews WHERE review_thread_id = ?`,
      )
      .get(reviewThreadId) as unknown as RawSkillReviewRow | undefined;
    return row ? mapSkillReviewRow(row) : null;
  };

  const memory = makeMemoryStore(db, tryOp);
  return {
    sqlitePath,
    activity: makeActivityStore(db, tryOp),
    homeDispatches: makeHomeDispatchStore(db, tryOp),
    memory,

    getHome: (botId) => tryOp("getHome", () => selectHome(botId)),

    isHomeThread: (threadId) =>
      tryOp(
        "isHomeThread",
        () =>
          db
            .prepare("SELECT 1 FROM bot_homes WHERE home_thread_id = ? AND project_id IS NOT NULL")
            .get(threadId) !== undefined,
      ),

    homeHandoffKeys: (threadId) =>
      tryOp(
        "homeHandoffKeys",
        () =>
          db
            .prepare(`
        SELECT thread_id AS threadId, message_id AS messageId, command_id AS commandId, run_id AS runId, slot
        FROM bot_home_handoffs WHERE thread_id = ?
      `)
            .all(threadId) as unknown as ReadonlyArray<
            HomeHandoffCandidate & { slot: "current" | "previous" }
          >,
      ),

    stageHomeHandoff: (key, text, keep) =>
      tryOp("stageHomeHandoff", () => {
        if (keep !== null) {
          db.prepare(`
            UPDATE OR REPLACE bot_home_handoffs SET slot = 'previous', run_id = COALESCE(run_id, ?)
            WHERE thread_id = ? AND command_id = ? AND slot = 'current'
          `).run(keep.runId, key.threadId, keep.commandId);
        }
        const result = db
          .prepare(`
            INSERT OR REPLACE INTO bot_home_handoffs (bot_id, thread_id, message_id, command_id, text, slot)
            SELECT bot_id, home_thread_id, ?, ?, ?, 'current' FROM bot_homes
            WHERE home_thread_id = ? AND project_id IS NOT NULL
          `)
          .run(key.messageId, key.commandId, text, key.threadId);
        return result.changes > 0;
      }),

    bindHomeHandoffRun: (key, runId) =>
      tryOp("bindHomeHandoffRun", () => {
        db.prepare(`UPDATE bot_home_handoffs SET run_id = ?
        WHERE thread_id = ? AND message_id = ? AND command_id = ?`).run(
          runId,
          key.threadId,
          key.messageId,
          key.commandId,
        );
      }),

    readHomeHandoffs: (threadId, messageId, runId) =>
      tryOp(
        "readHomeHandoffs",
        () =>
          db
            .prepare(`
            SELECT s.command_id AS commandId, s.run_id AS runId, s.text
            FROM bot_homes h JOIN bot_home_handoffs s ON s.bot_id = h.bot_id AND s.thread_id = h.home_thread_id
            WHERE h.home_thread_id = ? AND s.message_id = ? AND (s.run_id = ? OR s.run_id IS NULL)
            ORDER BY s.run_id IS NULL
          `)
            .all(threadId, messageId, runId) as unknown as ReadonlyArray<{
            commandId: string;
            runId: string | null;
            text: string;
          }>,
      ),

    getHomesByBot: () =>
      tryOp("getHomesByBot", () => {
        const rows = db
          .prepare(
            "SELECT bot_id, project_id, home_thread_id FROM bot_homes WHERE project_id IS NOT NULL",
          )
          .all() as unknown as ReadonlyArray<{
          bot_id: string;
          project_id: string;
          home_thread_id: string | null;
        }>;
        return new Map(
          rows.map((row) => [
            row.bot_id,
            { projectId: row.project_id, homeThreadId: row.home_thread_id },
          ]),
        );
      }),

    upsertHome: Effect.fn("bot.db.upsertHome")(function* (botId, input) {
      const now = yield* currentIsoNow;
      return yield* tryOp("upsertHome", () => {
        db.prepare(
          `INSERT INTO bot_homes (bot_id, home_thread_id, project_id, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(bot_id) DO UPDATE SET
             home_thread_id = excluded.home_thread_id,
             project_id = excluded.project_id,
             updated_at = excluded.updated_at`,
        ).run(botId, input.homeThreadId, input.projectId, now);
        db.prepare("DELETE FROM bot_home_handoffs WHERE bot_id = ? AND thread_id IS NOT ?").run(
          botId,
          input.homeThreadId,
        );
        return {
          botId,
          homeThreadId: input.homeThreadId,
          projectId: input.projectId,
          updatedAt: now,
        } satisfies BotHomeRecord;
      });
    }),

    upsertSessionReceipt: Effect.fn("bot.db.upsertSessionReceipt")(function* (
      botId,
      threadId,
      receipt,
      runId,
      structured = false,
    ) {
      const now = yield* currentIsoNow;
      yield* tryOp("upsertSessionReceipt", () => {
        db.prepare(
          `INSERT INTO bot_session_receipts
               (thread_id, bot_id, status, outcome, artifacts_json, domains_json, skills_json,
                received_at, read_outside_content, run_id, structured)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               status = excluded.status,
               outcome = excluded.outcome,
               artifacts_json = excluded.artifacts_json,
               domains_json = excluded.domains_json,
               skills_json = excluded.skills_json,
               read_outside_content = MAX(bot_session_receipts.read_outside_content, excluded.read_outside_content),
               received_at = excluded.received_at,
               structured = excluded.structured, run_id = excluded.run_id`,
        ).run(
          threadId,
          botId,
          receipt.status,
          receipt.outcome,
          JSON.stringify(receipt.artifacts),
          JSON.stringify(receipt.domains ?? []),
          JSON.stringify(receipt.skills ?? []),
          now,
          receipt.readOutsideContent ? 1 : 0,
          runId ?? null,
          Number(structured),
        );
      });
    }),

    listSessionReceipts: (botId, threadIds) =>
      tryOp("listSessionReceipts", () => {
        const rows = db
          .prepare(
            `SELECT thread_id, status, outcome, artifacts_json, domains_json, skills_json, structured, received_at, run_id
               FROM bot_session_receipts
              WHERE bot_id = ?
                ${threadIds === undefined ? "" : "AND thread_id IN (SELECT value FROM json_each(?))"}
              ORDER BY received_at DESC`,
          )
          .all(
            botId,
            ...(threadIds === undefined ? [] : [JSON.stringify(threadIds)]),
          ) as unknown as ReadonlyArray<{
          thread_id: string;
          status: BotSessionReceipt["status"];
          outcome: string;
          artifacts_json: string;
          domains_json: string;
          skills_json: string;
          structured: number;
          received_at: string;
          run_id: string | null;
        }>;
        return rows.map((row) => ({
          threadId: row.thread_id,
          status: row.status,
          outcome: row.outcome,
          artifacts: decodeStringArray(row.artifacts_json),
          domains: decodeStringArray(row.domains_json),
          skills: decodeStringArray(row.skills_json),
          hasStructuredReceipt: row.structured === 1,
          receivedAt: row.received_at,
          ...(row.run_id === null ? {} : { runId: row.run_id }),
        }));
      }),

    lastDeliveryOrdinal: (threadId) =>
      tryOp("lastDeliveryOrdinal", () => {
        const row = db
          .prepare(
            "SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM bot_delivery_memory WHERE thread_id = ?",
          )
          .get(threadId);
        return Number(row?.ordinal ?? 0);
      }),
    recordDeliveryMemory: (threadId, deliveryId, recalled, context) =>
      tryOp("recordDeliveryMemory", () => {
        db.prepare(`INSERT INTO bot_delivery_memory (delivery_id, thread_id, ordinal, recalled_json, sources_json)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(delivery_id) DO UPDATE
          SET ordinal = excluded.ordinal, sources_json = excluded.sources_json
          WHERE bot_delivery_memory.ordinal IS NULL AND excluded.ordinal IS NOT NULL`).run(
          deliveryId,
          threadId,
          context?.ordinal ?? null,
          JSON.stringify(recalled),
          JSON.stringify(context?.sources ?? []),
        );
      }),
    readDeliveryTallies: (ids) =>
      tryOp("readDeliveryTallies", () => {
        const lines = db
          .prepare(`
          WITH deliveries AS (
            SELECT d.*, h.key AS handback_key, CASE WHEN json_valid(h.value) THEN h.value ELSE '[]' END AS recalled_refs
            FROM bot_delivery_memory d
            LEFT JOIN bot_settings h ON h.key = 'memory-handback:' || substr(d.delivery_id, length('bot:receipt:') + 1)
            WHERE d.delivery_id IN (SELECT value FROM json_each(?))
          ), sources AS (
            SELECT d.delivery_id, json_extract(s.value, '$.messageId') AS message_id,
                   json_array(d.thread_id, json_extract(s.value, '$.ordinal')) AS source_turn
            FROM deliveries d, json_each(d.sources_json) s
            WHERE json_extract(s.value, '$.ordinal') > COALESCE((
              SELECT MAX(p.ordinal) FROM bot_delivery_memory p WHERE p.thread_id = d.thread_id AND p.ordinal < d.ordinal
            ), 0)
          ), legacy_changes AS (
            SELECT s.delivery_id, c.line, c.added, ROW_NUMBER() OVER (
              PARTITION BY s.delivery_id, c.scope_key, c.line ORDER BY c.revision DESC
            ) AS most_recent FROM sources s JOIN bot_memory_line_changes c ON c.source_message_id = s.message_id
          ), unambiguous_sources AS (
            SELECT s.* FROM sources s JOIN bot_settings owner
              ON owner.key = 'memory-delivery-source:' || s.message_id AND owner.value = s.source_turn
          ), written AS (
            SELECT d.delivery_id, substr(r.key, length('memory-handback-ref:') + 1) AS ref
            FROM deliveries d JOIN bot_settings r ON r.value = d.handback_key AND r.key GLOB 'memory-handback-ref:*'
          ), saved(delivery_id, line) AS (
            SELECT delivery_id, line FROM legacy_changes WHERE most_recent = 1 AND added = 1
            UNION SELECT s.delivery_id, f.text FROM unambiguous_sources s JOIN bot_facts f ON f.message_id = s.message_id
              WHERE f.source = 'user' AND f.status <> 'void'
                AND NOT EXISTS (SELECT 1 FROM bot_settings WHERE key = 'memory-handback-ref:f' || f.id)
            UNION SELECT s.delivery_id, n.text FROM unambiguous_sources s JOIN bot_notes n ON n.message_id = s.message_id
              WHERE n.source = 'user' AND n.status <> 'void'
                AND NOT EXISTS (SELECT 1 FROM bot_settings WHERE key = 'memory-handback-ref:n' || n.id)
            UNION SELECT w.delivery_id, f.text FROM written w
              JOIN bot_facts f ON f.id = CAST(substr(w.ref, 2) AS INTEGER) WHERE w.ref GLOB 'f*' AND f.status <> 'void'
            UNION SELECT w.delivery_id, n.text FROM written w
              JOIN bot_notes n ON n.id = CAST(substr(w.ref, 2) AS INTEGER) WHERE w.ref GLOB 'n*' AND n.status <> 'void'
          ), lines(delivery_id, kind, line, priority, position) AS (
            SELECT d.delivery_id, 'recalled', r.value, 0, r.key FROM deliveries d, json_each(d.recalled_json) r
            UNION ALL SELECT d.delivery_id, 'recalled', r.value, 1, r.key FROM deliveries d, json_each(d.recalled_refs) r
            UNION ALL SELECT delivery_id, 'saved', line, 2, 0 FROM saved
          )
          SELECT delivery_id, kind, line FROM lines ORDER BY delivery_id, priority, position, line`)
          .all(JSON.stringify(ids)) as unknown as ReadonlyArray<{
          delivery_id: string;
          kind: "recalled" | "saved";
          line: string;
        }>;
        const tallies = new Map(
          ids.map((id) => [id, { recalled: new Set<string>(), saved: new Set<string>() }]),
        );
        for (const row of lines) tallies.get(row.delivery_id)?.[row.kind].add(row.line);
        return Array.from(tallies, ([deliveryId, { recalled, saved }]) => ({
          deliveryId,
          recalled: [...recalled],
          saved: [...saved],
        }));
      }),

    getSetting: (key) =>
      tryOp("getSetting", () => {
        const row = db
          .prepare("SELECT value FROM bot_settings WHERE key = ?")
          .get(key) as unknown as { readonly value: string } | undefined;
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

    listSettings: (prefix) =>
      tryOp("listSettings", () => {
        const rows = db
          .prepare("SELECT key, value FROM bot_settings WHERE substr(key, 1, ?) = ? ORDER BY key")
          .all(prefix.length, prefix) as unknown as ReadonlyArray<{ key: string; value: string }>;
        return rows.map((row) => ({ key: row.key, value: row.value }));
      }),

    queueHomeNotice: (notice) =>
      tryOp("queueHomeNotice", () => {
        db.prepare(`
          INSERT OR IGNORE INTO bot_home_notices
            (id, thread_id, kind, title, text, outcome, available_at)
          SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE ? = 'reminder' OR ? = 'failed' OR COALESCE((
            SELECT text = ? AND outcome = ?
            FROM bot_home_notices WHERE thread_id = ? AND kind != 'reminder'
            ORDER BY rowid DESC LIMIT 1
          ), 0) = 0
        `).run(
          notice.id,
          notice.threadId,
          notice.kind,
          notice.title,
          notice.text,
          notice.outcome,
          notice.availableAt,
          notice.kind,
          notice.outcome,
          notice.text,
          notice.outcome,
          notice.threadId,
        );
      }),

    hasHomeDeliveryNotices: (ids) =>
      tryOp(
        "hasHomeDeliveryNotices",
        () =>
          ids.length > 0 &&
          db
            .prepare(`
          SELECT COUNT(*) AS matched FROM json_each(?) requested
          JOIN bot_home_notices n ON n.id = requested.value
          WHERE n.kind IN ('delivery', 'urgent')
        `)
            .get(JSON.stringify(ids))?.matched === ids.length,
      ),

    readyHomeNotices: (now) =>
      tryOp("readyHomeNotices", () =>
        decodeHomeNotices(
          db
            .prepare(`
          SELECT id, thread_id AS "threadId", kind, title, text, outcome,
            available_at AS "availableAt", batch_id AS "batchId"
          FROM bot_home_notices
          WHERE finished = 0 AND (available_at <= ? OR kind = 'delivery')
          ORDER BY rowid
        `)
            .all(now),
        ),
      ),

    reserveHomeNotices: (batchId, ids) =>
      tryOp("reserveHomeNotices", () => {
        db.prepare(`
          UPDATE bot_home_notices SET batch_id = ?
          WHERE finished = 0 AND batch_id IS NULL AND id IN (SELECT value FROM json_each(?))
        `).run(batchId, JSON.stringify(ids));
      }),

    finishHomeNotices: (ids) =>
      tryOp("finishHomeNotices", () => {
        db.prepare(`
          UPDATE bot_home_notices SET finished = 1
          WHERE id IN (SELECT value FROM json_each(?))
        `).run(JSON.stringify(ids));
      }),

    cancelHomeReminders: (threadId, availableAfter, keepId) =>
      tryOp("cancelHomeReminders", () => {
        db.prepare(`
          UPDATE bot_home_notices SET finished = 1
          WHERE thread_id = ? AND kind = 'reminder' AND finished = 0
            AND available_at > ? AND id IS NOT ?
        `).run(threadId, availableAfter, keepId ?? null);
      }),

    insertSkillRevision: Effect.fn("bot.db.insertSkillRevision")(function* (input) {
      const createdAt = yield* currentIsoNow;
      return yield* tryOp("insertSkillRevision", () => {
        db.prepare(
          `INSERT INTO bot_skill_revisions
             (scope_key, skill, revision, parent_revision, content, content_hash, "trigger",
              reason, thread_id, bot_id, suggestion_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.scopeKey,
          input.skill,
          input.revision,
          input.parentRevision,
          input.content,
          input.contentHash,
          input.trigger,
          input.reason,
          input.threadId,
          input.botId,
          input.suggestionId,
          createdAt,
        );
        return { ...input, createdAt } satisfies SkillRevisionRecord;
      });
    }),

    getSkillRevision: (scopeKey, skill, revision) =>
      tryOp("getSkillRevision", () => {
        const row = db
          .prepare(
            `SELECT ${SKILL_REVISION_COLUMNS} FROM bot_skill_revisions
              WHERE scope_key = ? AND skill = ? AND revision = ?`,
          )
          .get(scopeKey, skill, revision) as unknown as RawSkillRevisionRow | undefined;
        return row ? mapSkillRevisionRow(row) : null;
      }),

    latestSkillRevision: (scopeKey, skill) =>
      tryOp("latestSkillRevision", () => {
        const row = db
          .prepare(
            `SELECT ${SKILL_REVISION_COLUMNS} FROM bot_skill_revisions
              WHERE scope_key = ? AND skill = ?
              ORDER BY revision DESC LIMIT 1`,
          )
          .get(scopeKey, skill) as unknown as RawSkillRevisionRow | undefined;
        return row ? mapSkillRevisionRow(row) : null;
      }),

    listLatestSkillRevisions: (scopeKey) =>
      tryOp("listLatestSkillRevisions", () => {
        const rows = db
          .prepare(
            `SELECT ${SKILL_REVISION_COLUMNS} FROM bot_skill_revisions AS r
              WHERE scope_key = ?
                AND revision = (
                  SELECT MAX(revision) FROM bot_skill_revisions
                   WHERE scope_key = r.scope_key AND skill = r.skill
                )
              ORDER BY skill`,
          )
          .all(scopeKey) as unknown as ReadonlyArray<RawSkillRevisionRow>;
        return rows.map(mapSkillRevisionRow);
      }),

    listSkillRevisions: (scopeKey, skill) =>
      tryOp("listSkillRevisions", () => {
        const rows = db
          .prepare(
            `SELECT scope_key, skill, revision, parent_revision, content_hash, "trigger" AS "trigger",
                    reason, thread_id, bot_id, suggestion_id, created_at,
                    content IS NULL AS deleted
               FROM bot_skill_revisions
              WHERE scope_key = ? AND skill = ?
              ORDER BY revision DESC`,
          )
          .all(scopeKey, skill) as unknown as ReadonlyArray<
          Omit<RawSkillRevisionRow, "content"> & { readonly deleted: number }
        >;
        return rows.map(({ deleted, ...row }) => {
          const { content: _content, ...header } = mapSkillRevisionRow({ ...row, content: null });
          return { ...header, deleted: deleted === 1 };
        });
      }),

    insertSkillSuggestion: Effect.fn("bot.db.insertSkillSuggestion")(function* (input) {
      const createdAt = yield* currentIsoNow;
      return yield* tryOp("insertSkillSuggestion", () => {
        db.prepare(
          `INSERT OR IGNORE INTO bot_skill_suggestions
             (id, scope_key, skill, action, signal, message, thread_id, bot_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        ).run(
          input.id,
          input.scopeKey,
          input.skill,
          input.action,
          input.signal,
          input.message,
          input.threadId,
          input.botId,
          createdAt,
        );
        const row = db
          .prepare(`SELECT ${SKILL_SUGGESTION_COLUMNS} FROM bot_skill_suggestions WHERE id = ?`)
          .get(input.id) as unknown as RawSkillSuggestionRow;
        return mapSkillSuggestionRow(row);
      });
    }),

    getSkillSuggestion: (id) =>
      tryOp("getSkillSuggestion", () => {
        const row = db
          .prepare(`SELECT ${SKILL_SUGGESTION_COLUMNS} FROM bot_skill_suggestions WHERE id = ?`)
          .get(id) as unknown as RawSkillSuggestionRow | undefined;
        return row ? mapSkillSuggestionRow(row) : null;
      }),

    listSkillSuggestions: (status) =>
      tryOp("listSkillSuggestions", () => {
        const rows = db
          .prepare(
            `SELECT ${SKILL_SUGGESTION_COLUMNS} FROM bot_skill_suggestions
              WHERE status = ?
              ORDER BY created_at DESC, id`,
          )
          .all(status) as unknown as ReadonlyArray<RawSkillSuggestionRow>;
        return rows.map(mapSkillSuggestionRow);
      }),

    decideSkillSuggestion: Effect.fn("bot.db.decideSkillSuggestion")(function* (id, status) {
      const decidedAt = yield* currentIsoNow;
      return yield* tryOp("decideSkillSuggestion", () => {
        db.prepare(
          `UPDATE bot_skill_suggestions SET status = ?, decided_at = ?
            WHERE id = ? AND status = 'pending'`,
        ).run(status, decidedAt, id);
        const row = db
          .prepare(`SELECT ${SKILL_SUGGESTION_COLUMNS} FROM bot_skill_suggestions WHERE id = ?`)
          .get(id) as unknown as RawSkillSuggestionRow | undefined;
        return row ? mapSkillSuggestionRow(row) : null;
      });
    }),

    listBotSkillSuggestions: (botId, limit) =>
      tryOp("listBotSkillSuggestions", () => {
        const rows = db
          .prepare(
            `SELECT ${SKILL_SUGGESTION_COLUMNS} FROM bot_skill_suggestions
              WHERE bot_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?`,
          )
          .all(botId, limit) as unknown as ReadonlyArray<RawSkillSuggestionRow>;
        return rows.map(mapSkillSuggestionRow);
      }),

    getSkillReviewCursor: (threadId) =>
      tryOp("getSkillReviewCursor", () => selectReviewCursor(threadId)),

    bumpSkillReviewCursor: Effect.fn("bot.db.bumpSkillReviewCursor")(
      function* (threadId, botId, runId) {
        const now = yield* currentIsoNow;
        return yield* tryOp("bumpSkillReviewCursor", () => {
          db.exec("BEGIN IMMEDIATE");
          try {
            const inserted = db
              .prepare(
                `INSERT INTO bot_skill_review_counted_runs (thread_id, run_id) VALUES (?, ?)
             ON CONFLICT(thread_id, run_id) DO NOTHING`,
              )
              .run(threadId, runId);
            if (inserted.changes === 0) {
              db.exec("COMMIT");
              return null;
            }
            db.prepare(
              `INSERT INTO bot_skill_review_cursors
               (thread_id, bot_id, last_message_id, pending_runs, updated_at)
             VALUES (?, ?, NULL, 1, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               pending_runs = pending_runs + 1,
               updated_at = excluded.updated_at`,
            ).run(threadId, botId, now);
            const cursor = selectReviewCursor(threadId);
            db.exec("COMMIT");
            return cursor;
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        });
      },
    ),

    advanceSkillReviewCursor: Effect.fn("bot.db.advanceSkillReviewCursor")(
      function* (threadId, botId, lastMessageId) {
        const now = yield* currentIsoNow;
        return yield* tryOp("advanceSkillReviewCursor", () => {
          db.prepare(
            `INSERT INTO bot_skill_review_cursors
               (thread_id, bot_id, last_message_id, pending_runs, updated_at)
             VALUES (?, ?, ?, 0, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               last_message_id = COALESCE(excluded.last_message_id, last_message_id),
               pending_runs = 0`,
          ).run(threadId, botId, lastMessageId, now);
          return selectReviewCursor(threadId) as SkillReviewCursorRecord;
        });
      },
    ),

    listSkillReviewCursors: (botId) =>
      tryOp("listSkillReviewCursors", () => {
        const rows = db
          .prepare(
            `SELECT thread_id, bot_id, last_message_id, pending_runs, updated_at
               FROM bot_skill_review_cursors
              WHERE pending_runs > 0 AND (? IS NULL OR bot_id = ?)
              ORDER BY updated_at DESC, rowid DESC`,
          )
          .all(botId ?? null, botId ?? null) as unknown as ReadonlyArray<RawSkillReviewCursorRow>;
        return rows.map(mapSkillReviewCursorRow);
      }),

    deleteSkillReviewCursor: (threadId) =>
      tryOp("deleteSkillReviewCursor", () => {
        db.prepare("DELETE FROM bot_skill_review_cursors WHERE thread_id = ?").run(threadId);
      }),

    insertSkillReview: Effect.fn("bot.db.insertSkillReview")(function* (input) {
      const createdAt = yield* currentIsoNow;
      return yield* tryOp("insertSkillReview", () => {
        db.prepare(
          `INSERT OR IGNORE INTO bot_skill_reviews
             (review_thread_id, bot_id, reviewed_thread_id, upto_message_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          input.reviewThreadId,
          input.botId,
          input.reviewedThreadId,
          input.uptoMessageId,
          createdAt,
        );
        return selectReview(input.reviewThreadId) as SkillReviewRecord;
      });
    }),

    getSkillReview: (reviewThreadId) => tryOp("getSkillReview", () => selectReview(reviewThreadId)),

    deleteSkillReview: (reviewThreadId) =>
      tryOp("deleteSkillReview", () => {
        db.prepare("DELETE FROM bot_skill_reviews WHERE review_thread_id = ?").run(reviewThreadId);
      }),

    listActiveBans: () =>
      tryOp(
        "listActiveBans",
        () =>
          db
            .prepare(`
        SELECT coalesce(alias.value, 'b' || b.id) AS id, ${MEMORY_BAN_FIELDS}
        FROM bot_bans b LEFT JOIN bot_settings alias ON alias.key = 'memory-ban-id:b' || b.id
        WHERE b.status = 'active' ORDER BY b.created_at, b.id`)
            .all() as unknown as ReadonlyArray<BotBan>,
      ),

    addBan: Effect.fn("bot.db.addBan")(function* (input) {
      const ban = yield* memory.insertBan(input, yield* currentIsoNow);
      return ban === null ? null : { ...ban, id: formatShortId({ table: "ban", id: ban.id }) };
    }),

    voidBans: (ids) =>
      tryOp("voidBans", () =>
        Number(
          db
            .prepare(`
        UPDATE bot_bans SET status = 'void' WHERE status = 'active' AND id IN (${BAN_IDS_BY_REF_SQL})`)
            .run(JSON.stringify(ids)).changes,
        ),
      ),

    getSkillReviewSettings: () =>
      tryOp("getSkillReviewSettings", () => {
        const row = db
          .prepare("SELECT value FROM bot_settings WHERE key = ?")
          .get(SKILL_REVIEW_ENABLED_KEY) as unknown as { readonly value: string } | undefined;
        return row === undefined
          ? DEFAULT_SKILL_REVIEW_SETTINGS
          : ({ enabled: row.value === "true" } satisfies SkillReviewSettings);
      }),

    setSkillReviewSettings: (settings) =>
      tryOp("setSkillReviewSettings", () => {
        db.prepare(
          `INSERT INTO bot_settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(SKILL_REVIEW_ENABLED_KEY, settings.enabled ? "true" : "false");
        return { enabled: settings.enabled };
      }),
  };
}

export const BotStoreLive = Layer.effect(
  BotStore,
  Effect.gen(function* () {
    const { stateDir } = yield* BotServerHost;
    const paths = yield* resolveBotStoragePaths(stateDir);
    return yield* openBotStore(paths.sqlitePath);
  }),
);
