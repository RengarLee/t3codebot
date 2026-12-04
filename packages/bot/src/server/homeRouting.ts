import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { BOT_WAKE_NOTIFICATION_DETAIL, MAIN_BOT_ID, readBotWakeDeliveries } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { readHomeTicketReply } from "./homeTicketReply.ts";
import type {
  BotHostHomeDispatch,
  BotHostHomeRoutingSource,
  BotHostHomeVerificationRuntime,
  BotHostOrchestrationShape,
} from "./host.ts";

export interface HomeRoutingInput {
  readonly threadId: string;
  readonly runId: string;
  readonly message: { readonly messageId: string };
  readonly runtimePolicy?: { readonly cwd: string | null };
  readonly resume?: boolean;
  readonly restartContinuationOfRunId?: string;
}

type Publication = {
  readonly type: string;
  readonly message?: OrchestrationV2ConversationMessage;
  readonly node?: OrchestrationV2ExecutionNode;
  readonly turnItem?: OrchestrationV2TurnItem;
};

const launchTool = "mcp__t3-code__t3_thread_launch";
const isToolArgs = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const encodeRequestIdentity = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);
export interface HomePreToolInput {
  readonly prompt_id?: string | undefined;
  readonly agent_id?: string | undefined;
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
}

type HomeToolResult =
  | { readonly hookSpecificOutput?: undefined }
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: "PreToolUse";
        readonly updatedInput: Record<string, unknown>;
      };
    }
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: "PreToolUse";
        readonly permissionDecision: "deny";
        readonly permissionDecisionReason: string;
      };
    };
function refuseTool(reason: string): HomeToolResult {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

export type HomeDirectDecision =
  | { readonly kind: "dispatch" }
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "unresolved" };

