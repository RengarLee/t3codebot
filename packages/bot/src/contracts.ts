import * as Schema from "effect/Schema";
import {
  ModelSelection,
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

/** `GET`: what the main bot remembers, as plain sentences; ids, kinds and domains stay internal. */
export const BOT_MEMORIES_ROUTE = "/api/bots/memories";
export const BotMemoriesResponseSchema = Schema.Struct({
  /** Checked by the nightly dream. Newest first. */
  formal: Schema.Array(Schema.String),
  /** Written by a session, not checked yet. Newest first. */
  temp: Schema.Array(Schema.String),
});
export type BotMemoriesResponse = typeof BotMemoriesResponseSchema.Type;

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

/** The one bot the user talks to; every other bot is a background sub-bot. */
export const MAIN_BOT_ID = "main";

/** Marker on T3 `notification` wakes sent by the bot server so Home hides the wake row. */
export const BOT_WAKE_NOTIFICATION_DETAIL = "bot:wake" as const;
export const BOT_SILENCE_STOP_REASON = "Session stopped after an hour without progress.";
export const BOT_SILENCE_RETRY_TEXT =
  "[Bot session] No progress for an hour. Check what is already done, continue from where you stopped, and finish with the handback.";

export interface BotMemoryTally {
  readonly used: number;
  readonly kept: number;
}

export function botReceiptWakeDetail({ used, kept }: BotMemoryTally): string {
  return `bot:wake:memory:${used}:${kept}`;
}

export function readBotMemoryTally(detail: string | undefined): BotMemoryTally | undefined {
  const counts = detail?.match(/^bot:wake:memory:(\d+):(\d+)$/);
  if (!counts) return undefined;
  const used = Number(counts[1]);
  const kept = Number(counts[2]);
  return Number.isSafeInteger(used) && Number.isSafeInteger(kept) ? { used, kept } : undefined;
}

export function isHiddenBotWakeNotification(
  item:
    | { readonly type?: string | undefined; readonly detail?: string | undefined }
    | null
    | undefined,
): boolean {
  return (
    item?.type === "notification" &&
    (item.detail === BOT_WAKE_NOTIFICATION_DETAIL || readBotMemoryTally(item.detail) !== undefined)
  );
}

export const BotRoleSchema = Schema.Literals(["main", "sub"]);
export type BotRole = typeof BotRoleSchema.Type;

export const BotSummarySchema = Schema.Struct({
  id: Schema.String,
  role: BotRoleSchema,
  name: Schema.String,
  status: Schema.String,
  summary: Schema.String,
  /** Kinds of work this bot owns and refuses; Bot routes by them. */
  inScope: Schema.Array(Schema.String),
  outOfScope: Schema.Array(Schema.String),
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
  /** One sentence on what the bot is for; Bot routes work to sub-bots by it. */
  summary: Schema.optional(Schema.String),
});
export type BotUpdateProfileRequest = typeof BotUpdateProfileRequestSchema.Type;

export const BotUpdateProfileResponseSchema = Schema.Struct({
  bot: BotSummarySchema,
});
export type BotUpdateProfileResponse = typeof BotUpdateProfileResponseSchema.Type;

/** What a memory says: a standing rule, a lesson, a state that changes, a fact, a decision, an approval. */
export const BotMemoryKindSchema = Schema.Literals([
  "rule",
  "lesson",
  "state",
  "fact",
  "decision",
  "approval",
]);
export type BotMemoryKind = typeof BotMemoryKindSchema.Type;

/** Who it came from. Only `user` may become a rule; `external` stays a fact forever. */
export const BotMemorySourceSchema = Schema.Literals(["user", "inferred", "external"]);
export type BotMemorySource = typeof BotMemorySourceSchema.Type;

/** `temp` is written by a session, `formal` only by the dream, `void` is kept but never shown. */
export const BotMemoryStatusSchema = Schema.Literals(["temp", "formal", "void"]);
export type BotMemoryStatus = typeof BotMemoryStatusSchema.Type;

/** One memory a session wants kept: a single self-contained sentence. */
export const BotTempMemorySchema = Schema.Struct({
  text: Schema.String,
  kind: BotMemoryKindSchema,
  source: BotMemorySourceSchema,
  /** Domains it is about, in the user's own words; empty for cross-domain. */
  domains: Schema.Array(Schema.String),
  /** Set when the user's words left it unclear whether this is standing or one-time. */
  unsure: Schema.Boolean,
});
export type BotTempMemory = typeof BotTempMemorySchema.Type;

/** A skill a session thinks should change (`update`) or exist (`new`). */
export const BotTempSkillSchema = Schema.Struct({
  kind: Schema.Literals(["update", "new"]),
  /** The skill's name; for `new`, the proposed name. */
  skill: Schema.String,
  /** What to change and why, or the steps and commands in order, each with where it happened. */
  note: Schema.String,
});
export type BotTempSkill = typeof BotTempSkillSchema.Type;

/** What every Bot session must hand back (交回). T3 enforces it as the launch's `outputSchema`. */
export const BotSessionReceiptSchema = Schema.Struct({
  status: Schema.Literals(["done", "blocked", "needs_decision", "waiting_user"]),
  outcome: Schema.String,
  artifacts: Schema.Array(Schema.String),
  /** Receipts from before the handback grew these fields decode without them. */
  summary: Schema.optional(Schema.String),
  decided: Schema.optional(Schema.Array(Schema.String)),
  open: Schema.optional(Schema.Array(Schema.String)),
  domains: Schema.optional(Schema.Array(Schema.String)),
  references: Schema.optional(Schema.Array(Schema.String)),
  skillsUsed: Schema.optional(Schema.Array(Schema.String)),
  memoriesUsed: Schema.optional(Schema.Array(Schema.String)),
  memories: Schema.optional(Schema.Array(BotTempMemorySchema)),
  skills: Schema.optional(Schema.Array(BotTempSkillSchema)),
});
export type BotSessionReceipt = typeof BotSessionReceiptSchema.Type;

const stringList = (description: string) =>
  ({ type: "array", items: { type: "string" }, description }) as const;

/** `BotSessionReceiptSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_SESSION_RECEIPT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "outcome",
    "artifacts",
    "summary",
    "decided",
    "open",
    "domains",
    "references",
    "skillsUsed",
    "memoriesUsed",
    "memories",
    "skills",
  ],
  properties: {
    status: { type: "string", enum: ["done", "blocked", "needs_decision", "waiting_user"] },
    outcome: {
      type: "string",
      description:
        "Concise 1-2 sentence takeaway (under 200 chars): what happened or what is needed. Keep full details in the session thread or files.",
    },
    artifacts: stringList("Paths or links to what the session produced. Empty when none."),
    summary: {
      type: "string",
      description: "One sentence: what this session did, for the work log.",
    },
    decided: stringList("Choices you made on your own that the user should know about."),
    open: stringList("What is left undone or blocked, one item each."),
    domains: stringList("Domains this work belonged to, including any you picked up mid-way."),
    references: stringList("Earlier sessions or files you followed as a reference."),
    skillsUsed: stringList("Names of skills you read and followed."),
    memoriesUsed: stringList("Short ids of memories that changed what you did."),
    memories: {
      type: "array",
      description:
        "Temporary memories per the memory rules: each one self-contained sentence naming its subject. Empty when nothing qualifies.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "kind", "source", "domains", "unsure"],
        properties: {
          text: { type: "string" },
          kind: {
            type: "string",
            enum: ["rule", "lesson", "state", "fact", "decision", "approval"],
          },
          source: { type: "string", enum: ["user", "inferred", "external"] },
          domains: { type: "array", items: { type: "string" } },
          unsure: {
            type: "boolean",
            description: "True when it is unclear whether the user meant it as standing.",
          },
        },
      },
    },
    skills: {
      type: "array",
      description:
        "Temporary skills: a skill you used that should change, or ordered steps worth keeping as a new skill. Empty when none.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "skill", "note"],
        properties: {
          kind: { type: "string", enum: ["update", "new"] },
          skill: { type: "string" },
          note: { type: "string" },
        },
      },
    },
  },
} as const;

/** What a "Create sub-bot" session hands back; the bot server builds the sub-bot from it. */
export const BotSubBotSpecSchema = Schema.Struct({
  name: Schema.String,
  summary: Schema.String,
  inScope: Schema.Array(Schema.String),
  outOfScope: Schema.Array(Schema.String),
  instructions: Schema.optional(Schema.String),
  projects: Schema.Array(Schema.String),
  workingFolders: Schema.optional(Schema.Array(Schema.String)),
});
export type BotSubBotSpec = typeof BotSubBotSpecSchema.Type;

/** `BotSubBotSpecSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_SUB_BOT_SPEC_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "name",
    "summary",
    "inScope",
    "outOfScope",
    "instructions",
    "projects",
    "workingFolders",
  ],
  properties: {
    name: { type: "string", description: "Short display name, unique among sub-bots." },
    summary: { type: "string", description: "One sentence: what this sub-bot is for." },
    inScope: {
      type: "array",
      items: { type: "string" },
      description: "2-5 short phrases of work it owns, split by workflow (used for Home routing).",
    },
    outOfScope: {
      type: "array",
      items: { type: "string" },
      description: "Short phrases of work it must not take, and where that work goes instead.",
    },
    instructions: {
      type: "string",
      description:
        "Concise standing instructions for this sub-bot's role, tone, and boundaries in the user's language (no generic boilerplate). When workingFolders already contain project docs, defer to them instead of inventing a conflicting syllabus. Empty when unnecessary.",
    },
    projects: {
      type: "array",
      items: { type: "string" },
      description:
        "Absolute folder paths of the projects it may hand code work to. Empty when it does no code work.",
    },
    workingFolders: {
      type: "array",
      items: { type: "string" },
      description:
        "Absolute local folder paths the user explicitly approved this sub-bot to read and work in directly. Empty when none were requested.",
    },
  },
} as const;

/** What an "Update working folders" session hands back; the bot server validates and applies it. */
export const BotWorkingFoldersUpdateSchema = Schema.Struct({
  botId: Schema.String,
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
});
export type BotWorkingFoldersUpdate = typeof BotWorkingFoldersUpdateSchema.Type;

/** `BotWorkingFoldersUpdateSchema` as the JSON Schema Home passes to `t3_thread_launch`. */
export const BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["botId", "add", "remove"],
  properties: {
    botId: {
      type: "string",
      description: 'Target bot id ("main" for Bot itself, or the sub-bot botId from the roster).',
    },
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
export const BUILTIN_SKILL_NAMES = ["skill-improver", "memory-rules"] as const;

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

/** The nightly dream's background sessions; nobody's matter, so they never wake Home as one. */
export const DREAM_TITLE_PREFIX = "Dream: ";

/** The bot's own upkeep threads (dream, skill review): they sit in its project but are never shown. */
export function isBotBackgroundThreadTitle(title: string): boolean {
  return title.startsWith(DREAM_TITLE_PREFIX) || title.startsWith(SKILL_REVIEW_TITLE_PREFIX);
}

/** What the memory step of the dream hands back. */
export const BotDreamResultSchema = Schema.Struct({
  decisions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      action: Schema.Literals(["promote", "merge", "drop"]),
      text: Schema.String,
      kind: BotMemoryKindSchema,
      domains: Schema.Array(Schema.String),
      into: Schema.String,
    }),
  ),
  voids: Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })),
  missed: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      kind: BotMemoryKindSchema,
      domains: Schema.Array(Schema.String),
    }),
  ),
  domains: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      about: Schema.String,
      aliases: Schema.Array(Schema.String),
      archived: Schema.Boolean,
      mergeInto: Schema.String,
    }),
  ),
  bans: Schema.Array(
    Schema.Struct({ target: Schema.String, threadId: Schema.String, messageId: Schema.String }),
  ),
  lifts: Schema.Array(
    Schema.Struct({ id: Schema.String, threadId: Schema.String, messageId: Schema.String }),
  ),
  questions: Schema.Array(Schema.String),
  receipt: Schema.String,
});
export type BotDreamResult = typeof BotDreamResultSchema.Type;

