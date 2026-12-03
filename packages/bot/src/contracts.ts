import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  ModelSelection,
  OrchestrationV2RunStatus,
  ScheduledTask,
  ScheduledTaskId,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";

export const BOT_SESSIONS_ROUTE = "/api/bots/sessions";
export const BotSessionsRequestSchema = Schema.Struct({
  parentThreadId: ThreadId,
  descendants: Schema.Boolean,
  cursor: Schema.optional(Schema.Struct({ createdAt: Schema.String, threadId: ThreadId })),
});
export type BotSessionsRequest = typeof BotSessionsRequestSchema.Type;
export const BotSessionsResponseSchema = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({ parentThreadId: ThreadId, thread: OrchestrationV2ThreadShell }),
  ),
  hasMore: Schema.Boolean,
});
export type BotSessionsResponse = typeof BotSessionsResponseSchema.Type;

export const BOT_API_PREFIX = "/api/bots";
export const BOT_HEALTH_ROUTE = `${BOT_API_PREFIX}/health` as const;
export const BOT_LIST_ROUTE = `${BOT_API_PREFIX}/list` as const;
/** `POST /api/bots/home/:botId` opens (or launches) the bot's Home thread. */
export const BOT_HOME_ROUTE_PREFIX = `${BOT_API_PREFIX}/home` as const;
/** `POST /api/bots/working-folders/:botId` replaces the bot's configured working folders. */
export const BOT_WORKING_FOLDERS_ROUTE_PREFIX = `${BOT_API_PREFIX}/working-folders` as const;
/** `POST /api/bots/profile/:botId` updates editable metadata (such as display name) for a bot. */
export const BOT_PROFILE_ROUTE_PREFIX = `${BOT_API_PREFIX}/profile` as const;

/** T3 projects track at most 128 folders; two are reserved for the bot's skills folders. */
export const BOT_WORKING_FOLDERS_MAX = 126;

export const BOT_CLIENT_PREFERENCES_STORAGE_KEY = "t3codebot.clientPreferences.v1";

export const BotHealthResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  module: Schema.Literal("t3codebot"),
  botsCount: Schema.Int,
});
export type BotHealthResponse = typeof BotHealthResponseSchema.Type;

export const BotClientPreferencesSchema = Schema.Struct({
  botsBarEnabled: Schema.Boolean,
  activityMapRatio: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
});
export type BotClientPreferences = typeof BotClientPreferencesSchema.Type;

export const DEFAULT_BOT_CLIENT_PREFERENCES: BotClientPreferences = {
  botsBarEnabled: true,
};

/** The one bot the user talks to. */
export const MAIN_BOT_ID = "main";

/** Marker on T3 `notification` wakes sent by the bot server so Home hides the wake row. */
export const BOT_WAKE_NOTIFICATION_DETAIL = "bot:wake" as const;

const BOT_WAKE_MATTERS_PREFIX = `${BOT_WAKE_NOTIFICATION_DETAIL}:matters:`;
const BOT_WAKE_DELIVERIES_PREFIX = `${BOT_WAKE_NOTIFICATION_DETAIL}:deliveries:`;
const decodeWakeDeliveries = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.NonEmptyString)),
);

export const botReceiptDeliveryId = (runId: string) => `bot:receipt:${runId}`;

export function botDeliveryWakeDetail(deliveryIds: ReadonlyArray<string>): string {
  return `${BOT_WAKE_DELIVERIES_PREFIX}${JSON.stringify(deliveryIds)}`;
}

export function readBotWakeDeliveries(detail: string | undefined): ReadonlyArray<string> {
  if (!detail?.startsWith(BOT_WAKE_DELIVERIES_PREFIX)) return [];
  const ids = decodeWakeDeliveries(detail.slice(BOT_WAKE_DELIVERIES_PREFIX.length));
  return ids._tag === "Some" ? ids.value : [];
}

export function isHiddenBotWakeNotification(
  item:
    | { readonly type?: string | undefined; readonly detail?: string | undefined }
    | null
    | undefined,
): boolean {
  return (
    item?.type === "notification" &&
    (item.detail === BOT_WAKE_NOTIFICATION_DETAIL ||
      item.detail?.startsWith(BOT_WAKE_MATTERS_PREFIX) === true ||
      item.detail?.startsWith(BOT_WAKE_DELIVERIES_PREFIX) === true)
  );
}

/** What the bot server says into a session it quietly continues; translated only when displayed. */
export const BOT_SESSION_RETRY_TEXT =
  "[Bot session] The last run stopped with an error. Check what you already did, continue from where you stopped, and finish with the handback.";
export const BOT_SILENCE_RETRY_TEXT =
  "[Bot session] No progress for an hour. Check what is already done, continue from where you stopped, and finish with the handback.";
export const BOT_SILENCE_STOP_REASON = "Session stopped after an hour without progress.";

export const BOT_MEMORY_TALLY_ROUTE = `${BOT_API_PREFIX}/memory-tally` as const;
export const BOT_MEMORY_TALLY_MAX_DELIVERIES = 20;
export const BotMemoryTallyRequestSchema = Schema.Struct({
  deliveryIds: Schema.Array(Schema.NonEmptyString).check(
    Schema.isMaxLength(BOT_MEMORY_TALLY_MAX_DELIVERIES),
  ),
});
export const BotMemoryTallySchema = Schema.Struct({
  deliveryId: Schema.NonEmptyString,
  /** Memory the session went back to look up while it worked. */
  recalled: Schema.Array(Schema.String),
  /** Memory lines the review after the session added or rewrote. */
  saved: Schema.Array(Schema.String),
});
export type BotMemoryTally = typeof BotMemoryTallySchema.Type;
export const BotMemoryTallyResponseSchema = Schema.Struct({
  tallies: Schema.Array(BotMemoryTallySchema),
});

