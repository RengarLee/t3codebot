import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2Notification,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import type { HttpServerRequest } from "effect/http";
import type {
  BotActivityDayWait,
  BotScheduleUpdate,
  BotSchedulesResponse,
  BotSessionsRequest,
  BotSessionsResponse,
} from "../contracts.ts";
import type { BotToolGuardRegistryShape } from "./banGuard.ts";
import type { HomeHandoffCandidate } from "./db.ts";

export class BotHostError extends Schema.TaggedError<
  BotHostError,
  { readonly brand: unique symbol }
>()("BotHostError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `BotServerHost.${this.operation}: ${this.detail}`;
  }
}

export type BotHostRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export type BotHostInteractionMode = "default" | "plan";

export interface BotHostEnsureProjectInput {
  readonly workspaceRoot: string;
  readonly title: string;
}

export interface BotHostTrackedFolder {
  readonly path: string;
  readonly name: string;
}

export interface BotHostSyncProjectFoldersInput {
  readonly projectId: string;
  readonly folders: ReadonlyArray<BotHostTrackedFolder>;
}

export interface BotHostUpdateProjectTitleInput {
  readonly projectId: string;
  readonly title: string;
}

export interface BotHostThreadInfo {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly createdByServer?: boolean;
  readonly projectTitle?: string | null;
  readonly branch?: string | null;
  readonly createdAt?: string;
  readonly settledAt?: string | null;
}

export interface BotHostLaunchThreadInput {
  readonly projectId: string;
  readonly title: string;
  readonly initialText?: string | undefined;
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly runtimeMode?: BotHostRuntimeMode | undefined;
  readonly interactionMode?: BotHostInteractionMode | undefined;
  readonly clientRequestId?: string | undefined;
}

export interface BotHostLaunchThreadResult {
  readonly initialRunId?: string | undefined;
  readonly threadId: string;
  readonly projectId: string;
  readonly resumed: boolean;
}

export interface BotHostSendMessageNotification {
  readonly summary: string;
  readonly outcome: "completed" | "updated" | "failed";
  readonly detail?: string | undefined;
}

export interface BotHostSendMessageInput {
  readonly threadId: string;
  readonly text: string;
  /** Starts a clean provider session on the same UI thread (hard anti-pollution reset). */
  readonly freshContext?: boolean | undefined;
  /** Enforces a JSON Schema-validated structured output from the turn. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly deliveryIntent?: "auto" | "steer" | "restart" | undefined;
  /** Marks the message as a T3 notification wake instead of a user bubble. */
  readonly notification?: BotHostSendMessageNotification | undefined;
  readonly clientRequestId?: string | undefined;
}

export interface BotHostSettleThreadInput {
  readonly threadId: string;
  readonly clientRequestId?: string | undefined;
}

export interface BotHostSendMessageResult {
  readonly threadId: string;
  readonly messageId: string;
  readonly sequence: number;
}

