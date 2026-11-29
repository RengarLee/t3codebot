import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { guardUnavailableMessage } from "./banMessages.ts";

export interface BotToolGuardInput {
  readonly threadId: string;
  readonly projectId: string;
  /** The provider driver, such as `claudeAgent` or `codex`. */
  readonly provider: string;
  /**
   * Set for one tool call about to run. Unset when a turn starts on a provider whose tool calls
   * the host cannot intercept, so a denial then refuses the whole turn.
   */
  readonly toolName?: string | undefined;
  readonly toolInput?: unknown;
}

/** The message to refuse with, or null to let the call or turn go ahead. */
export type BotToolGuard = (input: BotToolGuardInput) => Effect.Effect<string | null>;

/** Drivers whose every tool call reaches the guard, so their turns start without an admission check. */
export const INTERCEPTED_PROVIDERS: ReadonlySet<string> = new Set(["claudeAgent"]);
export const BOT_BAN_SIGNAL = "bot-ban";

export const GUARD_UNAVAILABLE_MESSAGE = guardUnavailableMessage();

// In a strict registry, a check that arrives before the bot module registers (server startup,
// hot reload) waits this long for it and then refuses, rather than letting a banned action through.
const REGISTRATION_WAIT = "30 seconds";

interface ClaudeHookInput {
  readonly hook_event_name: string;
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
}

type ClaudePreToolUseOutput =
  | Record<string, never>
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: "PreToolUse";
        readonly permissionDecision: "deny";
        readonly permissionDecisionReason: string;
      };
    };

export interface BotToolGuardRegistryShape {
  /** Installs the guard until the scope closes. The latest registration wins. */
  readonly register: (guard: BotToolGuard) => Effect.Effect<void, never, Scope.Scope>;
  /** Asks the guard about one tool call. Any failure of the guard refuses the call. */
  readonly checkToolCall: (
    input: BotToolGuardInput & { readonly toolName: string },
  ) => Effect.Effect<string | null>;
  /** Answers a Claude Agent SDK PreToolUse hook for the thread. */
  readonly claudePreToolUse: (
    hookInput: ClaudeHookInput,
    thread: Omit<BotToolGuardInput, "toolName" | "toolInput">,
  ) => Effect.Effect<ClaudePreToolUseOutput>;
  /**
   * Asks the guard whether a run may start; always allows an intercepted provider. An admitted
   * run of any other provider stays in flight until `releaseRun`.
   */
  readonly admitTurn: (
    input: Omit<BotToolGuardInput, "toolName" | "toolInput"> & { readonly runId: string },
  ) => Effect.Effect<string | null>;
  readonly releaseRun: (runId: string) => Effect.Effect<void>;
  /** Admitted runs whose tool calls the guard cannot see, until each one ends. */
  readonly inFlightRuns: Effect.Effect<ReadonlyArray<BotUnguardedRun>>;
  /**
   * Projects of the in-flight runs, after releasing each run `readStatus` finds ended.
   * A run whose status can't be read counts as still running.
   */
  readonly unguardedProjects: (
    readStatus: (run: BotUnguardedRun) => Effect.Effect<string | undefined>,
  ) => Effect.Effect<ReadonlySet<string>>;
}

export const ENDED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export interface BotUnguardedRun {
  readonly runId: string;
  readonly threadId: string;
  readonly projectId: string;
}

/**
 * `strict` serves a host that mounts the bot module: with no guard registered, checks wait and
 * then refuse. `pass-through` serves runtimes without one: with no guard, everything goes ahead.
 */
export function makeBotToolGuardRegistry(
  mode: "strict" | "pass-through",
): BotToolGuardRegistryShape {
  let current: BotToolGuard | undefined;
  const inFlight = new Map<string, BotUnguardedRun>();
  const registered = Latch.makeUnsafe(false);
  const unguarded = () => mode === "pass-through" && current === undefined;

  const check = (input: BotToolGuardInput) =>
    unguarded()
      ? Effect.succeed(null)
      : registered.await.pipe(
          Effect.timeoutOption(REGISTRATION_WAIT),
          Effect.flatMap((ready) => {
            const guard = current;
            if (Option.isNone(ready) || guard === undefined) {
              return Effect.logWarning("Bot hard-ban guard is not registered; refusing.").pipe(
                Effect.as(GUARD_UNAVAILABLE_MESSAGE),
              );
            }
            return Effect.suspend(() => guard(input));
          }),
          Effect.catchCause((cause) =>
            Effect.logError("Bot hard-ban guard failed; refusing.", cause).pipe(
              Effect.as(GUARD_UNAVAILABLE_MESSAGE),
            ),
          ),
        );

  return {
    register: (guard) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          current = guard;
          registered.openUnsafe();
        }),
        () =>
          Effect.sync(() => {
            if (current !== guard) return;
            current = undefined;
            registered.closeUnsafe();
          }),
      ),
    checkToolCall: check,
    claudePreToolUse: (hookInput, thread) =>
      check({
        ...thread,
        toolName: typeof hookInput.tool_name === "string" ? hookInput.tool_name : "",
        toolInput: hookInput.tool_input,
      }).pipe(
        // {} rather than "allow", which would skip T3's own permission prompts.
        Effect.map((denial): ClaudePreToolUseOutput =>
          denial === null
            ? {}
            : {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: denial,
                },
              },
        ),
      ),
    admitTurn: ({ runId, ...input }) => {
      if (INTERCEPTED_PROVIDERS.has(input.provider) || unguarded()) return Effect.succeed(null);
      // Reserved before the check, so a ban saved while the check runs either refuses this
      // run or finds it in flight.
      inFlight.set(runId, { runId, threadId: input.threadId, projectId: input.projectId });
      return check(input).pipe(
        Effect.tap((denial) => Effect.sync(() => denial !== null && inFlight.delete(runId))),
      );
    },
    releaseRun: (runId) => Effect.sync(() => void inFlight.delete(runId)),
    inFlightRuns: Effect.sync(() => [...inFlight.values()]),
    // Only a status that proves the run ended releases it; an unreadable one keeps it.
    unguardedProjects: (readStatus) =>
      Effect.forEach(
        [...inFlight.values()],
        (run) =>
          readStatus(run).pipe(
            Effect.map((status) => {
              if (status === undefined || !ENDED_RUN_STATUSES.has(status)) return run.projectId;
              inFlight.delete(run.runId);
              return null;
            }),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((projects) => new Set(projects.filter((project) => project !== null)))),
  };
}

/** Pass-through unless a host that mounts the bot module provides `layerStrict` above it. */
export const BotToolGuardRegistry = Context.Reference<BotToolGuardRegistryShape>(
  "@t3tools/bot/server/banGuard/BotToolGuardRegistry",
  { defaultValue: () => makeBotToolGuardRegistry("pass-through") },
);

export const layerStrict = Layer.sync(BotToolGuardRegistry, () =>
  makeBotToolGuardRegistry("strict"),
);