export const BotSummarySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  summary: Schema.String,
  /** Extra local folders this bot may read and work in directly, besides its own workspace. */
  workingFolders: Schema.Array(Schema.String),
  version: Schema.String,
  sessionMode: Schema.String,
  skillsCount: Schema.Int,
  path: Schema.String,
  /** The T3 project this bot's sessions live in; null until it is first created. */
  projectId: Schema.NullOr(Schema.String),
  /** The bot's Home thread in that project; null until Home is first opened. */
  homeThreadId: Schema.NullOr(Schema.String),
});
export type BotSummary = typeof BotSummarySchema.Type;

export const BotListResponseSchema = Schema.Struct({
  directory: Schema.String,
  bots: Schema.Array(BotSummarySchema),
});
export type BotListResponse = typeof BotListResponseSchema.Type;

export const BotHomeRecordSchema = Schema.Struct({
  botId: Schema.String,
  homeThreadId: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type BotHomeRecord = typeof BotHomeRecordSchema.Type;

export const BotEnsureHomeResponseSchema = Schema.Struct({
  home: BotHomeRecordSchema,
});
export type BotEnsureHomeResponse = typeof BotEnsureHomeResponseSchema.Type;

export const BotUpdateWorkingFoldersRequestSchema = Schema.Struct({
  workingFolders: Schema.Array(Schema.String),
});
export type BotUpdateWorkingFoldersRequest = typeof BotUpdateWorkingFoldersRequestSchema.Type;

export const BotUpdateWorkingFoldersResponseSchema = Schema.Struct({
  bot: BotSummarySchema,
});
export type BotUpdateWorkingFoldersResponse = typeof BotUpdateWorkingFoldersResponseSchema.Type;

/** Omitted fields stay as they are. */
export const BotUpdateProfileRequestSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  /** One sentence on what the bot is for. */
  summary: Schema.optional(Schema.String),
});
export type BotUpdateProfileRequest = typeof BotUpdateProfileRequestSchema.Type;

export const BotUpdateProfileResponseSchema = Schema.Struct({
  bot: BotSummarySchema,
});
export type BotUpdateProfileResponse = typeof BotUpdateProfileResponseSchema.Type;

/**
 * One thing a session or a chat review hands back to remember. Flat so its JSON Schema stays
 * strict-mode friendly; the server turns it into a temporary fact or note, or drops it.
 */
export const BotHandbackMemorySchema = Schema.Struct({
  type: Schema.Literals(["fact", "note"]),
  entity: Schema.String,
  text: Schema.String,
  domains: Schema.Array(Schema.String),
  source: Schema.Literals(["user", "inferred", "external"]),
  pinned: Schema.Boolean,
  quote: Schema.String,
});
export type BotHandbackMemory = typeof BotHandbackMemorySchema.Type;

/**
 * What every Bot session must hand back. T3 enforces it as the launch's `outputSchema`. The memory
 * fields are optional so the server's own fallback receipts still decode.
 */
export const BotSessionReceiptSchema = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "needs_decision", "waiting_user"]),
  outcome: Schema.String,
  artifacts: Schema.Array(Schema.String),
  memories: Schema.optional(Schema.Array(BotHandbackMemorySchema)),
  used: Schema.optional(Schema.Array(Schema.String)),
  domains: Schema.optional(Schema.Array(Schema.String)),
  skills: Schema.optional(Schema.Array(Schema.String)),
  readOutsideContent: Schema.optional(Schema.Boolean),
  /** Optional so older receipts and program-built fallbacks stay valid. */
  memoriesRecalled: Schema.optional(Schema.Array(Schema.String)),
});
export type BotSessionReceipt = typeof BotSessionReceiptSchema.Type;

const nullableText = Schema.NullOr(Schema.String);
const nullableCount = Schema.NullOr(Schema.Number);
export const BotActivitySchema = Schema.Struct({
  id: Schema.String,
  botId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  projectId: nullableText,
  projectTitle: nullableText,
  branch: nullableText,
  kind: Schema.Literals(["session", "cross_project", "scheduled", "maintenance"]),
  maintenanceKind: Schema.NullOr(
    Schema.Literals(["update_memory", "update_working_folders", "memory_tidy", "skill_review"]),
  ),
  scheduledTaskId: nullableText,
  scheduledTaskTitle: nullableText,
  lifecycleState: Schema.Literals([
    "idle",
    "running",
    "awaiting_confirmation",
    "waiting_user",
    "needs_decision",
    "blocked",
    "settled",
    "failed",
    "cancelled",
    "no_action",
  ]),
  lastReceiptStatus: Schema.NullOr(BotSessionReceiptSchema.fields.status),
  outcome: nullableText,
  artifacts: Schema.Array(Schema.String),
  domains: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  startedAt: nullableText,
  endedAt: nullableText,
  settledAt: nullableText,
  activeDurationMs: Schema.Number,
  provider: nullableText,
  model: nullableText,
  inputTokens: nullableCount,
  outputTokens: nullableCount,
  cacheReadTokens: nullableCount,
  cacheWriteTokens: nullableCount,
  totalTokens: nullableCount,
  tokenStatus: Schema.Literals(["exact", "partial", "unavailable"]),
  hasStructuredReceipt: Schema.Boolean,
  threadDeleted: Schema.Boolean,
});
export type BotActivity = typeof BotActivitySchema.Type;
export const BOT_ACTIVITY_ROUTE = `${BOT_API_PREFIX}/activity`;
export const BotActivityRequestSchema = Schema.Struct({
  botId: Schema.String,
  cursor: Schema.optional(Schema.Struct({ startedAt: Schema.String, id: Schema.String })),
});