export interface BotHostThreadRunResult {
  readonly threadId: string;
  readonly runId: string;
  readonly isLatestRun: boolean;
  readonly activity?: {
    readonly ordinal: number;
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly requestedAt: string;
    readonly provider: string;
    readonly model: string;
    readonly scheduledTaskTitle: string | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly tokenStatus: "exact" | "partial" | "unavailable";
  };
  readonly status: string | null;
  /** An external stop takes precedence if it races the silence detector's stop. */
  readonly stopSource?: "external" | "silence" | undefined;
  readonly createdBy?: "user" | "agent" | null | undefined;
  readonly scheduledTaskId?: string | undefined;
  /** The structured output the run must hand back, so a continuation can ask for the same. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly assistantText: string | null;
  readonly output: unknown | null;
}

/** One message of a thread's conversation, in the order the thread shows them. */
export interface BotHostThreadMessage {
  readonly id: string;
  readonly runId?: string;
  readonly createdAt?: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  /** Who wrote it: the person, an agent (a dispatched task, say), or unknown. */
  readonly createdBy: "user" | "agent" | null;
}

export interface BotHostHomeContext {
  readonly lastActiveAt: string;
  readonly turns: number;
  readonly usage: { readonly usedTokens: number; readonly maxTokens: number } | null;
}

export interface BotDeliveryMemoryContext {
  readonly ordinal: number;
  readonly sources: ReadonlyArray<{
    readonly ordinal: number;
    readonly messageId: string;
    readonly dispatchMessageId?: string | null;
  }>;
}

export interface BotHostHomeRoutingSource {
  readonly messageId: string;
  readonly text: string;
  readonly hasAttachments: boolean;
  readonly isDirectUser: boolean;
  readonly senderThreadId: string | null;
  readonly createdBy: OrchestrationV2Actor | null;
  readonly creationSource: OrchestrationV2CreationSource | null;
  readonly notification: Pick<OrchestrationV2Notification, "source" | "outcome" | "detail"> | null;
  readonly scheduledTaskId: string | null;
  readonly restartContinuationOfRunId: string | null;
  readonly sourceMessageId: string | null;
}

export interface BotHostHomeVerificationRuntime {
  readonly model: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly binaryPath?: string | undefined;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly settingSources?: string | undefined;
}

export interface BotHostHomeDispatch {
  readonly threadId: string;
  readonly environmentId: string;
  readonly settledAt: string | null;
  readonly snoozedUntil: string | null;
  readonly link: string;
  readonly projectId: string;
  readonly senderThreadId: string;
  readonly firstMessageId: string;
  readonly firstMessageText: string;
  readonly initialRunId: string;
}

export interface BotActivityHistoryRow {
  readonly threadId: string;
  readonly deleted: boolean;
  readonly runId: string | null;
  readonly status: string | null;
}

export interface BotHostActivityDayEvidence {
  readonly runId: string;
  readonly parentThreadId: string | null;
  readonly workStartedAt: string | null;
  readonly waits: readonly BotActivityDayWait[];
  readonly waitsTruncated: boolean;
}

export type BotHostThreadLifecycleEvent =
  | {
      readonly type: "user_message";
      readonly threadId: string;
      readonly messageId: string;
      readonly text: string;
    }
  | {
      readonly type: "thread_changed";
      readonly threadId: string;
      readonly projectId: string;
      readonly deleted?: boolean;
      readonly change: "created" | "metadata" | "snoozed" | "unsnoozed" | "disposition";
      readonly snoozedUntil: string | null;
      readonly occurredAt: string;
    }
  | {
      readonly type: "run_status";
      readonly threadId: string;
      readonly runId: string;
      readonly status:
        | "queued"
        | "preparing"
        | "starting"
        | "running"
        | "waiting"
        | "completed"
        | "failed"
        | "interrupted"
        | "cancelled";
    }
  | {
      readonly type: "run_usage";
      readonly threadId: string;
      readonly runId: string;
    }
  | {
      readonly type: "run_output";
      readonly threadId: string;
      readonly runId: string;
      readonly output: unknown;
    }
  | {
      readonly type: "runtime_request_pending";
      readonly threadId: string;
      readonly requestId: string;
      readonly kind: string;
    };

/**
 * Narrow orchestration surface exposed by the T3 Code server host to `@t3tools/bot`.
 * Keeps `@t3tools/bot` independent of `apps/server/src/*` internals so migrating into
 * T3's native plugin host only swaps `apps/server/src/botHostAdapter.ts`.
 */
export interface BotHostOrchestrationShape {
  readonly localEnvironmentId?: string;
  readonly generateHomeVerification?: (input: {
    readonly instructions: string;
    readonly prompt: string;
    readonly runtime: BotHostHomeVerificationRuntime;
  }) => Effect.Effect<string, BotHostError>;
  readonly readExecutedHomeHandoff?: (
    candidate: HomeHandoffCandidate,
  ) => Effect.Effect<string | null, BotHostError>;
  readonly withHomeLock?: <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly isThreadBusy: (threadId: string) => Effect.Effect<boolean, BotHostError>;
  readonly readHomeChoiceTurn?: (threadId: string) => Effect.Effect<
    {
      readonly messageId?: string;
      readonly text: string;
      readonly clarification: { answer: string; question: string; askedAt: string } | null;
    } | null,
    BotHostError
  >;
  /** Context for a Home conversation that can be replaced at a turn boundary. */
  readonly readHomeContext?: (
    threadId: string,
  ) => Effect.Effect<BotHostHomeContext | null, BotHostError>;
  readonly readSessions: (
    input: BotSessionsRequest & {
      readonly projectIds: ReadonlyArray<string>;
      readonly dispatches?: ReadonlyArray<{ threadId: string; parentId: string }>;
    },
  ) => Effect.Effect<BotSessionsResponse, BotHostError>;
  readonly readOpenSessions: (
    projectIds: ReadonlyArray<string>,
    crossThreadIds?: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: string;
      readonly title: string;
      readonly projectId?: string;
      readonly updatedAt: string;
      readonly snoozedUntil: string | null;
      readonly runId: string | null;
      readonly requestedAt: string | null;
      readonly runStatus: string | null;
    }>,
    BotHostError
  >;
  /** Returns the live project rooted at `workspaceRoot`, creating it (and the folder) when missing. */
  readonly ensureProject: (
    input: BotHostEnsureProjectInput,
  ) => Effect.Effect<{ readonly projectId: string }, BotHostError>;
  /** Replaces the project's user-added tracked folders so sandboxes grant those roots. */
  readonly syncProjectFolders: (
    input: BotHostSyncProjectFoldersInput,
  ) => Effect.Effect<void, BotHostError>;
  /** Updates the T3 project title when a bot is renamed. */
  readonly updateProjectTitle: (
    input: BotHostUpdateProjectTitleInput,
  ) => Effect.Effect<void, BotHostError>;
  /** Null when the thread is unknown or deleted. */
  readonly getThread: (threadId: string) => Effect.Effect<BotHostThreadInfo | null, BotHostError>;
  readonly launchThread: (
    input: BotHostLaunchThreadInput,
  ) => Effect.Effect<BotHostLaunchThreadResult, BotHostError>;
  readonly sendMessage: (
    input: BotHostSendMessageInput,
  ) => Effect.Effect<BotHostSendMessageResult, BotHostError>;
  readonly settleThread: (input: BotHostSettleThreadInput) => Effect.Effect<void, BotHostError>;
  /**
   * Runs still active and latest in these projects whose thread recorded no progress since
   * `inactiveBefore` (ISO), not waiting on an approval, a runtime request or another thread.
   */
  readonly findSilentRuns: (input: {
    readonly projectIds: ReadonlyArray<string>;
    readonly inactiveBefore: string;
    readonly crossThreadIds?: ReadonlyArray<string>;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: string;
      readonly runId: string;
      /** The title of the run's last tool step, when it had one. */
      readonly lastStep: string | null;
    }>,
    BotHostError
  >;
  readonly interruptRun: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly clientRequestId: string;
    readonly reason: string;
  }) => Effect.Effect<void, BotHostError>;
  readonly readRunResult: (
    threadId: string,
    runId: string,
  ) => Effect.Effect<BotHostThreadRunResult | null, BotHostError>;
  /** The thread's conversation in order, or null when the thread is unknown or deleted. */
  readonly readThreadMessages: (
    threadId: string,
  ) => Effect.Effect<ReadonlyArray<BotHostThreadMessage> | null, BotHostError>;
  readonly readHomeRoutingSource?: (
    threadId: string,
    messageId: string,
  ) => Effect.Effect<BotHostHomeRoutingSource | null, BotHostError>;
  readonly readHomeDispatch?: (
    nativeThreadId: string,
  ) => Effect.Effect<BotHostHomeDispatch | null, BotHostError>;
  readonly readDeliveryMemoryContext: (
    threadId: string,
    runId: string,
    homeThreadId: string,
    afterOrdinal: number,
  ) => Effect.Effect<BotDeliveryMemoryContext | null, BotHostError>;
  readonly historicalLaunches?: (
    homeIds: readonly string[],
  ) => Effect.Effect<
    ReadonlyArray<{ threadId: string; projectId: string; senderId: string }>,
    BotHostError
  >;
  readonly activityHistory?: (
    projectIds: readonly string[],
    dispatchIds: readonly string[],
  ) => Stream.Stream<BotActivityHistoryRow, BotHostError>;
  readonly readActivityDayEvidence?: (input: {
    readonly runIds: readonly string[];
    readonly startAt: string;
    readonly endAt: string;
  }) => Effect.Effect<readonly BotHostActivityDayEvidence[], BotHostError>;
  readonly subscribeThreadEvents: () => Stream.Stream<BotHostThreadLifecycleEvent, BotHostError>;
}