const memoryKindEnum: ReadonlyArray<string> = [
  "rule",
  "lesson",
  "state",
  "fact",
  "decision",
  "approval",
];
const strictObject = (properties: Readonly<Record<string, Schema.Json>>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

/** `BotDreamResultSchema` as the JSON Schema the dream's session hands back. */
export const BOT_DREAM_JSON_SCHEMA = strictObject({
  decisions: {
    type: "array",
    description:
      "One per temporary memory you decided on; leave out the ones you cannot judge yet.",
    items: strictObject({
      id: { type: "string", description: "The temporary memory's id." },
      action: { type: "string", enum: ["promote", "merge", "drop"] },
      text: {
        type: "string",
        description: "The final sentence, self-contained, naming its subject.",
      },
      kind: { type: "string", enum: memoryKindEnum },
      domains: { type: "array", items: { type: "string" } },
      into: {
        type: "string",
        description: "For merge: the formal memory id it updates. Else empty.",
      },
    }),
  },
  voids: {
    type: "array",
    description: "Formal memories that are now wrong or replaced.",
    items: strictObject({ id: { type: "string" }, reason: { type: "string" } }),
  },
  missed: {
    type: "array",
    description:
      "Standing instructions or corrections in the user's own words that no memory holds yet.",
    items: strictObject({
      text: { type: "string" },
      kind: { type: "string", enum: memoryKindEnum },
      domains: { type: "array", items: { type: "string" } },
    }),
  },
  domains: {
    type: "array",
    description:
      "Domains to create, describe, archive, or merge into another (mergeInto, else empty).",
    items: strictObject({
      name: { type: "string" },
      about: { type: "string", description: "One sentence: what this domain is about." },
      aliases: { type: "array", items: { type: "string" } },
      archived: { type: "boolean" },
      mergeInto: { type: "string" },
    }),
  },
  bans: {
    type: "array",
    description: "Only for the user's own 'never open <site>' in user_words.",
    items: strictObject({
      target: { type: "string", description: "The site's address, such as example.com." },
      threadId: { type: "string", description: "The user_words entry that says it." },
      messageId: { type: "string", description: "That entry's messageId." },
    }),
  },
  lifts: {
    type: "array",
    description: "Current bans the user's own words in user_words now allow again.",
    items: strictObject({
      id: { type: "string", description: "The ban's id." },
      threadId: { type: "string", description: "The user_words entry that says it." },
      messageId: { type: "string", description: "That entry's messageId." },
    }),
  },
  questions: {
    type: "array",
    items: { type: "string" },
    description: "Things only the user can settle, asked plainly. Empty when none.",
  },
  receipt: {
    type: "string",
    description: "One or two plain sentences for the user about what was remembered or changed.",
  },
});

/** What the skills step of the dream hands back: whole skill files to write, and notes to retire. */
export const BotSkillDreamResultSchema = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      content: Schema.String,
      reason: Schema.String,
      notes: Schema.Array(Schema.String),
    }),
  ),
  retire: Schema.Array(Schema.String),
  receipt: Schema.String,
});
export type BotSkillDreamResult = typeof BotSkillDreamResultSchema.Type;