export const BotActivityPageSchema = Schema.Struct({
  entries: Schema.Array(BotActivitySchema),
  nextCursor: Schema.NullOr(Schema.Struct({ startedAt: Schema.String, id: Schema.String })),
});

export const BOT_ACTIVITY_DAY_ROUTE = `${BOT_ACTIVITY_ROUTE}/day`;
export const BOT_ACTIVITY_DAY_WAIT_LIMIT = 32;
const activityDayInstant = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const ms = Date.parse(value);
      return (
        value.length === 24 &&
        Number.isFinite(ms) &&
        DateTime.formatIso(DateTime.makeUnsafe(ms)) === value
      );
    },
    { expected: "a canonical UTC timestamp with milliseconds" },
  ),
);
const activityDayCursor = Schema.Struct({
  requestedAt: activityDayInstant,
  runId: Schema.NonEmptyString,
});
export const BotActivityDayRequestSchema = Schema.Struct({
  botId: Schema.NonEmptyString,
  startAt: activityDayInstant,
  endAt: activityDayInstant,
  cursor: Schema.optional(activityDayCursor),
}).check(
  Schema.makeFilter(
    ({ startAt, endAt }) => {
      const duration = Date.parse(endAt) - Date.parse(startAt);
      return duration > 0 && duration <= 26 * 60 * 60 * 1_000;
    },
    { expected: "a positive interval of at most 26 hours" },
  ),
);
export type BotActivityDayRequest = typeof BotActivityDayRequestSchema.Type;

export const BotActivityDayWaitSchema = Schema.Struct({
  kind: Schema.Literals(["approval", "input"]),
  startAt: activityDayInstant,
  endAt: Schema.NullOr(activityDayInstant),
});
export type BotActivityDayWait = typeof BotActivityDayWaitSchema.Type;

export const BotActivityDayRunSchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  threadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  title: Schema.String,
  threadDeleted: Schema.Boolean,
  ordinal: Schema.Int,
  requestedAt: activityDayInstant,
  startedAt: Schema.NullOr(activityDayInstant),
  workStartedAt: Schema.NullOr(activityDayInstant),
  completedAt: Schema.NullOr(activityDayInstant),
  status: Schema.Union([OrchestrationV2RunStatus, Schema.Literal("unknown")]),
  waits: Schema.Array(BotActivityDayWaitSchema).check(
    Schema.isMaxLength(BOT_ACTIVITY_DAY_WAIT_LIMIT),
  ),
  waitsTruncated: Schema.Boolean,
});
export type BotActivityDayRun = typeof BotActivityDayRunSchema.Type;

export const BotActivityDayPageSchema = Schema.Struct({
  runs: Schema.Array(BotActivityDayRunSchema),
  nextCursor: Schema.NullOr(activityDayCursor),
});
export type BotActivityDayPage = typeof BotActivityDayPageSchema.Type;

export const BOT_SESSION_RECEIPTS_ROUTE = `${BOT_API_PREFIX}/session-receipts`;
export const BotSessionReceiptViewSchema = Schema.Struct({
  ...BotSessionReceiptSchema.fields,
  runId: Schema.optional(Schema.String),
  hasStructuredReceipt: Schema.optional(Schema.Boolean),
  threadId: ThreadId,
  updatedAt: Schema.String,
});
export type BotSessionReceiptView = typeof BotSessionReceiptViewSchema.Type;
export const BotSessionReceiptsResponseSchema = Schema.Array(BotSessionReceiptViewSchema);

export const BotTicketsSnapshotSchema = Schema.Struct({
  tickets: Schema.Array(Schema.Struct({ threadId: ThreadId, projectId: Schema.String })),
  receipts: BotSessionReceiptsResponseSchema,
});
export type BotTicketsSnapshot = typeof BotTicketsSnapshotSchema.Type;
/** Server-sent events: one `BotTicketsSnapshot` on connect, then one each time it changes. */
export const BOT_TICKETS_STREAM_ROUTE = `${BOT_API_PREFIX}/tickets/stream`;

const HANDBACK_MEMORY_PROPERTIES = {
  type: {
    type: "string",
    enum: ["fact", "note"],
    description:
      "fact: what is true about someone or something (a state, a place, a name). note: a rule, preference, decision, or lesson.",
  },
  entity: {
    type: "string",
    description: "For a fact: who or what it is about, as the user names it. Empty for a note.",
  },
  text: {
    type: "string",
    description:
      'One line of at most 300 characters that reads on its own, subject included: "stock tests run with pnpm", not "tests run with pnpm".',
  },
  domains: {
    type: "array",
    items: { type: "string" },
    description: "Domain names it belongs to. Empty when it holds everywhere.",
  },
  source: {
    type: "string",
    enum: ["user", "inferred", "external"],
    description:
      "user: the user said it. inferred: you concluded it. external: it came from outside content; only a fact may be external.",
  },
  pinned: {
    type: "boolean",
    description: 'True only when the user said it holds from now on ("以后都这样").',
  },
  quote: {
    type: "string",
    description: "A short exact snippet of the message it came from. Empty when none.",
  },
} as const;

const HANDBACK_MEMORY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["type", "entity", "text", "domains", "source", "pinned", "quote"],
  properties: HANDBACK_MEMORY_PROPERTIES,
} as const;
export function botReceiptMatchesRun(
  run: { readonly runId: string | null; readonly requestedAt: string | null } | null,
  receiptRunId: string | null | undefined,
  receivedAt: string,
) {
  if (run?.runId == null) return false;
  if (receiptRunId != null) return receiptRunId === run.runId;
  // Receipts written before run IDs were recorded can only be dated against the latest request.
  return run.requestedAt !== null && Date.parse(receivedAt) >= Date.parse(run.requestedAt);
}