export function makeHomeRoutingTurn(options: {
  readonly turn: HomeRoutingInput;
  readonly source: BotHostHomeRoutingSource | null;
  readonly projectId?: string | undefined;
  readonly dispatches?: BotStoreShape["homeDispatches"];
  readonly reconcileOnly?: boolean;
  readonly readDispatch: (threadId: string) => Effect.Effect<BotHostHomeDispatch | null>;
  readonly decideDirect: (draft: string) => Effect.Effect<HomeDirectDecision>;
  readonly choiceMenu?: Effect.Effect<string | null>;
  readonly ticketHost?:
    | Pick<BotHostOrchestrationShape, "readHomeRoutingSource" | "readHomeDispatch">
    | undefined;
}) {
  const { turn, source, ticketHost } = options;
  const sourceId = source?.restartContinuationOfRunId ? source.sourceMessageId : source?.messageId;
  const launches = new Map<string, { id: string; projectId: string; firstText: string }>();
  const deferred = new Map<string, string>();
  const settledCalls = new Set<string>();
  const possibleActions = new Set<string | undefined>();
  const denied = new Set<string>();
  const observeTool = (name: unknown, id: string | undefined) => {
    attemptedTool = true;
    if (name !== "Read" && name !== "mcp__t3-code__t3_thread_read") possibleActions.add(id);
  };
  const ticketActions = new Map<
    string,
    Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>
  >();
  let attemptedTool = false;
  let corrected = false;
  let closed = false;
  let approvedText = "";
  let draft = "";
  const unresolved = { kind: "unresolved" } as const;
  let decision: Deferred.Deferred<HomeDirectDecision> | undefined;
  const cancelled = Deferred.makeUnsafe<HomeDirectDecision>();
  const cancel = () => Deferred.doneUnsafe(cancelled, Effect.succeed(unresolved));
  const menu = () =>
    !options.reconcileOnly &&
    !launches.size &&
    [...possibleActions].every((id) => id !== undefined && denied.has(id))
      ? (options.choiceMenu ?? Effect.succeed(null))
      : Effect.succeed(null);
  const decide = Effect.fnUntraced(function* (text: string, signal?: AbortSignal) {
    if (!text.trim() || signal?.aborted) return unresolved;
    if (decision) return yield* Deferred.await(decision);
    const pending = Deferred.makeUnsafe<HomeDirectDecision>();
    decision = pending;
    signal?.addEventListener("abort", cancel, { once: true });
    return yield* options.decideDirect(text).pipe(
      Effect.raceFirst(Deferred.await(cancelled)),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          signal?.removeEventListener("abort", cancel);
          Deferred.doneUnsafe(
            pending,
            Effect.succeed(Exit.isSuccess(exit) ? exit.value : unresolved),
          );
        }),
      ),
      Effect.catchCause(() => Effect.succeed(unresolved)),
    );
  });
  const canCorrect = () =>
    !closed &&
    !corrected &&
    !attemptedTool &&
    !options.reconcileOnly &&
    source?.messageId === turn.message.messageId &&
    !turn.resume &&
    turn.restartContinuationOfRunId === undefined;
  return {
    noteToolAttempt() {
      attemptedTool = true;
    },
    denyTool(id: string) {
      denied.add(id);
    },
    preTool: Effect.fnUntraced(function* (
      hook: HomePreToolInput,
      toolUseId: string | undefined,
    ): Effect.fn.Return<HomeToolResult> {
      attemptedTool = true;
      if (
        closed ||
        options.reconcileOnly ||
        !source ||
        source.messageId !== turn.message.messageId
      ) {
        return refuseTool("Home is verifying this turn. Do not repeat its actions.");
      }
      observeTool(hook.tool_name, toolUseId);
      if (hook.tool_name !== launchTool) return {};
      if (!toolUseId || !isToolArgs(hook.tool_input) || !options.dispatches || !sourceId) {
        return refuseTool("Home could not bind this dispatch to the original message.");
      }
      const { message, projectId = options.projectId } = hook.tool_input;
      if (typeof projectId !== "string" || typeof message !== "string" || !message.trim()) {
        return refuseTool(
          "A Home dispatch needs a project and a first message for its work session.",
        );
      }
      const identity = new TextEncoder().encode(encodeRequestIdentity([sourceId, toolUseId]));
      const digest = yield* Digest.Digest.use((hash) =>
        hash.digestHex(Digest.sha256, identity),
      ).pipe(Effect.provide(Digest.layerWebCrypto));
      if (closed) return refuseTool("The Home turn that requested this action has ended.");
      const key = `bot-home:${digest}`;
      const firstText = message.trimStart().startsWith("[Bot session]")
        ? message
        : `[Bot session] ${message}`;
      const earlier = [...launches.values()];
      if (earlier.some((call) => call.projectId === projectId && call.firstText === firstText)) {
        return refuseTool("Home already received this dispatch. Do not repeat it.");
      }
      if (earlier.some((call) => !settledCalls.has(call.id))) {
        deferred.set(firstText, projectId);
        return refuseTool("Wait for the previous dispatch before issuing a different task.");
      }
      launches.set(key, { id: toolUseId, projectId, firstText });
      const bound = yield* options.dispatches
        .begin(turn.threadId, sourceId, key)
        .pipe(Effect.result);
      if (bound._tag === "Failure") return refuseTool("Home could not reserve this dispatch.");
      if (deferred.get(firstText) === projectId) deferred.delete(firstText);
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { ...hook.tool_input, clientRequestId: key },
        },
      };
    }),
    hold(event: Publication) {
      if (event.type === "message.updated" && event.message?.role === "assistant") {
        const message = event.message;
        if (message.runId !== turn.runId) return true;
        if (!message.streaming && !closed) draft = message.text;
        return message.streaming || !approvedText || message.text !== approvedText;
      }
      if (event.type === "node.updated" && event.node?.kind === "assistant_message") {
        return !approvedText || event.node.runId !== turn.runId;
      }
      const item = event.turnItem;
      if (event.type !== "turn_item.updated" || item === undefined) return false;
      if (item.type === "reasoning") return true;
      if (item.type === "assistant_message") {
        return (
          item.runId !== turn.runId || item.streaming || !approvedText || item.text !== approvedText
        );
      }
      if (item.runId === turn.runId && item.type === "dynamic_tool") {
        const id = item.nativeItemRef?.nativeId ?? undefined;
        observeTool(item.toolName, id);
        if (
          id &&
          (item.toolNonExecutionKind === "denied" ||
            item.toolNonExecutionKind === "permission_denied")
        )
          denied.add(id);
        if (
          item.toolName === "mcp__t3-code__t3_thread_send" ||
          item.toolName === "mcp__t3-code__t3_thread_organize"
        ) {
          ticketActions.set(item.id, item);
        }
        if (
          item.toolName === launchTool &&
          item.status === "completed" &&
          item.nativeItemRef?.nativeId
        ) {
          settledCalls.add(item.nativeItemRef.nativeId);
        }
      }
      return false;
    },
    stop: Effect.fnUntraced(function* (lastText: string | undefined, signal?: AbortSignal) {
      if (!canCorrect() || signal?.aborted || !lastText?.trim()) return {};
      if (yield* menu()) return {};
      if ((yield* decide(lastText, signal)).kind !== "dispatch" || !canCorrect() || signal?.aborted)
        return {};
      corrected = true;
      return {
        decision: "block" as const,
        reason:
          "Dispatch this new request with t3_thread_launch before replying. Return the successful work session link.",
      };
    }),
    finish: Effect.fnUntraced(function* (status: string, result: string | undefined) {
      closed = true;
      if (status === "interrupted" || status === "cancelled") {
        cancel();
        return { text: "" };
      }
      const rows =
        sourceId && options.dispatches
          ? yield* options.dispatches
              .list(turn.threadId, sourceId)
              .pipe(Effect.orElseSucceed(() => null))
          : [];
      if (source?.messageId === turn.message.messageId) {
        if (rows && rows.length > 0) {
          const links: string[] = [];
          for (const row of rows) {
            if (!row.nativeThreadId || !row.projectId) continue;
            const native = yield* options.readDispatch(row.nativeThreadId);
            const submitted = launches.get(row.requestKey);
            if (
              !options.reconcileOnly &&
              (!submitted ||
                submitted.projectId !== row.projectId ||
                submitted.firstText !== native?.firstMessageText)
            )
              continue;
            if (
              native &&
              native.senderThreadId === turn.threadId &&
              native.threadId === row.nativeThreadId &&
              native.projectId === row.projectId &&
              native.firstMessageText.trim() &&
              native.firstMessageId === native.threadId &&
              native.initialRunId
            ) {
              links.push(native.link);
            }
          }
          approvedText = links.join("\n");
          if (status === "failed") return { text: approvedText };
          if (
            deferred.size === 0 &&
            links.length === rows.length &&
            (options.reconcileOnly || rows.length === launches.size)
          )
            return { text: approvedText };
        } else if (status === "completed" && rows && !options.reconcileOnly && !launches.size) {
          const actions = [...ticketActions.values()].filter(
            (item) => !item.nativeItemRef?.nativeId || !denied.has(item.nativeItemRef.nativeId),
          );
          if (actions.length && ticketHost) {
            const replies = yield* Effect.forEach(actions, (item) =>
              readHomeTicketReply(ticketHost, turn.threadId, item).pipe(
                Effect.orElseSucceed(() => null),
              ),
            );
            approvedText = replies.flatMap((reply) => (reply ? [reply.link] : [])).join("\n");
            if (replies.every((reply) => reply !== null)) return { text: approvedText };
          } else {
            const question = yield* menu();
            if (question) {
              approvedText = question;
              return { text: approvedText };
            }
            if (!attemptedTool && !corrected) {
              const decision = yield* decide(result ?? draft);
              if (decision.kind === "reply" && !attemptedTool) {
                approvedText = decision.text;
                return { text: approvedText };
              }
            }
          }
        }
      }
      if (status !== "completed") return { text: approvedText };
      const failure: OrchestrationV2ProviderFailure = {
        class: "validation_error",
        code: "home_dispatch_unverified",
        message: attemptedTool
          ? "Home could not confirm that the requested work was dispatched."
          : "Home ended the turn without a verified response or work session.",
        retryable: false,
      };
      return { text: approvedText, failure };
    }),
  };
}

