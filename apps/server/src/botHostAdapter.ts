import {
  BotHostAuthError,
  BotHostError,
  BotServerHost,
  type BotRequestAccess,
  type BotHostHomeDispatch,
  type BotHostOrchestrationShape,
  type BotHostThreadInfo,
  type BotHostThreadLifecycleEvent,
  type BotHostThreadMessage,
} from "@t3tools/bot/server/host";
export { botStoreLayer } from "@t3tools/bot/server/db";
import {
  BOT_HOME_MCP_EXPOSURE,
  BOT_HOME_MCP_TOOLS,
  BotToolGuardRegistry,
} from "@t3tools/bot/server/banGuard";
import { BotStore, getRetiredBotProjectIds } from "@t3tools/bot/server/db";
import { dispatchHomeMessage, readHomeHandoffRun } from "@t3tools/bot/server/homeContext";
import { botHttpRoutesLayer } from "@t3tools/bot/server/http";
import { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EventId,
  MessageId,
  OrchestrationV2ConversationMessageJson,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- Adds visibility to existing MCP registrations.
import * as McpServer from "effect/ai/McpServer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, type HttpServerRequest } from "effect/http";
import {
  BOT_ACTIVITY_DAY_WAIT_LIMIT,
  BotActivityDayWaitSchema,
  BOT_BACKGROUND_TITLE_PREFIXES,
  BOT_SILENCE_STOP_REASON,
  type BotScheduleUpdate,
  type BotSessionsRequest,
} from "@t3tools/bot/contracts";

import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { SessionStore } from "./auth/SessionStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as OrchestratorV2 from "./orchestration-v2/Orchestrator.ts";
import { isSlashCommandMessage } from "./orchestration-v2/ContextHandoffDelivery.ts";
import { EventSinkV2 } from "./orchestration-v2/EventSink.ts";
import { layerEventSink } from "./orchestration-v2/runtimeLayer.ts";
import * as ProjectStoreV2 from "./orchestration-v2/ProjectStore.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import type * as Ws from "./ws.ts";

function toHostError(operation: string, cause: unknown): BotHostError {
  return new BotHostError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });
}

const EvidenceMessage = OrchestrationV2ConversationMessageJson.mapFields((fields) => ({
  ...fields,
  createdBy: Schema.optional(fields.createdBy),
  creationSource: Schema.optional(fields.creationSource),
}));
const decodeEvidenceMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(EvidenceMessage));

const isResultFrame = Schema.is(Schema.Struct({ type: Schema.Literal("result") }));
const decodeSettingsEnvironment = Schema.decodeUnknownEffect(
  Schema.Record(Schema.String, Schema.String),
);
const encodeVerificationSettings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isUnexpectedVerificationAction = Schema.is(
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literals(["api_retry", "model_refusal_fallback", "permission_denied"]),
  }),
);
const isVerificationResult = Schema.is(
  Schema.Struct({
    type: Schema.Literal("result"),
    subtype: Schema.Literal("success"),
    is_error: Schema.Literal(false),
    num_turns: Schema.Literal(1),
    stop_reason: Schema.Literal("end_turn"),
    terminal_reason: Schema.optionalKey(Schema.Literal("completed")),
    permission_denials: Schema.Tuple([]),
    result: Schema.String,
  }),
);

const verificationEnvironment = {
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_RETRY_WATCHDOG: "0",
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "0",
  CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

export const makeGenerateHomeVerification = (
  fs: FileSystem.FileSystem,
  query: (
    input: Parameters<typeof claudeQuery>[0],
  ) => AsyncIterable<unknown> & { close(): void } = claudeQuery,
): NonNullable<BotHostOrchestrationShape["generateHomeVerification"]> =>
  Effect.fn("botHostAdapter.generateHomeVerification")(
    function* ({ instructions, prompt, runtime }) {
      const { model, environment, binaryPath, cwd, settings, settingSources } = runtime;
      if (!model.trim() || !cwd.trim()) return yield* Effect.fail("missing runtime");
      const settingsFile = yield* fs.makeTempFileScoped({
        prefix: "t3-home-verify-",
        suffix: ".json",
      });
      const transport = Object.fromEntries(
        Object.entries(settings ?? {}).filter(([key]) =>
          [
            "apiKeyHelper",
            "proxyAuthHelper",
            "awsCredentialExport",
            "awsAuthRefresh",
            "gcpAuthRefresh",
            "forceLoginMethod",
            "forceLoginOrgUUID",
            "forceLoginGatewayUrl",
            "gatewayInternalNetworks",
            "allowedProviders",
            "availableModels",
            "deniedModels",
            "enforceAvailableModels",
            "availableModelsMatch",
            "modelOverrides",
          ].includes(key),
        ),
      );
      const settingsEnv = yield* decodeSettingsEnvironment(settings?.env ?? {});
      // CLI settings override the process environment. Keep the Home's flag-tier credentials off argv.
      yield* fs.writeFileString(
        settingsFile,
        yield* encodeVerificationSettings({
          ...transport,
          env: { ...settingsEnv, ...verificationEnvironment },
          disableAllHooks: true,
          fallbackModel: [],
          disableClaudeAiConnectors: true,
        }),
        { mode: 0o600 },
      );
      const run = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            query({
              prompt,
              options: {
                model,
                cwd,
                env: { ...environment, ...verificationEnvironment },
                ...(binaryPath === undefined ? {} : { pathToClaudeCodeExecutable: binaryPath }),
                tools: [],
                mcpServers: {},
                strictMcpConfig: true,
                permissionMode: "dontAsk",
                skills: [],
                maxTurns: 1,
                persistSession: false,
                promptSuggestions: false,
                title: "Home routing",
                systemPrompt: instructions,
                settings: settingsFile,
                extraArgs: {
                  "safe-mode": null,
                  "disable-slash-commands": null,
                  ...(settingSources === undefined ? {} : { "setting-sources": settingSources }),
                },
              },
            }),
          catch: () => "Home verification could not start",
        }),
        (session) => Effect.sync(() => session.close()),
      );
      return yield* Effect.tryPromise({
        try: async () => {
          let reply: string | undefined;
          for await (const frame of run) {
            if (isUnexpectedVerificationAction(frame))
              throw new Error("Unexpected verification action");
            if (!isResultFrame(frame)) continue;
            if (reply !== undefined || !isVerificationResult(frame))
              throw new Error("Invalid verification result");
            reply = frame.result;
          }
          if (reply === undefined) throw new Error("Verification ended without a completed reply");
          return reply;
        },
        catch: () => "Home verification response was invalid",
      });
    },
    Effect.scoped,
    Effect.timeout("45 seconds"),
    Effect.mapError(
      () =>
        new BotHostError({
          operation: "generateHomeVerification",
          detail: "Home verification did not complete.",
        }),
    ),
  );