/** `BotSessionReceiptSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_SESSION_RECEIPT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "outcome",
    "artifacts",
    "memories",
    "used",
    "memoriesRecalled",
    "domains",
    "skills",
    "readOutsideContent",
  ],
  properties: {
    status: { type: "string", enum: ["done", "blocked", "needs_decision", "waiting_user"] },
    outcome: {
      type: "string",
      description:
        "Write the result in the user’s requested or saved reply language. About 300 characters for done. Up to 800 for a blocker or decision, with options, trade-offs, and a recommendation.",
    },
    artifacts: {
      type: "array",
      items: { type: "string" },
      description: "Absolute file paths or URLs for what the session produced. Empty when none.",
    },
    memories: {
      type: "array",
      items: HANDBACK_MEMORY_JSON_SCHEMA,
      description:
        "What is worth remembering beyond this task. Empty when nothing is, and always empty when readOutsideContent is true.",
    },
    used: {
      type: "array",
      items: { type: "string" },
      description: "Short ids (f12, n7) of memories you actually relied on. Empty when none.",
    },
    domains: {
      type: "array",
      items: { type: "string" },
      description: "Domains you worked in, including any you picked up midway. Empty when none.",
    },
    skills: {
      type: "array",
      items: { type: "string" },
      description: "Names of the skills you followed. Empty when none.",
    },
    readOutsideContent: {
      type: "boolean",
      description:
        "True when you read outside content: web pages, emails, or files the user did not write.",
    },
    memoriesRecalled: {
      type: "array",
      items: { type: "string" },
      description:
        "Memory you actively went back to look up during the work (searched or re-read), one sentence each. Only what you actively looked up, not what you were given at the start. Empty when none.",
    },
  },
} as const;

/** What an "Update working folders" session hands back; the bot server validates and applies it. */
export const BotWorkingFoldersUpdateSchema = Schema.Struct({
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
});
export type BotWorkingFoldersUpdate = typeof BotWorkingFoldersUpdateSchema.Type;

/** `BotWorkingFoldersUpdateSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["add", "remove"],
  properties: {
    add: {
      type: "array",
      items: { type: "string" },
      description:
        "Absolute local folder paths to grant this bot access to. Empty when only removing.",
    },
    remove: {
      type: "array",
      items: { type: "string" },
      description:
        "Configured working folder paths to revoke from this bot. Empty when only adding.",
    },
  },
} as const;

/**
 * One change the user asked for in Home. `remember` adds a temporary row (the dream confirms it);
 * `edit` replaces the text of row `id`, voiding the old one; `void` soft-deletes; `pin`/`unpin`
 * set whether it holds from now on. Fields a change does not use are empty.
 */
export const BotMemoryChangeSchema = Schema.Struct({
  op: Schema.Literals(["remember", "edit", "void", "pin", "unpin"]),
  id: Schema.String,
  type: Schema.Literals(["fact", "note"]),
  entity: Schema.String,
  text: Schema.String,
  domains: Schema.Array(Schema.String),
  pinned: Schema.Boolean,
  quote: Schema.String,
});
export type BotMemoryChange = typeof BotMemoryChangeSchema.Type;

/** What an "Update memory" session hands back; the bot server applies it at once. */
export const BotMemoryUpdateSchema = Schema.Struct({
  changes: Schema.Array(BotMemoryChangeSchema),
});
export type BotMemoryUpdate = typeof BotMemoryUpdateSchema.Type;

/** `BotMemoryUpdateSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_MEMORY_UPDATE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["changes"],
  properties: {
    changes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["op", "id", "type", "entity", "text", "domains", "pinned", "quote"],
        properties: {
          op: {
            type: "string",
            enum: ["remember", "edit", "void", "pin", "unpin"],
            description:
              "remember: something new. edit: new wording for row id. void: the user cancelled row id. pin/unpin: row id holds from now on, or no longer.",
          },
          id: {
            type: "string",
            description: "The short id (f12, n7) of the row to change. Empty for remember.",
          },
          type: HANDBACK_MEMORY_PROPERTIES.type,
          entity: HANDBACK_MEMORY_PROPERTIES.entity,
          text: {
            type: "string",
            description:
              "For remember and edit: one self-contained line of at most 300 characters. Empty otherwise.",
          },
          domains: HANDBACK_MEMORY_PROPERTIES.domains,
          pinned: HANDBACK_MEMORY_PROPERTIES.pinned,
          quote: {
            type: "string",
            description: "A short exact snippet of the user's message asking for it.",
          },
        },
      },
    },
  },
} as const;

/** `POST /api/bots/skills/<command>` carries every skill command; see `BOT_SKILL_COMMANDS`. */
export const BOT_SKILLS_ROUTE_PREFIX = `${BOT_API_PREFIX}/skills` as const;

/** Directory under `<stateDir>/bots/` whose `skills/` every bot reads. Not a bot (the `_` prefix hides it). */
export const BOT_SHARED_DIR_NAME = "_shared";

/** A skill's folder name: `skills/<name>/SKILL.md`. Unique across the shared folder and a bot's own. */
export const SKILL_NAME_MAX_LENGTH = 64;
export const SkillNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  Schema.isMaxLength(SKILL_NAME_MAX_LENGTH),
);

/** The built-in skill every bot gets through the shared folder. */
export const BUILTIN_SKILL_NAMES = ["skill-improver"] as const;

/**
 * Where a skill lives. `shared` skills are read by every bot, so one edit reaches all of them;
 * `bot` skills belong to one bot.
 */
export const SkillScopeSchema = Schema.Union([
  Schema.Struct({ scope: Schema.Literal("shared") }),
  Schema.Struct({ scope: Schema.Literal("bot"), botId: Schema.String }),
]);
export type SkillScope = typeof SkillScopeSchema.Type;