export type HomeRoutingTurn = ReturnType<typeof makeHomeRoutingTurn>;
type HomeTurn = HomeRoutingTurn | "notice" | null;
type VerificationRuntime = () => BotHostHomeVerificationRuntime | undefined;
export type OpenHomeRouting = (
  input: HomeRoutingInput,
  runtime?: VerificationRuntime,
) => Effect.Effect<HomeTurn>;

export function makeOpenHomeRouting(
  store: BotStoreShape,
  host: Pick<BotHostOrchestrationShape, "readHomeRoutingSource" | "readHomeDispatch"> | undefined,
  hasNotices: (ids: readonly string[]) => Effect.Effect<boolean>,
  decide: (
    source: BotHostHomeRoutingSource,
    draft: string,
    runtime: BotHostHomeVerificationRuntime | undefined,
  ) => Effect.Effect<HomeDirectDecision>,
  choiceMenu?: (homeId: string, source: BotHostHomeRoutingSource) => Effect.Effect<string | null>,
): OpenHomeRouting {
  return Effect.fn("bot.openHomeRouting")(function* (turn, runtime) {
    const home = yield* store.getHome(MAIN_BOT_ID).pipe(Effect.result);
    if (home._tag === "Success" && home.success?.homeThreadId !== turn.threadId) return null;
    const original =
      home._tag === "Success" && host?.readHomeRoutingSource
        ? yield* host
            .readHomeRoutingSource(turn.threadId, turn.message.messageId)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const source = original?.messageId === turn.message.messageId ? original : null;
    const recovering =
      turn.resume === true ||
      turn.restartContinuationOfRunId !== undefined ||
      source?.restartContinuationOfRunId != null;
    if (source && !recovering) {
      if (source.scheduledTaskId !== null) return "notice";
      const notice = source.notification;
      if (
        source.createdBy === "agent" &&
        source.creationSource === "server" &&
        notice?.source.kind === "background_task" &&
        !source.senderThreadId &&
        (notice.outcome === "failed" ||
          notice.outcome === "completed" ||
          notice.outcome === "updated")
      ) {
        if (notice.detail === BOT_WAKE_NOTIFICATION_DETAIL) return "notice";
        const ids = readBotWakeDeliveries(notice.detail);
        if (
          ids.length > 0 &&
          ids.every((id) => id.startsWith("bot:receipt:")) &&
          (yield* hasNotices(ids))
        )
          return "notice";
      }
    }
    const human = source?.isDirectUser === true;
    const previous =
      human && !recovering
        ? yield* store.homeDispatches
            .list(turn.threadId, turn.message.messageId)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    return makeHomeRoutingTurn({
      turn,
      source,
      dispatches: store.homeDispatches,
      ticketHost: host,
      ...(source && human && choiceMenu ? { choiceMenu: choiceMenu(turn.threadId, source) } : {}),
      projectId: home._tag === "Success" ? (home.success?.projectId ?? undefined) : undefined,
      reconcileOnly: !human || recovering || previous === null || previous.length > 0,
      readDispatch: (id) =>
        host?.readHomeDispatch?.(id).pipe(Effect.orElseSucceed(() => null)) ?? Effect.succeed(null),
      decideDirect: Effect.fnUntraced(function* (draft) {
        if (!source || !human) return { kind: "unresolved" } as const;
        const claimed = yield* store.homeDispatches
          .claimDirectVerification(turn.threadId, source.messageId)
          .pipe(Effect.orElseSucceed(() => false));
        return claimed
          ? yield* decide(source, draft, runtime?.())
          : ({ kind: "unresolved" } as const);
      }),
    });
  });
}