export const makeReadHomeRoutingSource = (sql: SqlClient.SqlClient) =>
  Effect.fn("botHostAdapter.readHomeRoutingSource")(
    function* (threadId: string, messageId: string) {
      const [row] = yield* sql<{
        payload_json: string;
        restartContinuationOfRunId: string | null;
        sourceMessageId: string | null;
      }>`
        SELECT m.payload_json, json_extract(r.payload_json, '$.restartContinuationOfRunId') AS restartContinuationOfRunId,
          json_extract(source.payload_json, '$.userMessageId') AS sourceMessageId
        FROM orchestration_v2_projection_messages m
        LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id = m.thread_id AND r.run_id = m.run_id
          AND json_extract(r.payload_json, '$.userMessageId') = m.message_id
        LEFT JOIN orchestration_v2_projection_runs source ON source.thread_id = r.thread_id
          AND source.run_id = json_extract(r.payload_json, '$.restartContinuationOfRunId')
        WHERE m.thread_id = ${threadId} AND m.message_id = ${messageId} AND m.role = 'user' AND m.streaming = 0
      `;
      if (!row) return null;
      const message = yield* decodeEvidenceMessage(row.payload_json);
      return {
        messageId: message.id,
        text: message.text,
        hasAttachments: message.attachments.length > 0,
        isDirectUser: isDirectUserMessage(message),
        senderThreadId: message.senderThreadId ?? null,
        createdBy: message.createdBy ?? null,
        creationSource: message.creationSource ?? null,
        notification: message.notification ?? null,
        scheduledTaskId: message.scheduledTaskId ?? null,
        restartContinuationOfRunId: row.restartContinuationOfRunId,
        sourceMessageId: row.sourceMessageId,
      };
    },
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => toHostError("readHomeRoutingSource", cause)),
  );

export const makeReadHomeDispatch = (sql: SqlClient.SqlClient, environmentId: EnvironmentId) =>
  Effect.fn("botHostAdapter.readHomeDispatch")(
    function* (nativeThreadId: string) {
      const [row] = yield* sql<
        Omit<BotHostHomeDispatch, "link" | "environmentId"> & { title: string }
      >`
        SELECT t.thread_id AS threadId, t.project_id AS projectId, t.title,
          json_extract(t.payload_json, '$.settledAt') AS settledAt,
          json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
          json_extract(m.payload_json, '$.senderThreadId') AS senderThreadId,
          m.message_id AS firstMessageId, json_extract(m.payload_json, '$.text') AS firstMessageText,
          r.run_id AS initialRunId
        FROM orchestration_v2_projection_threads t
        JOIN orchestration_v2_projection_messages m ON m.thread_id = t.thread_id AND m.message_id = t.thread_id
        JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id AND r.ordinal = 1
          AND r.run_id = m.run_id AND json_extract(r.payload_json, '$.userMessageId') = m.message_id
        WHERE t.thread_id = ${nativeThreadId} AND t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.creationSource') = 'mcp' AND json_extract(t.payload_json, '$.createdBy') = 'agent'
          AND m.role = 'user' AND m.streaming = 0 AND json_extract(m.payload_json, '$.creationSource') = 'mcp'
          AND json_extract(m.payload_json, '$.createdBy') = 'agent' AND json_type(m.payload_json, '$.senderThreadId') = 'text'
          AND json_type(m.payload_json, '$.text') = 'text'
      `;
      if (!row) return null;
      const { title, ...dispatch } = row;
      return {
        ...dispatch,
        environmentId,
        link: formatThreadLink(
          { environmentId, threadId: ThreadId.make(dispatch.threadId) },
          title,
        ),
      };
    },
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => toHostError("readHomeDispatch", cause)),
  );

type MessageDispatch = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;

function isDirectUserInput(message: typeof EvidenceMessage.Type | MessageDispatch) {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.idleCompaction === undefined &&
    message.delegatedCompletion === undefined &&
    message.context?.guest === undefined
  );
}

function isDirectUserMessage(message: typeof EvidenceMessage.Type) {
  return (
    message.role === "user" &&
    !message.streaming &&
    !message.workflowScript &&
    isDirectUserInput(message)
  );
}

function canResetHome(command: MessageDispatch) {
  return (
    isDirectUserInput(command) &&
    !command.freshContext &&
    command.guestMessageId === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined &&
    command.steerFollowUpAfterRunOrdinal === undefined &&
    command.usageLimitRecoveryRequestId === undefined &&
    (command.dispatchMode.type === "start_immediately" ||
      command.dispatchMode.type === "queue_after_active") &&
    !isSlashCommandMessage({ role: "user", text: command.text }) &&
    command.text.trimStart().search(SKILL_MENTION_PATTERN) !== 0
  );
}

export const makeReadHomeBanEvidence = (sql: SqlClient.SqlClient) =>
  Effect.fn("botHostAdapter.readHomeBanEvidence")(
    function* (threadId: string, after: number | null) {
      const readCursor = Effect.gen(function* () {
        const [home] = yield* sql<{ cursor: number }>`
          SELECT COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}), 0) AS cursor
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND deleted_at IS NULL
        `;
        if (home === undefined) {
          return yield* new BotHostError({
            operation: "readHomeBanEvidence",
            detail: "Home thread is unavailable",
          });
        }
        return home.cursor;
      });
      if (after !== null && (yield* readCursor) === after) return { cursor: after, messages: [] };
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const cursor = yield* readCursor;
          let earliest: string | null = null;
          if (after !== null && after < cursor) {
            const [delta] = yield* sql<{ versions: number; earliest: string | null }>`
              SELECT COUNT(*) AS versions, MIN(m.created_at) AS earliest
              FROM orchestration_events e LEFT JOIN orchestration_v2_projection_messages m
                ON e.application_event_version = 2 AND e.event_type = 'message.updated'
                AND m.message_id = json_extract(e.payload_json, '$.id')
                AND m.thread_id = ${threadId} AND m.role = 'user' AND m.streaming = 0
              WHERE e.aggregate_kind = 'thread' AND e.stream_id = ${threadId}
                AND e.stream_version >= ${after} AND e.stream_version < ${cursor}
            `;
            // A gap means retention removed unread events. Recover from the current projection.
            if (delta?.versions === cursor - after) {
              earliest = delta.earliest;
              if (earliest === null) return { cursor, messages: [] };
            }
          }
          // Re-delivery of an old message must include any newer decisions that superseded it.
          const rows = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_messages
            WHERE thread_id = ${threadId} AND role = 'user' AND streaming = 0
              ${earliest === null ? sql`` : sql`AND created_at >= ${earliest}`}
            ORDER BY created_at ASC, rowid ASC
          `;
          const messages = yield* Effect.forEach(rows, (row) =>
            decodeEvidenceMessage(row.payload_json),
          );
          return {
            cursor,
            messages: messages.filter(isDirectUserMessage).map(({ id, text }) => ({ id, text })),
          };
        }),
      );
    },
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) =>
      cause._tag === "BotHostError" ? cause : toHostError("readHomeBanEvidence", cause),
    ),
  );

export const readHomeChoiceTurn = Effect.fn("botHostAdapter.readHomeChoiceTurn")(function* (
  threadId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND role = 'user' AND streaming = 0 AND run_id = (
      SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status IN ('preparing', 'starting', 'running', 'waiting')
      ORDER BY ordinal DESC LIMIT 1
    )
    ORDER BY created_at DESC, rowid DESC
  `;
  const messages = yield* Effect.forEach(rows, (row) => decodeEvidenceMessage(row.payload_json));
  const latest = messages.find(isDirectUserMessage);
  if (
    latest === undefined ||
    latest.attachments.length > 0 ||
    (latest.context?.records.length ?? 0) > 0
  )
    return null;
  const current = { messageId: latest.id, text: latest.text, clarification: null };
  if (rows.length !== 1) return current;
  const [prior] = yield* sql<{ prompt: string | null; reply: string | null }>`
    SELECT
      (SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = p.thread_id AND run_id = p.run_id AND role = 'user'
       ORDER BY created_at DESC, rowid DESC LIMIT 1) AS prompt,
      (SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id = p.thread_id AND run_id = p.run_id
       ORDER BY created_at DESC, rowid DESC LIMIT 1) AS reply
    FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_runs p
      ON p.thread_id = r.thread_id AND p.ordinal = r.ordinal - 1
    WHERE r.run_id = ${latest.runId} AND p.status = 'completed'`;
  if (!prior?.prompt || !prior.reply) return current;
  const prompt = yield* decodeEvidenceMessage(prior.prompt);
  const reply = yield* decodeEvidenceMessage(prior.reply);
  if (
    !isDirectUserMessage(prompt) ||
    prompt.attachments.length ||
    prompt.context?.records.length ||
    reply.role !== "assistant" ||
    reply.streaming
  )
    return current;
  return {
    ...current,
    clarification: {
      answer: prompt.text,
      question: reply.text,
      askedAt: DateTime.formatIso(reply.createdAt),
    },
  };
});

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeDispatches = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, parentId: Schema.String })),
  ),
);