/** `read` lists bots, sessions and memory, including their referenced messages; `operate` changes bot state or reads private bot files. */
export type BotRequestAccess = "read" | "operate";

export class BotHostAuthError extends Schema.TaggedError<
  BotHostAuthError,
  { readonly brand: unique symbol }
>()("BotHostAuthError", {
  status: Schema.Literals([401, 403]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface HomeBanEvidence {
  readonly cursor: number;
  readonly messages: ReadonlyArray<{ readonly id: string; readonly text: string }>;
}

export interface BotServerHostShape {
  readonly schedules?: {
    readonly list: (projectId: string) => Effect.Effect<BotSchedulesResponse, BotHostError>;
    readonly update: (
      projectId: string,
      input: BotScheduleUpdate,
    ) => Effect.Effect<void, BotHostError>;
  };
  readonly stateDir: string;
  readonly orchestration?: BotHostOrchestrationShape | undefined;
  /** Accepts the request's credential for the access, as the host's own routes would. */
  readonly authorize: (
    request: HttpServerRequest.HttpServerRequest,
    access: BotRequestAccess,
  ) => Effect.Effect<{ readonly awaitInvalidation: Effect.Effect<void> }, BotHostAuthError>;
  /** Reads verified Home input after a committed host cursor, or the visible history on first use. */
  readonly readHomeBanEvidence: (
    threadId: string,
    after: number | null,
  ) => Effect.Effect<HomeBanEvidence, BotHostError>;
  /**
   * Consults the guard before every tool call the host can intercept, in every permission mode,
   * and before each turn on a provider it cannot, until the scope closes.
   */
  readonly registerToolGuard: BotToolGuardRegistryShape["register"];
  /** Writes a timeline notice without starting a provider turn. */
  readonly postNotice: (input: {
    readonly threadId: string;
    readonly text: string;
    readonly clientRequestId?: string | undefined;
  }) => Effect.Effect<void, BotHostError>;
}

/**
 * Thin host adapter for `@t3tools/bot` server routes and workers.
 */
export class BotServerHost extends Context.Service<BotServerHost, BotServerHostShape>()(
  "@t3tools/bot/server/host/BotServerHost",
) {}