export function makeClaudeHomeSession(open: OpenHomeRouting) {
  let turn: HomeTurn = null;
  let promptId: string | undefined;
  let model: string | undefined;
  let launch: Omit<BotHostHomeVerificationRuntime, "model" | "cwd"> | undefined;
  const controlled = () => (typeof turn === "object" ? turn : null);
  return {
    start: (input: HomeRoutingInput) =>
      open(input, () =>
        model && launch && input.runtimePolicy?.cwd
          ? { ...launch, model, cwd: input.runtimePolicy.cwd }
          : undefined,
      ).pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            turn = next;
            promptId = undefined;
            model = undefined;
          }),
        ),
      ),
    hold: (event: Publication) => controlled()?.hold(event) ?? false,
    selectModel: (selected: string) => {
      model = selected;
    },
    bindLaunch: (value: typeof launch) => {
      launch = value;
    },
    separateSteer: () => turn !== null,
    bindPrompt: (hook: { prompt_id?: string | undefined; agent_id?: string | undefined }) => {
      if (controlled() && !hook.agent_id) promptId ??= hook.prompt_id;
    },
    preTool: (hook: HomePreToolInput, toolUseId: string | undefined) => {
      const owner = turn;
      if (promptId && hook.prompt_id === promptId && !hook.agent_id)
        controlled()?.noteToolAttempt();
      return Effect.suspend(() =>
        owner !== turn ||
        (controlled() && (!promptId || hook.prompt_id !== promptId || hook.agent_id))
          ? Effect.succeed(refuseTool("The Home turn that requested this action has ended."))
          : (controlled()?.preTool(hook, toolUseId) ?? Effect.succeed({})),
      );
    },
    denyTool: (hook: HomePreToolInput, id: string | undefined) => {
      if (id && promptId && hook.prompt_id === promptId && !hook.agent_id)
        controlled()?.denyTool(id);
    },
    stop: (
      input: {
        readonly hook_event_name: string;
        readonly last_assistant_message?: string;
        readonly stop_hook_active?: boolean;
        readonly prompt_id?: string | undefined;
        readonly agent_id?: string | undefined;
      },
      signal?: AbortSignal,
    ) =>
      input.hook_event_name === "Stop" &&
      input.stop_hook_active !== true &&
      !input.agent_id &&
      !!promptId &&
      input.prompt_id === promptId
        ? (controlled()?.stop(input.last_assistant_message, signal) ?? Effect.succeed({}))
        : Effect.succeed({}),
    finish: (status: string, result?: { readonly subtype: string; readonly result?: string }) =>
      controlled()?.finish(status, result?.subtype === "success" ? result.result : undefined) ??
      Effect.succeed(null),
  };
}