export const readBotSessionRows = Effect.fn("botHostAdapter.readSessionRows")(function* (
  input: BotSessionsRequest & {
    readonly projectIds: ReadonlyArray<string>;
    readonly dispatches?: ReadonlyArray<{ threadId: string; parentId: string }>;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  // The first run's sender survives later messages; forks/subagents already have native lineage.
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly parent_id: string;
    readonly created_at: string;
  }>`
    WITH RECURSIVE dispatches AS MATERIALIZED (SELECT json_extract(value,'$.threadId') AS id,json_extract(value,'$.parentId') AS parent_id FROM json_each(${encodeDispatches(input.dispatches ?? [])})),
    sessions AS MATERIALIZED (
      SELECT t.thread_id, t.created_at,
        COALESCE(d.parent_id,json_extract(t.payload_json, '$.lineage.parentThreadId'),
          CASE WHEN json_extract(t.payload_json, '$.createdBy') = 'agent' THEN (
            SELECT json_extract(m.payload_json, '$.senderThreadId')
            FROM orchestration_v2_projection_messages m
            WHERE m.message_id = (
              SELECT json_extract(r.payload_json, '$.userMessageId')
              FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id
              ORDER BY r.ordinal LIMIT 1
            )
          ) END) AS parent_id
      FROM orchestration_v2_projection_threads t
      LEFT JOIN dispatches d ON d.id=t.thread_id
      WHERE t.deleted_at IS NULL
        AND (d.id IS NOT NULL OR (t.project_id IN ${sql.in(input.projectIds)}
        AND ${sql.and(BOT_BACKGROUND_TITLE_PREFIXES.map((prefix) => sql`substr(t.title, 1, ${prefix.length}) != ${prefix}`))}))
    ), descendants(thread_id) AS (
      SELECT thread_id FROM sessions WHERE parent_id = ${input.parentThreadId}
      UNION
      SELECT s.thread_id FROM sessions s JOIN descendants d ON s.parent_id = d.thread_id
      WHERE ${input.descendants ? 1 : 0} = 1 AND s.thread_id != ${input.parentThreadId}
    )
    SELECT s.thread_id, s.parent_id, s.created_at
    FROM sessions s JOIN descendants d ON s.thread_id = d.thread_id
    WHERE s.thread_id != ${input.parentThreadId}
      ${
        input.cursor === undefined
          ? sql``
          : input.descendants
            ? sql`AND (s.created_at, s.thread_id) > (${input.cursor.createdAt}, ${input.cursor.threadId})`
            : sql`AND (s.created_at, s.thread_id) < (${input.cursor.createdAt}, ${input.cursor.threadId})`
      }
    ORDER BY s.created_at ${input.descendants ? sql`ASC` : sql`DESC`}, s.thread_id ${input.descendants ? sql`ASC` : sql`DESC`}
    LIMIT 41
  `;
  return { rows: rows.slice(0, 40), hasMore: rows.length > 40 };
});

const decodeDayWaits = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(BotActivityDayWaitSchema)),
);

export const makeReadActivityDayEvidence = (
  sql: SqlClient.SqlClient,
): NonNullable<BotHostOrchestrationShape["readActivityDayEvidence"]> =>
  Effect.fn("botHostAdapter.readActivityDayEvidence")(function* ({ runIds, startAt, endAt }) {
    const rows = yield* sql<{
      runId: string;
      parentThreadId: string | null;
      workStartedAt: string | null;
      waits: string;
    }>`
      SELECT r.run_id AS runId, json_extract(r.payload_json, '$.workStartedAt') AS workStartedAt,
        coalesce(json_extract(t.payload_json, '$.lineage.parentThreadId'),
          CASE WHEN json_extract(t.payload_json, '$.createdBy') = 'agent' THEN (
            SELECT json_extract(m.payload_json, '$.senderThreadId')
            FROM orchestration_v2_projection_messages m
            WHERE m.message_id = (SELECT json_extract(first_run.payload_json, '$.userMessageId')
              FROM orchestration_v2_projection_runs first_run WHERE first_run.thread_id = r.thread_id
              ORDER BY first_run.ordinal LIMIT 1)
          ) END) AS parentThreadId,
        (SELECT json_group_array(json_object('kind', kind, 'startAt', startAt, 'endAt', endAt)) FROM (
          SELECT CASE q.kind WHEN 'user_input' THEN 'input' ELSE 'approval' END AS kind,
            q.created_at AS startAt, q.resolved_at AS endAt
          FROM (
            SELECT n.runtime_request_id AS id FROM orchestration_v2_projection_nodes n
            WHERE n.thread_id = r.thread_id AND n.run_id = r.run_id AND n.runtime_request_id IS NOT NULL
            UNION
            SELECT json_extract(i.payload_json, '$.requestId') FROM orchestration_v2_projection_turn_items i
            WHERE i.run_id = r.run_id AND i.type IN ('approval_request','user_input_request')
          ) request_ids
          CROSS JOIN orchestration_v2_projection_runtime_requests q ON q.runtime_request_id = request_ids.id
          WHERE q.thread_id = r.thread_id AND q.kind IN ('user_input', 'command', 'file-read', 'file-change', 'permission', 'mcp-elicitation')
            AND q.created_at < ${endAt}
            AND (q.resolved_at > ${startAt} OR (q.resolved_at IS NULL AND q.status = 'pending'))
          ORDER BY q.created_at, q.runtime_request_id LIMIT ${BOT_ACTIVITY_DAY_WAIT_LIMIT + 1}
        )) AS waits
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.run_id IN ${sql.in(runIds)}
    `.pipe(Effect.mapError((cause) => toHostError("readActivityDayEvidence", cause)));
    return yield* Effect.forEach(rows, ({ waits: encodedWaits, ...run }) =>
      decodeDayWaits(encodedWaits).pipe(
        Effect.map((waits) => ({
          ...run,
          waits: waits.slice(0, BOT_ACTIVITY_DAY_WAIT_LIMIT),
          waitsTruncated: waits.length > BOT_ACTIVITY_DAY_WAIT_LIMIT,
        })),
        Effect.mapError((cause) => toHostError("readActivityDayEvidence", cause)),
      ),
    );
  });