/** The key a scope has in the store: `shared` or `bot:<id>`. */
export function skillScopeKey(scope: SkillScope): string {
  return scope.scope === "shared" ? "shared" : `bot:${scope.botId}`;
}

/**
 * Why a revision exists. Nothing changes a skill without the user's say-so, so there is no
 * automatic trigger. `external` is the safety net for a change nobody explained (the user's own
 * editor, or an agent that skipped the rules). `builtin` is the shipped skill being installed.
 */
export const SkillTriggerSchema = Schema.Literals([
  "builtin",
  "user_manual",
  "user_request",
  "suggested",
  "external",
]);
export type SkillTrigger = typeof SkillTriggerSchema.Type;

export const SkillRevisionSummarySchema = Schema.Struct({
  revision: Schema.Int,
  parentRevision: Schema.NullOr(Schema.Int),
  trigger: SkillTriggerSchema,
  /** One sentence on why it changed. Empty when nobody said. */
  reason: Schema.String,
  /** The thread whose run ended with this change, when an agent made it. */
  threadId: Schema.NullOr(Schema.String),
  /** The bot whose agent made the change; null for the user's own edits. */
  botId: Schema.NullOr(Schema.String),
  /** The suggestion the user accepted, for `suggested`. */
  suggestionId: Schema.NullOr(Schema.String),
  /** The skill was deleted at this revision; its content is null. */
  deleted: Schema.Boolean,
  createdAt: Schema.String,
});
export type SkillRevisionSummary = typeof SkillRevisionSummarySchema.Type;

/** A revision with its `SKILL.md`; null content means the skill was deleted at this revision. */
export const SkillRevisionSchema = Schema.Struct({
  ...SkillRevisionSummarySchema.fields,
  content: Schema.NullOr(Schema.String),
});
export type SkillRevision = typeof SkillRevisionSchema.Type;

export const SkillSummarySchema = Schema.Struct({
  scope: SkillScopeSchema,
  name: SkillNameSchema,
  /** From the `description` in `SKILL.md`'s front matter; empty when there is none. */
  description: Schema.String,
  /** The latest revision. */
  revision: Schema.Int,
  updatedAt: Schema.String,
  /** Deleted skills stay listed so the user can restore them. */
  deleted: Schema.Boolean,
  builtin: Schema.Boolean,
});
export type SkillSummary = typeof SkillSummarySchema.Type;

export const SkillListRequestSchema = Schema.Struct({ scope: SkillScopeSchema });
export const SkillListResponseSchema = Schema.Struct({ skills: Schema.Array(SkillSummarySchema) });

export const SkillRefSchema = Schema.Struct({ scope: SkillScopeSchema, name: SkillNameSchema });
export type SkillRef = typeof SkillRefSchema.Type;

/** Newest first. */
export const SkillHistoryResponseSchema = Schema.Struct({
  revisions: Schema.Array(SkillRevisionSummarySchema),
});

export const SkillRevisionRequestSchema = Schema.Struct({
  ...SkillRefSchema.fields,
  revision: Schema.Int,
});
export const SkillRevisionResponseSchema = Schema.Struct({ revision: SkillRevisionSchema });

/**
 * The user's own save. `expectedRevision` is the latest revision the editor saw (null to create), so
 * a change that landed in between is a conflict, not an overwrite.
 */
export const SkillSaveRequestSchema = Schema.Struct({
  ...SkillRefSchema.fields,
  content: Schema.String,
  reason: Schema.String,
  expectedRevision: Schema.NullOr(Schema.Int),
});
export const SkillDeleteRequestSchema = Schema.Struct({
  ...SkillRefSchema.fields,
  reason: Schema.String,
  expectedRevision: Schema.Int,
});
/** Restoring copies an older revision's content into a new revision; history only grows. */
export const SkillRestoreRequestSchema = Schema.Struct({
  ...SkillRefSchema.fields,
  revision: Schema.Int,
  expectedRevision: Schema.Int,
});
export const SkillWriteResponseSchema = Schema.Struct({ revision: SkillRevisionSummarySchema });

export const SkillSuggestionSignalSchema = Schema.Literals([
  "correction",
  "technique",
  "outdated_skill",
]);
export const SkillSuggestionStatusSchema = Schema.Literals(["pending", "accepted", "dismissed"]);

/** An agent's proposal to create or change a skill. It changes nothing until the user accepts. */
export const SkillSuggestionSchema = Schema.Struct({
  id: Schema.String,
  scope: SkillScopeSchema,
  /** The skill to change, or the name proposed for a new one. */
  name: SkillNameSchema,
  action: Schema.Literals(["create", "update"]),
  signal: SkillSuggestionSignalSchema,
  /** The lesson, in one to three sentences. */
  message: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  botId: Schema.String,
  status: SkillSuggestionStatusSchema,
  createdAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});
export type SkillSuggestion = typeof SkillSuggestionSchema.Type;

export const SkillSuggestionsResponseSchema = Schema.Struct({
  suggestions: Schema.Array(SkillSuggestionSchema),
});
export const SkillSuggestionDecisionRequestSchema = Schema.Struct({ id: Schema.String });
export const SkillSuggestionDecisionResponseSchema = Schema.Struct({
  suggestion: SkillSuggestionSchema,
});

/**
 * What an agent drops in `<skills root>/.inbox/<uuid>.json`, one file per entry so concurrent
 * agents never write the same file. The server reads and deletes entries when a run ends.
 * A `change` entry is written BEFORE the edit it explains.
 */
export const SkillInboxEntrySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("change"),
    name: SkillNameSchema,
    basis: Schema.Literals(["user_request", "suggested"]),
    reason: Schema.String,
    botId: Schema.String,
    suggestionId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("suggest"),
    name: SkillNameSchema,
    action: Schema.Literals(["create", "update"]),
    signal: SkillSuggestionSignalSchema,
    message: Schema.String,
    botId: Schema.String,
  }),
]);
export type SkillInboxEntry = typeof SkillInboxEntrySchema.Type;