/** `BotSkillDreamResultSchema` as the JSON Schema the skills step hands back. */
export const BOT_SKILL_DREAM_JSON_SCHEMA = strictObject({
  skills: {
    type: "array",
    description: "Skills to create or rewrite, each as the complete new SKILL.md. Empty when none.",
    items: strictObject({
      name: {
        type: "string",
        description: "Folder name: lowercase letters, digits and single hyphens.",
      },
      content: { type: "string", description: "The whole SKILL.md, front matter first." },
      reason: { type: "string", description: "Why, in one sentence." },
      notes: {
        type: "array",
        items: { type: "string" },
        description: "Ids of the temporary skill notes this covers.",
      },
    }),
  },
  retire: {
    type: "array",
    items: { type: "string" },
    description: "Ids of temporary skill notes that are not worth acting on.",
  },
  receipt: {
    type: "string",
    description:
      "One plain sentence for the user about which ways of doing things changed, without the word skill. Empty when none.",
  },
});

/** A session Home starts only to write the user's "remember this" down; it never wakes Home. */
export const REMEMBER_TITLE_PREFIX = "Remember: ";

export const BOT_MEMORY_OP_TEXT_MAX_LENGTH = 400;

/**
 * One change a review makes to memory. Scope `user` is `USER.md`, `bot` the reviewed bot's
 * `MEMORY.md`. `old` is the exact text of the line to replace or remove ("" for add); `text` is the
 * new line ("" for remove). Flat, so its JSON Schema stays strict-mode friendly.
 */