/** An active run is silent when its last progress, or its request, is older than the cutoff. */
export const readSilentRunCandidates = Effect.fn("botHostAdapter.readSilentRunCandidates")(
  function* (input: {
    readonly projectIds: ReadonlyArray<string>;
    readonly inactiveBefore: string;
    readonly crossThreadIds?: ReadonlyArray<string>;
  }) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly threadId: string;
      readonly runId: string;
      readonly lastStep: string | null;
    }>`
      SELECT t.thread_id AS "threadId", r.run_id AS "runId",
        (SELECT coalesce(nullif(json_extract(item.payload_json, '$.title'), ''),
           CASE WHEN item.type = 'command_execution' THEN substr(json_extract(item.payload_json, '$.input'), 1, 200) END)
         FROM orchestration_v2_projection_turn_items item
         WHERE item.run_id = r.run_id AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
         ORDER BY item.ordinal DESC LIMIT 1) AS "lastStep"
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id AND r.status IN ('preparing','starting','running')
      WHERE (t.project_id IN ${sql.in(input.projectIds)} OR t.thread_id IN (SELECT value FROM json_each(${encodeIds(input.crossThreadIds ?? [])})))
        AND t.archived_at IS NULL AND t.deleted_at IS NULL
        AND r.requested_at <= ${input.inactiveBefore}
        AND COALESCE((SELECT e.occurred_at FROM orchestration_events e
             WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
               AND e.stream_id = r.thread_id
               AND e.event_type IN ('run.updated', 'turn-item.updated', 'message.updated',
                 'provider-turn.updated', 'node.updated', 'subagent.updated', 'runtime-request.updated')
               AND coalesce(json_extract(e.metadata_json, '$.runId'), json_extract(e.payload_json, '$.runId'),
                 CASE WHEN e.event_type = 'run.updated' THEN json_extract(e.payload_json, '$.id') END,
                 r.run_id) = r.run_id
             ORDER BY e.sequence DESC LIMIT 1), r.requested_at) <= ${input.inactiveBefore}
    `;
  },
);

export const readRunStopSource = Effect.fn("botHostAdapter.readRunStopSource")(function* (
  threadId: string,
  runId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  // Concurrent stops share one projected item ID. Its latest reason can hide the user's stop.
  const [row] = yield* sql<{ readonly source: "external" | "silence" }>`
    SELECT CASE WHEN json_extract(i.payload_json, '$.message') = ${BOT_SILENCE_STOP_REASON}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind = 'thread' AND e.stream_id = i.thread_id
          AND e.application_event_version = 2 AND e.event_type = 'turn-item.updated'
          AND json_extract(e.payload_json, '$.id') = i.turn_item_id
          AND json_extract(e.payload_json, '$.message') != ${BOT_SILENCE_STOP_REASON}
      ) THEN 'silence' ELSE 'external' END AS source
    FROM orchestration_v2_projection_turn_items i
    WHERE i.thread_id = ${threadId} AND i.run_id = ${runId} AND i.type = 'run_interrupt_request' LIMIT 1`;
  return row?.source;
});

export const readRunUsage = Effect.fn("botHostAdapter.readRunUsage")(function* (
  threadId: string,
  runId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    tokenStatus: "exact" | "partial" | "unavailable";
    reportedModel: string | null;
  }>`WITH turns AS (
    SELECT json_extract(t.payload_json,'$.turnTokenUsage') AS usage,
      json_extract(t.payload_json,'$.model') AS model,t.ordinal
    FROM orchestration_v2_projection_run_attempts a LEFT JOIN orchestration_v2_projection_provider_turns t
      ON t.thread_id=a.thread_id AND t.run_attempt_id=a.attempt_id AND t.provider_thread_id=a.provider_thread_id
    WHERE a.thread_id=${threadId} AND a.run_id=${runId}
  ) SELECT sum(json_extract(usage,'$.inputTokens')) AS inputTokens,sum(json_extract(usage,'$.outputTokens')) AS outputTokens,
    sum(json_extract(usage,'$.cachedInputTokens')) AS cacheReadTokens,sum(json_extract(usage,'$.cacheCreationTokens')) AS cacheWriteTokens,
    CASE WHEN count(json_extract(usage,'$.inputTokens'))+count(json_extract(usage,'$.outputTokens'))=0 THEN 'unavailable'
      WHEN count(*)=count(CASE WHEN json_extract(usage,'$.usageStatus')='complete' THEN 1 END) THEN 'exact' ELSE 'partial' END AS tokenStatus,
    (SELECT model FROM turns WHERE model IS NOT NULL ORDER BY ordinal DESC LIMIT 1) AS reportedModel FROM turns`;
  return row!;
});

function mapRunStatus(
  status: string,
): Extract<BotHostThreadLifecycleEvent, { readonly type: "run_status" }>["status"] | null {
  switch (status) {
    case "queued":
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return status;
    default:
      return null;
  }
}

export function mapDomainEvent(
  event: OrchestrationV2DomainEvent,
): BotHostThreadLifecycleEvent | null {
  if (event.type === "message.updated" && isDirectUserMessage(event.payload)) {
    return {
      type: "user_message",
      threadId: event.threadId,
      messageId: event.payload.id,
      text: event.payload.text,
    };
  }
  switch (event.type) {
    case "thread.created":
    case "thread.metadata-updated":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.snoozed":
    case "thread.unsnoozed":
      return {
        type: "thread_changed",
        threadId: event.threadId,
        projectId: event.payload.projectId,
        change:
          event.type === "thread.snoozed"
            ? "snoozed"
            : event.type === "thread.unsnoozed"
              ? "unsnoozed"
              : event.type === "thread.created"
                ? "created"
                : event.type === "thread.metadata-updated"
                  ? "metadata"
                  : "disposition",
        ...(event.type === "thread.deleted" ? { deleted: true } : {}),
        snoozedUntil:
          event.payload.snoozedUntil == null
            ? null
            : DateTime.formatIso(event.payload.snoozedUntil),
        occurredAt: DateTime.formatIso(event.occurredAt),
      };
  }
  if (event.type === "run.updated") {
    const status = mapRunStatus(event.payload.status);
    if (status === null) return null;
    return {
      type: "run_status",
      threadId: event.threadId,
      runId: event.payload.id,
      status,
    };
  }
  if (
    event.type === "provider-turn.updated" &&
    event.runId &&
    event.payload.turnTokenUsage &&
    event.payload.completedAt
  ) {
    return { type: "run_usage", threadId: event.threadId, runId: event.runId };
  }
  if (event.type === "run.output-submitted") {
    return {
      type: "run_output",
      threadId: event.threadId,
      runId: event.payload.runId,
      output: event.payload.output.value,
    };
  }
  if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
    return {
      type: "runtime_request_pending",
      threadId: event.threadId,
      requestId: event.payload.id,
      kind: event.payload.kind,
    };
  }
  return null;
}