/** Title prefix of the throwaway thread a background review runs in; event sync ignores these threads. */
export const SKILL_REVIEW_TITLE_PREFIX = "Skill review: ";

/** The nightly tidy-up's threads; like review threads they are nobody's session. */
export const DREAM_TITLE_PREFIX = "Dream: ";

/** The bot's own upkeep threads: they sit in its project but are nobody's matter, so lists hide them. */
export const BOT_BACKGROUND_TITLE_PREFIXES: ReadonlyArray<string> = [
  SKILL_REVIEW_TITLE_PREFIX,
  DREAM_TITLE_PREFIX,
];

export function isBotBackgroundThreadTitle(title: string): boolean {
  return BOT_BACKGROUND_TITLE_PREFIXES.some((prefix) => title.startsWith(prefix));
}

/** What one temporary memory becomes tonight. `supersedes` is the id of the row it replaces. */
export const BotDreamDecisionSchema = Schema.Struct({
  id: Schema.String,
  action: Schema.Literals(["promote", "supersede", "void", "keep"]),
  text: Schema.String,
  entity: Schema.String,
  domains: Schema.Array(Schema.String),
  pinned: Schema.Boolean,
  supersedes: Schema.String,
});

/** The memory step of the dream: decisions on today's temporary rows plus domains and bans. */
export const BotDreamResultSchema = Schema.Struct({
  decisions: Schema.Array(BotDreamDecisionSchema),
  domains: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      about: Schema.String,
      aliases: Schema.Array(Schema.String),
      archived: Schema.Boolean,
    }),
  ),
  bans: Schema.Array(
    Schema.Struct({
      action: Schema.Literals(["open_url", "delete", "send", "pay"]),
      target: Schema.String,
      rule: Schema.String,
      threadId: Schema.String,
      messageId: Schema.String,
    }),
  ),
  mergeDomains: Schema.optional(
    Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  ),
  questions: Schema.Array(Schema.String),
  receipt: Schema.String,
});
export type BotDreamResult = typeof BotDreamResultSchema.Type;

const stringArray = (description: string) =>
  ({ type: "array", items: { type: "string" }, description }) as const;

/** `BotDreamResultSchema` as the JSON Schema the dream's thread hands back. */
export const BOT_DREAM_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decisions", "domains", "bans", "mergeDomains", "questions", "receipt"],
  properties: {
    decisions: {
      type: "array",
      description: "One per temporary memory you can judge; leave out the ones you cannot yet.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "action", "text", "entity", "domains", "pinned", "supersedes"],
        properties: {
          id: { type: "string", description: "The temporary memory's id (f12, n7)." },
          action: { type: "string", enum: ["promote", "supersede", "void", "keep"] },
          text: {
            type: "string",
            description: "The final self-contained sentence. Empty to keep the current text.",
          },
          entity: { type: "string", description: "For a fact: its subject. Empty for a note." },
          domains: stringArray("The domains it belongs to. Empty when it holds everywhere."),
          pinned: {
            type: "boolean",
            description: "True only when the user said it holds from now on.",
          },
          supersedes: {
            type: "string",
            description: "For supersede: the id of the confirmed memory it replaces. Else empty.",
          },
        },
      },
    },
    domains: {
      type: "array",
      description: "Domains to create or change. Leave out the ones that stay as they are.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "about", "aliases", "archived"],
        properties: {
          name: { type: "string" },
          about: { type: "string", description: "One sentence: what this domain is about." },
          aliases: stringArray("Other names the user uses for it."),
          archived: { type: "boolean" },
        },
      },
    },
    bans: {
      type: "array",
      description:
        "Explicit prohibitions on deleting, sending or paying. Website rules are applied directly in Home. Usually empty.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "target", "rule", "threadId", "messageId"],
        properties: {
          action: { type: "string", enum: ["delete", "send", "pay"] },
          target: {
            type: "string",
            description: "What it applies to, such as a site or a person.",
          },
          rule: { type: "string", description: "The user's words." },
          threadId: { type: "string" },
          messageId: { type: "string" },
        },
      },
    },
    mergeDomains: {
      type: "array",
      description:
        "Move all memories and receipt tags from an old domain into another active domain.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to"],
        properties: { from: { type: "string" }, to: { type: "string" } },
      },
    },
    questions: stringArray("Questions for the user, in their language. Usually empty."),
    receipt: {
      type: "string",
      description:
        "One or two sentences for the user about what changed, in their language. Empty when nothing is news.",
    },
  },
} as const;

/** The skill step of the dream: suggestions for work done again and again without a skill. */
export const BotSkillDreamResultSchema = Schema.Struct({
  suggestions: Schema.Array(
    Schema.Struct({
      skill: SkillNameSchema,
      action: Schema.Literals(["create", "update"]),
      message: Schema.String,
    }),
  ).check(Schema.isMaxLength(3)),
});
export type BotSkillDreamResult = typeof BotSkillDreamResultSchema.Type;

/** `BotSkillDreamResultSchema` as the JSON Schema the skill step's thread hands back. */
export const BOT_SKILL_DREAM_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["suggestions"],
  properties: {
    suggestions: {
      type: "array",
      maxItems: 3,
      description: "At most three. Empty when no repeated work lacks a skill.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["skill", "action", "message"],
        properties: {
          skill: {
            type: "string",
            description: "A lowercase hyphenated class-level name of two to five words.",
          },
          action: { type: "string", enum: ["create", "update"] },
          message: {
            type: "string",
            description:
              "One to three sentences in the user's language: the steps that keep repeating and why a skill helps.",
          },
        },
      },
    },
  },
} as const;