export const BotMemoryOpSchema = Schema.Struct({
  op: Schema.Literals(["add", "replace", "remove"]),
  scope: Schema.Literals(["bot", "user"]),
  old: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_OP_TEXT_MAX_LENGTH)),
  text: Schema.String.check(Schema.isMaxLength(BOT_MEMORY_OP_TEXT_MAX_LENGTH)),
});
export type BotMemoryOp = typeof BotMemoryOpSchema.Type;

/**
 * What a background review hands back: at most one skill suggestion (or null) and at most three
 * memory changes. Only the reviewed bot's own skills take part. The `_shared` skills are never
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
  memory: Schema.Array(BotMemoryOpSchema).check(Schema.isMaxLength(3)),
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
      description: "At most three changes to memory. Empty when nothing is worth remembering.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["op", "scope", "old", "text"],
        properties: {
          op: { type: "string", enum: ["add", "replace", "remove"] },
          scope: {
            type: "string",
            enum: ["bot", "user"],
            description: "user: about the user as a person. bot: about this bot's work.",
          },
          old: {
            type: "string",
            maxLength: BOT_MEMORY_OP_TEXT_MAX_LENGTH,
            description:
              'For replace and remove: the exact text of the memory line, without "- ". Empty for add.',
          },
          text: {
            type: "string",
            maxLength: BOT_MEMORY_OP_TEXT_MAX_LENGTH,
            description: "For add and replace: the new line, one short fact. Empty for remove.",
          },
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
  history: "history",
  restore: "restore",
} as const;
export type BotFileCommand = keyof typeof BOT_FILE_COMMANDS;

/** Optional per-bot standing instructions (role, tone, boundaries); starts empty with no boilerplate. */
export const BOT_INSTRUCTIONS_FILE = "INSTRUCTIONS.md";
/** One bot's memory: facts and preferences about its own work. */
export const BOT_MEMORY_FILE = "MEMORY.md";
/** Facts about the user as a person, shared by every bot (it lives in `_shared/`). */
export const BOT_USER_MEMORY_FILE = "USER.md";
/** A memory file's size cap in UTF-8 bytes; both are copied into every session's instructions. */
export const BOT_MEMORY_MAX_BYTES = 4096;
export const BOT_MEMORY_HISTORY_LIMIT = 50;