export const readDeliveryMemoryContext = Effect.fn("botHostAdapter.readDeliveryMemoryContext")(
  function* (threadId: string, runId: string, homeThreadId: string, afterOrdinal: number) {
    const sql = yield* SqlClient.SqlClient;
    const [target] = yield* sql<{ ordinal: number }>`
    SELECT ordinal FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}`;
    if (target === undefined) return null;
    const sources = yield* sql<{
      ordinal: number;
      messageId: string;
      dispatchMessageId: string | null;
    }>`
    WITH messages AS (
      SELECT r.ordinal, m.message_id, m.created_at, m.payload_json
      FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_messages m ON m.run_id = r.run_id
      WHERE r.thread_id = ${threadId} AND r.ordinal > ${afterOrdinal < target.ordinal ? afterOrdinal : 0}
        AND r.ordinal <= ${target.ordinal} AND m.role = 'user'
    ), dispatches AS (
      SELECT m.ordinal, m.message_id AS dispatch_id, m.created_at, MIN(h.run_id) AS home_run_id
      FROM messages m JOIN orchestration_v2_projection_runs h ON h.thread_id = ${homeThreadId}
        AND json_extract(h.payload_json, '$.startedAt') <= m.created_at
        AND (h.completed_at IS NULL OR h.completed_at >= m.created_at)
      WHERE json_extract(m.payload_json, '$.senderThreadId') = ${homeThreadId}
        AND json_extract(m.payload_json, '$.createdBy') = 'agent'
      GROUP BY m.message_id HAVING COUNT(*) = 1
    )
    SELECT ordinal, message_id AS "messageId", NULL AS "dispatchMessageId" FROM messages WHERE json_extract(payload_json, '$.createdBy') = 'user'
    UNION
    SELECT d.ordinal, u.message_id AS "messageId", d.dispatch_id AS "dispatchMessageId" FROM dispatches d
    JOIN orchestration_v2_projection_messages u ON u.run_id = d.home_run_id AND u.role = 'user'
      AND u.created_at <= d.created_at AND json_extract(u.payload_json, '$.createdBy') = 'user'`;
    return { ordinal: target.ordinal, sources };
  },
);

/** The chat a person would read: user and assistant text that is finished, in thread order. */
export function toHostThreadMessages(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyArray<BotHostThreadMessage> {
  return messages.flatMap((message) =>
    (message.role === "user" || message.role === "assistant") &&
    !message.streaming &&
    message.text.trim().length > 0
      ? [
          {
            id: message.id,
            ...(message.runId === null ? {} : { runId: message.runId }),
            role: message.role,
            text: message.text,
            createdAt: DateTime.formatIso(message.createdAt),
            createdBy:
              message.createdBy === "user" || message.createdBy === "agent"
                ? message.createdBy
                : null,
          },
        ]
      : [],
  );
}

const BOT_ACCESS_SCOPES = {
  read: AuthOrchestrationReadScope,
  operate: AuthOrchestrationOperateScope,
} as const;

function isThreadBusy(shell: OrchestrationV2ThreadShell) {
  return (
    shell.activeRunId !== null ||
    ["queued", "preparing", "starting", "running", "waiting"].includes(shell.status)
  );
}

/** Bot routes take the same credentials and scopes as the server's own orchestration routes. */
export const makeBotRequestAuthorizer = (
  auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "authenticateHttpRequest">,
  sessions: Pick<SessionStore["Service"], "awaitInvalidation">,
) =>
  Effect.fn("botHostAdapter.authorize")(function* (
    request: HttpServerRequest.HttpServerRequest,
    access: BotRequestAccess,
  ) {
    const session = yield* auth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, Effect.die),
      Effect.mapError((error) => new BotHostAuthError({ status: 401, detail: error.message })),
    );
    const scope = BOT_ACCESS_SCOPES[access];
    if (!session.scopes.includes(scope)) {
      return yield* new BotHostAuthError({
        status: 403,
        detail: `This client's session lacks the ${scope} scope.`,
      });
    }
    return {
      awaitInvalidation: sessions
        .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
        .pipe(Effect.ignore),
    };
  });