/** `POST /api/bots/memory/<command>`; every command but `dreamNow` only reads. */
export const BOT_MEMORY_ROUTE_PREFIX = `${BOT_API_PREFIX}/memory` as const;
export const BOT_MEMORY_COMMANDS = {
  list: "list",
  search: "search",
  source: "source",
  dreamNow: "dreamNow",
} as const;

const MemoryRowFields = {
  id: Schema.String,
  text: Schema.String,
  domains: Schema.Array(Schema.String),
  status: Schema.Literals(["temp", "active", "archived", "void"]),
  pinned: Schema.Boolean,
  uses: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.String),
  /** Null for a pinned row: it never cools. */
  heat: Schema.NullOr(Schema.Number),
  threadId: Schema.NullOr(Schema.String),
  messageId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
};

/** A fact or note as Settings shows it. */
export const BotMemoryRowSchema = Schema.Union([
  Schema.Struct({
    ...MemoryRowFields,
    kind: Schema.Literal("fact"),
    entity: Schema.String,
    source: Schema.Literals(["user", "inferred", "external"]),
  }),
  Schema.Struct({
    ...MemoryRowFields,
    kind: Schema.Literal("note"),
    source: Schema.Literals(["user", "inferred"]),
  }),
]);
export type BotMemoryRow = typeof BotMemoryRowSchema.Type;

export const BotMemoryListResponseSchema = Schema.Struct({
  facts: Schema.Array(BotMemoryRowSchema),
  notes: Schema.Array(BotMemoryRowSchema),
  domains: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      about: Schema.String,
      aliases: Schema.Array(Schema.String),
      archived: Schema.Boolean,
      updatedAt: Schema.String,
    }),
  ),
  bans: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      action: Schema.Literals(["open_url", "delete", "send", "pay"]),
      target: Schema.String,
      rule: Schema.String,
      status: Schema.Literals(["active", "void"]),
      createdAt: Schema.String,
    }),
  ),
});
export type BotMemoryListResponse = typeof BotMemoryListResponseSchema.Type;

export const BotMemorySearchRequestSchema = Schema.Struct({ query: Schema.String });
export const BotMemorySearchResponseSchema = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ id: Schema.String, line: Schema.String })),
});
export type BotMemorySearchResponse = typeof BotMemorySearchResponseSchema.Type;

export const BotMemorySourceRequestSchema = Schema.Struct({
  threadId: Schema.String,
  messageId: Schema.String,
});
const SourceMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  createdBy: Schema.NullOr(Schema.Literals(["user", "agent"])),
  text: Schema.String,
});
export const BotMemorySourceResponseSchema = Schema.Struct({
  message: Schema.NullOr(SourceMessage),
  neighbor: Schema.NullOr(SourceMessage),
});
export type BotMemorySourceResponse = typeof BotMemorySourceResponseSchema.Type;

export const BotDreamNowResponseSchema = Schema.Struct({
  started: Schema.Boolean,
  reason: Schema.String,
});
export type BotDreamNowResponse = typeof BotDreamNowResponseSchema.Type;

const { source: _source, ...reviewMemoryFields } = BotHandbackMemorySchema.fields;
/** A memory a chat review hands back; it reads only the user's own words, so the source is the user. */
export const BotReviewMemorySchema = Schema.Struct({
  ...reviewMemoryFields,
  sourceMessageId: Schema.optional(Schema.String),
});

/**
 * What a background review hands back: at most one skill suggestion (or null) and at most three
 * things to remember. Only the reviewed bot's own skills take part. The `_shared` skills are never
 * reviewed, listed or suggested, so there is no scope.
 */
export const SkillReviewResultSchema = Schema.Struct({
  skill: Schema.NullOr(
    Schema.Struct({
      action: Schema.Literals(["create", "update"]),
      name: SkillNameSchema,
      signal: SkillSuggestionSignalSchema,
      message: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(600)),
    }),
  ),
  memory: Schema.Array(BotReviewMemorySchema).check(Schema.isMaxLength(3)),
});
export type SkillReviewResult = typeof SkillReviewResultSchema.Type;

/** `SkillReviewResultSchema` as the JSON Schema the review thread's message passes as `outputSchema`. */
export const SKILL_REVIEW_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["skill", "memory"],
  properties: {
    skill: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["action", "name", "signal", "message"],
      properties: {
        action: { type: "string", enum: ["create", "update"] },
        name: {
          type: "string",
          description: "Folder name of the skill: lowercase words joined by hyphens.",
        },
        signal: { type: "string", enum: ["correction", "technique", "outdated_skill"] },
        message: {
          type: "string",
          description:
            "The lesson in one to three sentences, in the language of the user's messages.",
        },
      },
    },
    memory: {
      type: "array",
      maxItems: 3,
      description: "At most three things to remember. Empty when nothing is worth remembering.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "entity", "text", "domains", "pinned", "quote", "sourceMessageId"],
        properties: {
          type: HANDBACK_MEMORY_PROPERTIES.type,
          entity: HANDBACK_MEMORY_PROPERTIES.entity,
          text: HANDBACK_MEMORY_PROPERTIES.text,
          domains: HANDBACK_MEMORY_PROPERTIES.domains,
          pinned: HANDBACK_MEMORY_PROPERTIES.pinned,
          sourceMessageId: { type: "string", description: "The ID of the user message you quote." },
          quote: HANDBACK_MEMORY_PROPERTIES.quote,
        },
      },
    },
  },
} as const;

/** The user's switch for background review and automatic memory updates. */
export const SkillReviewSettingsSchema = Schema.Struct({ enabled: Schema.Boolean });
export type SkillReviewSettings = typeof SkillReviewSettingsSchema.Type;
export const DEFAULT_SKILL_REVIEW_SETTINGS: SkillReviewSettings = { enabled: true };