/**
 * The only files these commands touch. `USER.md` is the shared `_shared/USER.md` whatever the
 * bot; the others are in that bot's folder.
 */
export const BotFilePathSchema = Schema.Literals([
  BOT_INSTRUCTIONS_FILE,
  BOT_MEMORY_FILE,
  BOT_USER_MEMORY_FILE,
]);
export type BotFilePath = typeof BotFilePathSchema.Type;

export const BotMemoryFilePathSchema = Schema.Literals([BOT_MEMORY_FILE, BOT_USER_MEMORY_FILE]);
export type BotMemoryFilePath = typeof BotMemoryFilePathSchema.Type;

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

/** Refused with 409 when the file changed since `expectedVersion` (the bot server writes memory too). */
export const BotFileSaveRequestSchema = Schema.Struct({
  botId: Schema.String,
  path: BotFilePathSchema,
  content: Schema.String,
  expectedVersion: Schema.NullOr(Schema.String),
});
export type BotFileSaveRequest = typeof BotFileSaveRequestSchema.Type;

/**
 * Why a memory revision exists: a background review remembered something, the user edited it in
 * Settings, the old memory files were moved in, or the file changed outside the bot server.
 */
export const BotMemoryRevisionTriggerSchema = Schema.Literals([
  "review",
  "user_manual",
  "migration",
  "external",
]);
export type BotMemoryRevisionTrigger = typeof BotMemoryRevisionTriggerSchema.Type;

export const BotMemoryRevisionSchema = Schema.Struct({
  revision: Schema.Int,
  content: Schema.String,
  trigger: BotMemoryRevisionTriggerSchema,
  reason: Schema.String,
  /** The chat a review remembered this from; null otherwise. */
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type BotMemoryRevision = typeof BotMemoryRevisionSchema.Type;

export const BotFileHistoryRequestSchema = Schema.Struct({
  botId: Schema.String,
  path: BotMemoryFilePathSchema,
});
/** Newest first, at most `BOT_MEMORY_HISTORY_LIMIT`. */
export const BotFileHistoryResponseSchema = Schema.Struct({
  revisions: Schema.Array(BotMemoryRevisionSchema),
});
export type BotFileHistoryResponse = typeof BotFileHistoryResponseSchema.Type;

export const BotFileRestoreRequestSchema = Schema.Struct({
  botId: Schema.String,
  path: BotMemoryFilePathSchema,
  revision: Schema.Int,
  expectedVersion: Schema.NullOr(Schema.String),
});
export type BotFileRestoreRequest = typeof BotFileRestoreRequestSchema.Type;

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