export const layerBotServerHostLive = Layer.effect(
  BotServerHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    const schedules = yield* ScheduledTasks.ScheduledTaskService;
    const orchestrator = yield* OrchestratorV2.OrchestratorV2;
    const events = yield* EventSinkV2;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const projections = yield* ProjectionStoreV2.ProjectionStoreV2;
    const projectStore = yield* ProjectStoreV2.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const verificationFileSystem = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const sql = yield* SqlClient.SqlClient;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore;
    const toolGuards = yield* BotToolGuardRegistry;
    const homeLock = yield* KeyedLock.make<string>();

    const resolveFallbackModelSelection = Effect.gen(function* () {
      const providers = yield* providerRegistry.getProviders;
      const available =
        providers.find((provider) => provider.enabled && provider.models.length > 0) ??
        providers.find((provider) => provider.models.length > 0);
      const firstModel = available?.models[0];
      if (!available || !firstModel) {
        return yield* new BotHostError({
          operation: "launchThread",
          detail: "No enabled provider model is available to launch a bot thread.",
        });
      }
      return {
        instanceId: available.instanceId,
        model: firstModel.slug,
      } satisfies ModelSelection;
    });

    const orchestration: BotHostOrchestrationShape = {
      localEnvironmentId: environmentId,
      generateHomeVerification: makeGenerateHomeVerification(verificationFileSystem),
      withHomeLock: homeLock.withLock,
      readExecutedHomeHandoff: Effect.fn("botHostAdapter.readExecutedHomeHandoff")(
        function* (candidate) {
          const runId =
            candidate.runId ?? (yield* readHomeHandoffRun(events.readByCommandId, candidate));
          if (runId === null) return null;
          const run = yield* projections.getRun(
            ThreadId.make(candidate.threadId),
            RunId.make(runId),
          );
          return run?.userMessageId === candidate.messageId
            ? (latestExecutedRun([run])?.id ?? null)
            : null;
        },
        Effect.mapError((cause) => toHostError("readExecutedHomeHandoff", cause)),
      ),
      isThreadBusy: Effect.fn("botHostAdapter.isThreadBusy")(function* (threadId) {
        const shell = yield* projections
          .getThreadShell(ThreadId.make(threadId))
          .pipe(Effect.mapError((cause) => toHostError("isThreadBusy", cause)));
        return shell !== null && isThreadBusy(shell);
      }),
      readHomeChoiceTurn: (threadId) =>
        readHomeChoiceTurn(threadId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => toHostError("readHomeChoiceTurn", cause)),
        ),
      readHomeContext: Effect.fn("botHostAdapter.readHomeContext")(
        function* (id: string) {
          const threadId = ThreadId.make(id);
          const shell = yield* projections.getThreadShell(threadId);
          if (
            shell === null ||
            shell.activeProviderThreadId === null ||
            isThreadBusy(shell) ||
            shell.pendingRuntimeRequest !== null ||
            (shell.pendingBackgroundTasks?.length ?? 0) > 0
          )
            return null;
          const lastActiveAt = shell.latestRunCompletedAt ?? shell.latestRunStartedAt;
          if (lastActiveAt == null) return null;

          const providerThreadId = shell.activeProviderThreadId;
          const { providerTurns, providerThreads, contextTransfers } =
            yield* projections.getThreadRecords(
              threadId,
              ["providerTurns", "providerThreads", "contextTransfers"],
              {
                providerTurnThreadIds: [providerThreadId],
                providerThreadIds: [providerThreadId],
                latestProviderTurnUsageOnly: true,
                contextTransferStatuses: ["pending"],
              },
            );
          if (contextTransfers.length > 0) return null;
          const threadUsage = providerThreads[0]?.contextUsage;
          const turnUsage = providerTurns[0]?.tokenUsage;
          const usedTokens = turnUsage?.usedTokens ?? threadUsage?.usedTokens;
          const maxTokens = turnUsage?.maxTokens ?? threadUsage?.maxTokens;
          const usage =
            usedTokens !== undefined && maxTokens != null && maxTokens > 0
              ? { usedTokens, maxTokens }
              : null;
          const [count] =
            usage === null
              ? yield* sql<{ turns: number }>`
            SELECT COUNT(*) AS turns FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND provider_thread_id = ${providerThreadId}
              AND json_extract(payload_json, '$.startedAt') IS NOT NULL
              AND status IN ('completed', 'interrupted', 'failed')
          `
              : [];
          return {
            lastActiveAt: DateTime.formatIso(lastActiveAt),
            usage,
            turns: count?.turns ?? 0,
          };
        },
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => toHostError("readHomeContext", cause)),
      ),
      readOpenSessions: Effect.fn("botHostAdapter.readOpenSessions")(function* (
        projectIds,
        crossThreadIds = [],
      ) {
        if (projectIds.length === 0) return [];
        return yield* sql<{
          readonly threadId: string;
          readonly title: string;
          readonly projectId: string;
          readonly updatedAt: string;
          readonly snoozedUntil: string | null;
          readonly runId: string | null;
          readonly requestedAt: string | null;
          readonly runStatus: string | null;
        }>`
          SELECT t.thread_id AS "threadId", t.project_id AS projectId, t.title,
            json_extract(t.payload_json, '$.updatedAt') AS "updatedAt",
            json_extract(t.payload_json, '$.snoozedUntil') AS "snoozedUntil",
            r.run_id AS "runId", r.requested_at AS "requestedAt", r.status AS "runStatus"
          FROM orchestration_v2_projection_threads t
          LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id ORDER BY latest.ordinal DESC LIMIT 1
          )
          WHERE t.deleted_at IS NULL AND (t.project_id IN ${sql.in(projectIds)} OR t.thread_id IN (SELECT value FROM json_each(${encodeIds(crossThreadIds)})))
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
        `.pipe(Effect.mapError((cause) => toHostError("readOpenSessions", cause)));
      }),
      readActivityDayEvidence: makeReadActivityDayEvidence(sql),
      readSessions: Effect.fn("botHostAdapter.readSessions")(function* (input) {
        const { rows, hasMore } = yield* readBotSessionRows(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => toHostError("readSessions", cause)),
        );
        const sessions = yield* Effect.forEach(rows, (row) =>
          projections.getThreadShell(ThreadId.make(row.thread_id)).pipe(
            Effect.map((thread) =>
              thread === null ? [] : [{ parentThreadId: ThreadId.make(row.parent_id), thread }],
            ),
            Effect.mapError((cause) => toHostError("readSessions", cause)),
          ),
        );
        return { sessions: sessions.flat(), hasMore };
      }),
      ensureProject: Effect.fn("botHostAdapter.ensureProject")(function* (input) {
        const { project } = yield* projectService
          .bootstrap({
            commandId: CommandId.make(`bot:project:${yield* random.uuidV4()}`),
            projectId: ProjectId.make(yield* random.uuidV4()),
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(Effect.mapError((cause) => toHostError("ensureProject", cause)));
        return { projectId: project.id };
      }),

      syncProjectFolders: Effect.fn("botHostAdapter.syncProjectFolders")(function* (input) {
        yield* projectService
          .update({
            commandId: CommandId.make(`bot:folders:${yield* random.uuidV4()}`),
            projectId: ProjectId.make(input.projectId),
            trackedFolders: input.folders,
          })
          .pipe(Effect.mapError((cause) => toHostError("syncProjectFolders", cause)));
      }),

      updateProjectTitle: Effect.fn("botHostAdapter.updateProjectTitle")(function* (input) {
        yield* projectService
          .update({
            commandId: CommandId.make(`bot:rename:${yield* random.uuidV4()}`),
            projectId: ProjectId.make(input.projectId),
            title: input.title,
          })
          .pipe(Effect.mapError((cause) => toHostError("updateProjectTitle", cause)));
      }),

      getThread: Effect.fn("botHostAdapter.getThread")(function* (threadId) {
        const [row] = yield* sql<
          Omit<BotHostThreadInfo, "createdByServer"> & { serverCreated: number }
        >`
          SELECT t.thread_id AS threadId,t.project_id AS projectId,p.title AS projectTitle,t.title,
            json_extract(t.payload_json,'$.branch') AS branch,t.created_at AS createdAt,
            json_extract(t.payload_json,'$.settledAt') AS settledAt,
            (json_extract(t.payload_json,'$.createdBy')='agent' AND json_extract(t.payload_json,'$.creationSource')='server') AS serverCreated
          FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p ON p.project_id=t.project_id
          WHERE t.thread_id=${threadId} AND t.deleted_at IS NULL`.pipe(
          Effect.mapError((cause) => toHostError("getThread", cause)),
        );
        return row ? { ...row, createdByServer: row.serverCreated === 1 } : null;
      }),

      launchThread: Effect.fn("botHostAdapter.launchThread")(function* (input) {
        const project = Option.getOrUndefined(
          yield* projectStore
            .get(ProjectId.make(input.projectId))
            .pipe(Effect.mapError((cause) => toHostError("launchThread.getProject", cause))),
        );
        if (!project) {
          return yield* new BotHostError({
            operation: "launchThread",
            detail: `Project not found: ${input.projectId}`,
          });
        }

        const modelSelection =
          project.defaultModelSelection ?? (yield* resolveFallbackModelSelection);
        const commandId = CommandId.make(
          input.clientRequestId?.trim() || `bot:launch:${yield* random.uuidV4()}`,
        );

        const launched = yield* threadLaunch
          .launch({
            commandId,
            projectId: project.projectId,
            title: input.title,
            modelSelection,
            runtimeMode: input.runtimeMode ?? "auto",
            interactionMode: input.interactionMode ?? "default",
            workspaceStrategy: { type: "root" },
            ...(input.initialText !== undefined
              ? {
                  initialMessage: {
                    text: input.initialText,
                    attachments: [],
                    ...(input.outputSchema !== undefined
                      ? { outputSchema: input.outputSchema }
                      : {}),
                  },
                }
              : {}),
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.mapError((cause) => toHostError("launchThread", cause)));

        return {
          threadId: launched.threadId,
          initialRunId: launched.projection.runs.find((run) => run.ordinal === 1)?.id,
          projectId: project.projectId,
          resumed: launched.resumed,
        };
      }),

      sendMessage: Effect.fn("botHostAdapter.sendMessage")(function* (input) {
        const commandId = CommandId.make(
          input.clientRequestId?.trim() || `bot:send:${yield* random.uuidV4()}`,
        );
        const messageId = MessageId.make(`bot:msg:${yield* random.uuidV4()}`);
        const threadId = ThreadId.make(input.threadId);

        const result = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId,
            messageId,
            text: input.text,
            attachments: [],
            ...(input.freshContext ? { freshContext: true } : {}),
            ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
            ...(input.deliveryIntent !== undefined ? { deliveryIntent: input.deliveryIntent } : {}),
            ...(input.notification !== undefined
              ? {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: input.notification.outcome,
                    summary: input.notification.summary.trim() || "Bot update",
                    ...(input.notification.detail !== undefined
                      ? { detail: input.notification.detail }
                      : {}),
                  },
                }
              : {}),
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.mapError((cause) => toHostError("sendMessage", cause)));

        return {
          threadId: input.threadId,
          messageId,
          sequence: result.sequence,
        };
      }),

      settleThread: Effect.fn("botHostAdapter.settleThread")(function* (input) {
        const commandId = CommandId.make(
          input.clientRequestId?.trim() || `bot:settle:${yield* random.uuidV4()}`,
        );
        yield* orchestrator
          .dispatch({
            type: "thread.settle",
            commandId,
            threadId: ThreadId.make(input.threadId),
          })
          .pipe(Effect.mapError((cause) => toHostError("settleThread", cause)));
      }),

      findSilentRuns: Effect.fn("botHostAdapter.findSilentRuns")(
        function* (input) {
          if (input.projectIds.length === 0) return [];
          const candidates = yield* readSilentRunCandidates(input).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const silent = [];
          for (const run of candidates) {
            const shell = yield* projections.getThreadShell(ThreadId.make(run.threadId));
            if (
              shell?.activeRunId === run.runId &&
              shell.latestRunId === run.runId &&
              shell.latestRunStopRequested !== true &&
              shell.blockedOnThreadWait !== true &&
              shell.pendingRuntimeRequest === null
            ) {
              silent.push(run);
            }
          }
          return silent;
        },
        Effect.mapError((cause) => toHostError("findSilentRuns", cause)),
      ),

      interruptRun: Effect.fn("botHostAdapter.interruptRun")(function* (input) {
        yield* orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(input.clientRequestId),
            threadId: ThreadId.make(input.threadId),
            runId: RunId.make(input.runId),
            reason: input.reason,
          })
          .pipe(Effect.mapError((cause) => toHostError("interruptRun", cause)));
      }),

      readRunResult: Effect.fn("botHostAdapter.readRunResult")(function* (threadId, runId) {
        const records = yield* projections
          .getThreadRecords(ThreadId.make(threadId), ["runs", "messages"], {
            runIds: [RunId.make(runId)],
            messageRunIds: [RunId.make(runId)],
          })
          .pipe(
            Effect.mapError((cause) => toHostError("readRunResult", cause)),
            Effect.option,
          );
        if (records._tag === "None") return null;

        const run = records.value.runs.find((run) => run.id === runId);
        if (run === undefined) return null;
        const latest = yield* projections
          .getThreadRecords(ThreadId.make(threadId), ["runs"], { includeLatestRun: true })
          .pipe(Effect.mapError((cause) => toHostError("readRunResult", cause)));
        const runUserMessage = records.value.messages.find(
          (message) => message.id === run.userMessageId,
        );
        const assistant = [...records.value.messages]
          .reverse()
          .find((message) => message.role === "assistant" && message.text.trim().length > 0);

        const usage = yield* readRunUsage(threadId, runId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => toHostError("readRunUsage", cause)),
        );
        const taskId = runUserMessage?.scheduledTaskId;
        const schedule =
          taskId === undefined
            ? []
            : yield* sql<{
                title: string;
              }>`SELECT title FROM scheduled_tasks WHERE task_id=${taskId}`.pipe(
                Effect.mapError((cause) => toHostError("readScheduleTitle", cause)),
              );
        return {
          activity: {
            ...usage,
            ordinal: run.ordinal,
            requestedAt: DateTime.formatIso(run.requestedAt),
            startedAt: run.startedAt && DateTime.formatIso(run.startedAt),
            endedAt: run.completedAt && DateTime.formatIso(run.completedAt),
            provider: run.providerInstanceId,
            model: usage.reportedModel ?? run.modelSelection.model,
            scheduledTaskTitle: schedule[0]?.title ?? null,
          },
          threadId,
          runId: run.id,
          isLatestRun: latest.runs.every((candidate) => candidate.ordinal <= run.ordinal),
          status: run.status,
          stopSource: yield* readRunStopSource(threadId, runId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError((cause) => toHostError("readRunResult", cause)),
          ),
          createdBy:
            runUserMessage?.createdBy === "user" || runUserMessage?.createdBy === "agent"
              ? runUserMessage.createdBy
              : null,
          scheduledTaskId: runUserMessage?.scheduledTaskId,
          outputSchema: run.outputSchema,
          assistantText: assistant?.text ?? null,
          output: run.output?.value ?? null,
        };
      }),

      readDeliveryMemoryContext: (threadId, runId, homeThreadId, afterOrdinal) =>
        readDeliveryMemoryContext(threadId, runId, homeThreadId, afterOrdinal).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => toHostError("readDeliveryMemoryContext", cause)),
        ),

      readThreadMessages: Effect.fn("botHostAdapter.readThreadMessages")(function* (threadId) {
        const records = yield* projections
          .getThreadRecords(ThreadId.make(threadId), ["messages"])
          .pipe(Effect.option);
        if (records._tag === "None" || records.value.thread.deletedAt !== null) return null;
        return toHostThreadMessages(records.value.messages);
      }),

      readHomeRoutingSource: makeReadHomeRoutingSource(sql),
      readHomeDispatch: makeReadHomeDispatch(sql, environmentId),

      historicalLaunches: Effect.fn("botHostAdapter.historicalLaunches")(function* (homeIds) {
        // A local MCP launch gives its thread and initial message the same command ID.
        // A later send into an existing thread has a different message ID.
        return yield* sql<{
          threadId: string;
          projectId: string;
          senderId: string;
        }>`SELECT t.thread_id AS threadId,t.project_id AS projectId,
          json_extract(m.payload_json,'$.senderThreadId') AS senderId FROM orchestration_v2_projection_threads t
          JOIN orchestration_v2_projection_messages m ON m.message_id=t.thread_id AND m.thread_id=t.thread_id
          WHERE json_extract(t.payload_json,'$.creationSource')='mcp' AND json_extract(t.payload_json,'$.createdBy')='agent'
            AND json_extract(m.payload_json,'$.creationSource')='mcp' AND m.role='user' AND t.deleted_at IS NULL
            AND json_extract(m.payload_json,'$.senderThreadId') IN (SELECT value FROM json_each(${encodeIds(homeIds)}))`.pipe(
          Effect.mapError((cause) => toHostError("historicalLaunches", cause)),
        );
      }),
      activityHistory: (projectIds, dispatchIds) =>
        Stream.paginate({ threadId: "", ordinal: -1 }, (cursor) =>
          sql<{
            threadId: string;
            removed: number;
            runId: string | null;
            status: string | null;
            ordinal: number;
          }>`
          SELECT t.thread_id AS threadId,t.deleted_at IS NOT NULL AS removed,r.run_id AS runId,r.status,coalesce(r.ordinal,0) AS ordinal
          FROM orchestration_v2_projection_threads t LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id
          WHERE (t.project_id IN (SELECT value FROM json_each(${encodeIds(projectIds)}))
            OR t.thread_id IN (SELECT value FROM json_each(${encodeIds(dispatchIds)})))
            AND (t.thread_id,coalesce(r.ordinal,0))>(${cursor.threadId},${cursor.ordinal})
          ORDER BY t.thread_id,coalesce(r.ordinal,0) LIMIT 128`.pipe(
            Effect.mapError((cause) => toHostError("activityHistory", cause)),
            Effect.map(
              (rows) =>
                [
                  rows.map((row) => ({ ...row, deleted: row.removed === 1 })),
                  rows.length === 128 ? Option.some(rows[127]!) : Option.none(),
                ] as const,
            ),
          ),
        ),
      subscribeThreadEvents: () =>
        orchestrator.streamDomainEvents.pipe(
          Stream.mapError((cause) => toHostError("subscribeThreadEvents", cause)),
          Stream.filterMap((event) => {
            const mapped = mapDomainEvent(event);
            return mapped === null ? Result.failVoid : Result.succeed(mapped);
          }),
        ),
    };

    return {
      stateDir: config.stateDir,
      schedules: {
        list: Effect.fn("botHostAdapter.schedules.list")(function* (projectId: string) {
          const result = yield* schedules
            .list()
            .pipe(Effect.mapError((cause) => toHostError("schedules.list", cause)));
          const providers = yield* providerRegistry.getProviders;
          return {
            tasks: yield* Effect.forEach(
              result.tasks.filter((task) => task.projectId === projectId),
              (task) =>
                task.threadId === null
                  ? Effect.succeed(task)
                  : projections.getThreadShell(task.threadId).pipe(
                      Effect.map((thread) => ({
                        ...task,
                        modelSelection: thread?.modelSelection ?? task.modelSelection,
                      })),
                      Effect.orElseSucceed(() => task),
                    ),
            ),
            ...(result.timeZone === undefined ? {} : { timeZone: result.timeZone }),
            models: providers
              .filter((provider) => provider.enabled)
              .flatMap((provider) =>
                provider.models.map((model) => ({
                  instanceId: provider.instanceId,
                  model: model.slug,
                })),
              ),
          };
        }),
        update: Effect.fn("botHostAdapter.schedules.update")(function* (
          projectId: string,
          input: BotScheduleUpdate,
        ) {
          const result = yield* schedules
            .list()
            .pipe(Effect.mapError((cause) => toHostError("schedules.list", cause)));
          const task = result.tasks.find(
            (task) => task.id === input.id && task.projectId === projectId,
          );
          if (task === undefined)
            return yield* new BotHostError({
              operation: "schedules.update",
              detail: "Scheduled task not found for this bot.",
            });
          if (input.kind === "enabled") {
            yield* schedules
              .setEnabled({ id: task.id, enabled: input.enabled })
              .pipe(Effect.mapError((cause) => toHostError("schedules.update", cause)));
          } else {
            if (task.threadId !== null) {
              const thread = yield* projections
                .getThreadShell(task.threadId)
                .pipe(Effect.mapError((cause) => toHostError("schedules.update", cause)));
              if (thread === null || thread.projectId !== projectId)
                return yield* new BotHostError({
                  operation: "schedules.update",
                  detail: "The scheduled thread moved to another project.",
                });
              yield* orchestrator
                .dispatch({
                  type: "thread.model-selection.set",
                  commandId: CommandId.make(`bot:schedule-model:${yield* random.uuidV4()}`),
                  threadId: task.threadId,
                  modelSelection: input.modelSelection,
                })
                .pipe(Effect.mapError((cause) => toHostError("schedules.update", cause)));
            }
            yield* schedules
              .upsert({ ...task, requireExisting: true, modelSelection: input.modelSelection })
              .pipe(Effect.mapError((cause) => toHostError("schedules.update", cause)));
          }
        }),
      },
      orchestration,
      authorize: makeBotRequestAuthorizer(auth, sessions),
      readHomeBanEvidence: makeReadHomeBanEvidence(sql),
      registerToolGuard: toolGuards.register,
      postNotice: Effect.fn("botHostAdapter.postNotice")(function* (input) {
        const threadId = ThreadId.make(input.threadId);
        const id = input.clientRequestId ?? `bot:notice:${yield* random.uuidV4()}`;
        const { runs } = yield* projections
          .getThreadRecords(threadId, ["runs"], { includeLatestRun: true })
          .pipe(Effect.mapError((cause) => toHostError("postNotice", cause)));
        const runId = runs.at(-1)?.id;
        const now = yield* DateTime.now;
        yield* events
          .write({
            events: [
              {
                id: EventId.make(yield* random.uuidV4()),
                threadId,
                ...(runId === undefined ? {} : { runId }),
                occurredAt: now,
                type: "turn-item.updated",
                payload: {
                  id: TurnItemId.make(id),
                  threadId,
                  runId: runId ?? null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  title: input.text,
                  type: "notification",
                  summary: input.text,
                  outcome: "updated",
                  source: { kind: "background_task" },
                },
              },
            ],
          })
          .pipe(Effect.mapError((cause) => toHostError("postNotice", cause)));
      }),
    };
  }),
);

