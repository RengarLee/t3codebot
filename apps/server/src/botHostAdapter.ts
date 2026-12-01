import {
  BotHostAuthError,
  BotHostError,
  BotServerHost,
  type BotRequestAccess,
  type BotHostOrchestrationShape,
  type BotHostThreadLifecycleEvent,
  type BotHostThreadMessage,
} from "@t3tools/bot/server/host";
import { BotToolGuardRegistry } from "@t3tools/bot/server/banGuard";
import { botHttpRoutesLayer } from "@t3tools/bot/server/http";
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
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import type { HttpServerRequest } from "effect/http";
import type { BotScheduleUpdate, BotSessionsRequest } from "@t3tools/bot/contracts";

import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import * as OrchestratorV2 from "./orchestration-v2/Orchestrator.ts";
import { EventSinkV2 } from "./orchestration-v2/EventSink.ts";
import { layerEventSink } from "./orchestration-v2/runtimeLayer.ts";
import * as ProjectStoreV2 from "./orchestration-v2/ProjectStore.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";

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

function isDirectUserMessage(message: typeof EvidenceMessage.Type) {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    !message.streaming &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.idleCompaction === undefined &&
    !message.workflowScript &&
    message.delegatedCompletion === undefined &&
    message.context?.guest === undefined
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

export const readBotSessionRows = Effect.fn("botHostAdapter.readSessionRows")(function* (
  input: BotSessionsRequest & { readonly projectIds: ReadonlyArray<string> },
) {
  const sql = yield* SqlClient.SqlClient;
  // The first run's sender survives later messages; forks/subagents already have native lineage.
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly parent_id: string;
    readonly created_at: string;
  }>`
    WITH RECURSIVE sessions AS MATERIALIZED (
      SELECT t.thread_id, t.created_at,
        COALESCE(json_extract(t.payload_json, '$.lineage.parentThreadId'),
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
      WHERE t.deleted_at IS NULL
        AND t.project_id IN ${sql.in(input.projectIds)}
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

function mapRunStatus(
  status: string,
): Extract<BotHostThreadLifecycleEvent, { readonly type: "run_status" }>["status"] | null {
  switch (status) {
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
            role: message.role,
            text: message.text,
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

/** Bot routes take the same credentials and scopes as the server's own orchestration routes. */
export const makeBotRequestAuthorizer = (
  auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "authenticateHttpRequest">,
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
  });

const layerBotServerHostLive = Layer.effect(
  BotServerHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const schedules = yield* ScheduledTasks.ScheduledTaskService;
    const orchestrator = yield* OrchestratorV2.OrchestratorV2;
    const events = yield* EventSinkV2;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const projections = yield* ProjectionStoreV2.ProjectionStoreV2;
    const projectStore = yield* ProjectStoreV2.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const random = yield* SecureRandom.SecureRandom;
    const sql = yield* SqlClient.SqlClient;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const toolGuards = yield* BotToolGuardRegistry;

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
      isThreadBusy: Effect.fn("botHostAdapter.isThreadBusy")(function* (threadId) {
        const shell = yield* projections
          .getThreadShell(ThreadId.make(threadId))
          .pipe(Effect.mapError((cause) => toHostError("isThreadBusy", cause)));
        return (
          shell !== null &&
          (shell.activeRunId !== null ||
            ["queued", "preparing", "starting", "running", "waiting"].includes(shell.status))
        );
      }),
      readOpenSessions: Effect.fn("botHostAdapter.readOpenSessions")(function* (projectIds) {
        if (projectIds.length === 0) return [];
        return yield* sql<{
          readonly threadId: string;
          readonly title: string;
          readonly updatedAt: string;
          readonly snoozedUntil: string | null;
          readonly runStatus: string | null;
        }>`
          SELECT t.thread_id AS "threadId", json_extract(t.payload_json, '$.title') AS title,
            json_extract(t.payload_json, '$.updatedAt') AS "updatedAt",
            json_extract(t.payload_json, '$.snoozedUntil') AS "snoozedUntil",
            (SELECT json_extract(r.payload_json, '$.status')
              FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
              ORDER BY r.ordinal DESC LIMIT 1) AS "runStatus"
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL AND t.project_id IN ${sql.in(projectIds)}
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
        `.pipe(Effect.mapError((cause) => toHostError("readOpenSessions", cause)));
      }),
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
        const records = yield* projections
          .getThreadRecords(ThreadId.make(threadId), [])
          .pipe(Effect.option);
        if (records._tag === "None" || records.value.thread.deletedAt !== null) return null;
        return {
          threadId,
          projectId: records.value.thread.projectId,
          title: records.value.thread.title,
          createdByServer:
            records.value.thread.createdBy === "agent" &&
            records.value.thread.creationSource === "server",
        };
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

        return {
          threadId,
          runId: run.id,
          isLatestRun: latest.runs.every((candidate) => candidate.ordinal <= run.ordinal),
          status: run.status,
          createdBy:
            runUserMessage?.createdBy === "user" || runUserMessage?.createdBy === "agent"
              ? runUserMessage.createdBy
              : null,
          scheduledTaskId: runUserMessage?.scheduledTaskId,
          hasOutputSchema: run.outputSchema !== undefined,
          assistantText: assistant?.text ?? null,
          output: run.output?.value ?? null,
        };
      }),

      readThreadMessages: Effect.fn("botHostAdapter.readThreadMessages")(function* (threadId) {
        const records = yield* projections
          .getThreadRecords(ThreadId.make(threadId), ["messages"])
          .pipe(Effect.option);
        if (records._tag === "None" || records.value.thread.deletedAt !== null) return null;
        return toHostThreadMessages(records.value.messages);
      }),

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
      authorize: makeBotRequestAuthorizer(auth),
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

/**
 * Single server mount point wired in `apps/server/src/server.ts`.
 * Provides T3 Code's orchestration primitives through the narrow `BotServerHost` adapter.
 */
export const botServerRoutesLayer = botHttpRoutesLayer.pipe(
  Layer.provide(layerBotServerHostLive),
  Layer.provide(layerEventSink),
  Layer.provide(ProjectionStoreV2.layer),
  Layer.provide(ProjectStoreV2.layer),
);