export const SkillReviewSettingsResponseSchema = Schema.Struct({
  settings: SkillReviewSettingsSchema,
});

/** Reviews the bot's chats that have runs nobody reviewed yet. `queued` is how many it started. */
export const SkillReviewNowRequestSchema = Schema.Struct({ botId: Schema.String });
export const SkillReviewNowResponseSchema = Schema.Struct({ queued: Schema.Int });

/** The one place the skill command names live; routes and the web client both read it. */
export const BOT_SKILL_COMMANDS = {
  list: "list",
  history: "history",
  revision: "revision",
  save: "save",
  delete: "delete",
  restore: "restore",
  suggestions: "suggestions",
  acceptSuggestion: "suggestions/accept",
  dismissSuggestion: "suggestions/dismiss",
  reviewSettings: "review/settings",
  setReviewSettings: "review/settings/set",
  reviewNow: "review/now",
} as const;
export type BotSkillCommand = keyof typeof BOT_SKILL_COMMANDS;

/** `POST /api/bots/files/<command>` reads and edits a bot's instructions and memory files. */
export const BOT_FILES_ROUTE_PREFIX = `${BOT_API_PREFIX}/files` as const;

export const BOT_FILE_COMMANDS = {
  read: "read",
  save: "save",
} as const;
export type BotFileCommand = keyof typeof BOT_FILE_COMMANDS;

/** Optional per-bot standing instructions (persona, tone); the only file Settings edits. */
export const BOT_INSTRUCTIONS_FILE = "INSTRUCTIONS.md";

export const BotFilePathSchema = Schema.Literals([BOT_INSTRUCTIONS_FILE]);
export type BotFilePath = typeof BotFilePathSchema.Type;

export const BotFileReadRequestSchema = Schema.Struct({
  botId: Schema.String,
  path: BotFilePathSchema,
});

/** `version` is the content's hash, or `null` while the file does not exist yet. */
export const BotFileSchema = Schema.Struct({
  path: BotFilePathSchema,
  content: Schema.String,
  version: Schema.NullOr(Schema.String),
});
export type BotFile = typeof BotFileSchema.Type;
export const BotFileResponseSchema = Schema.Struct({ file: BotFileSchema });

/** Refused with 409 when the file changed since `expectedVersion`. */
export const BotFileSaveRequestSchema = Schema.Struct({
  botId: Schema.String,
  path: BotFilePathSchema,
  content: Schema.String,
  expectedVersion: Schema.NullOr(Schema.String),
});
export type BotFileSaveRequest = typeof BotFileSaveRequestSchema.Type;

/** `GET /api/bots/memory`: what the bot remembers, read-only. The memory engine writes it. */
export const BOT_MEMORY_ROUTE = `${BOT_API_PREFIX}/memory` as const;

export const BotMemoryFactSchema = Schema.Struct({
  id: Schema.String,
  entity: Schema.String,
  text: Schema.String,
  domains: Schema.Array(Schema.String),
  source: Schema.Literals(["user", "inferred", "external"]),
  status: Schema.Literals(["temp", "active", "archived"]),
  pinned: Schema.Boolean,
  uses: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  messageId: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BotMemoryFact = typeof BotMemoryFactSchema.Type;

export const BotMemoryNoteSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  domains: Schema.Array(Schema.String),
  source: Schema.Literals(["user", "inferred"]),
  status: Schema.Literals(["temp", "active", "archived"]),
  pinned: Schema.Boolean,
  uses: Schema.Int,
  lastUsedAt: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  messageId: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BotMemoryNote = typeof BotMemoryNoteSchema.Type;

export const BotMemoryDomainSchema = Schema.Struct({
  name: Schema.String,
  about: Schema.String,
  aliases: Schema.Array(Schema.String),
  archived: Schema.Boolean,
  updatedAt: Schema.String,
});
export type BotMemoryDomain = typeof BotMemoryDomainSchema.Type;

/** `action` stays open so new ban actions reach the view before the UI has a label for them. */
export const BotMemoryBanSchema = Schema.Struct({
  id: Schema.String,
  action: Schema.String,
  target: Schema.String,
  rule: Schema.String,
  status: Schema.Literals(["active", "void"]),
  threadId: Schema.NullOr(Schema.String),
  messageId: Schema.optional(Schema.String),
  createdAt: Schema.String,
});
export type BotMemoryBan = typeof BotMemoryBanSchema.Type;

export const BotMemoryViewSchema = Schema.Struct({
  facts: Schema.Array(BotMemoryFactSchema),
  notes: Schema.Array(BotMemoryNoteSchema),
  domains: Schema.Array(BotMemoryDomainSchema),
  bans: Schema.Array(BotMemoryBanSchema),
});
export type BotMemoryView = typeof BotMemoryViewSchema.Type;

export const BOT_SCHEDULES_ROUTE = "/api/bots/schedules";
export const BotSchedulesRequestSchema = Schema.Struct({ botId: Schema.String });
export const BotScheduleUpdateSchema = Schema.Union([
  Schema.Struct({
    botId: Schema.String,
    id: ScheduledTaskId,
    kind: Schema.Literal("enabled"),
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    botId: Schema.String,
    id: ScheduledTaskId,
    kind: Schema.Literal("model"),
    modelSelection: ModelSelection,
  }),
]);
export type BotScheduleUpdate = typeof BotScheduleUpdateSchema.Type;
export const BotSchedulesResponseSchema = Schema.Struct({
  tasks: Schema.Array(ScheduledTask),
  timeZone: Schema.optional(Schema.String),
  models: Schema.Array(ModelSelection),
});
export type BotSchedulesResponse = typeof BotSchedulesResponseSchema.Type;