export const readHiddenBotProjectIds = Effect.fn("botHost.readHiddenProjectIds")(function* (
  stateDir: string,
  sql: SqlClient.SqlClient,
) {
  const projects = yield* sql<{ id: ProjectId; workspaceRoot: string }>`
    SELECT project_id AS id, workspace_root AS workspaceRoot FROM projection_projects
    WHERE deleted_at IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => []),
  );
  if (projects.length === 0) return {};
  const hiddenProjectIds = yield* getRetiredBotProjectIds(stateDir, projects);
  return hiddenProjectIds.length === 0 ? {} : { hiddenProjectIds };
});

export const layerHomeThreadManagement = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { orchestration } = yield* BotServerHost;
    if (orchestration === undefined) return threads;
    const store = yield* BotStore;
    return ThreadManagement.ThreadManagementService.of({
      ...threads,
      dispatch: Effect.fn("botHostAdapter.dispatch")((command: OrchestrationV2ServerCommand) => {
        if (command.type !== "message.dispatch" || !canResetHome(command))
          return threads.dispatch(command);
        return dispatchHomeMessage(
          orchestration,
          store,
          command,
          threads.hasReceipt(command.commandId),
          (fresh) => threads.dispatch(fresh ? { ...command, freshContext: true } : command),
        );
      }),
    });
  }),
);

export const botServerRoutesLayer = (ws: typeof Ws.layer) =>
  Layer.merge(
    botHttpRoutesLayer,
    ws.pipe(HttpRouter.provideRequest(layerHomeThreadManagement)),
  ).pipe(
    Layer.provide(layerBotServerHostLive),
    Layer.provide(layerEventSink),
    Layer.provide(ProjectionStoreV2.layer),
    Layer.provide(ProjectStoreV2.layer),
  );

export const botMcpServerLayer = McpHttpServer.layer.pipe(
  Layer.provide(
    McpServer.visibility(
      ({ method, target, headers }) =>
        Effect.succeed(
          method !== "tools/list" ||
            headers[MCP_TOOL_EXPOSURE_HEADER] !== BOT_HOME_MCP_EXPOSURE ||
            BOT_HOME_MCP_TOOLS.has(target),
        ),
      { global: true },
    ).pipe(Layer.provide(McpServer.McpServer.layer)),
  ),
);
