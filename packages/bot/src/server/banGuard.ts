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
type BotThreadInstructions = (threadId: string) => Effect.Effect<string>;

/** Drivers whose every tool call reaches the guard, so their turns start without an admission check. */
export const INTERCEPTED_PROVIDERS: ReadonlySet<string> = new Set(["claudeAgent"]);
export const BOT_BAN_SIGNAL = "bot-ban";

export const GUARD_UNAVAILABLE_MESSAGE = guardUnavailableMessage();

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
  readonly register: (
    guard: BotToolGuard,
    instructions?: BotThreadInstructions,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly threadInstructions: BotThreadInstructions;
  /** Asks the guard about one tool call. Any failure of the guard refuses the call. */
  readonly checkToolCall: (
    input: BotToolGuardInput & { readonly toolName: string },
  ) => Effect.Effect<string | null>;
  /** Answers a Claude Agent SDK PreToolUse hook for the thread. */
  readonly claudePreToolUse: (
    hookInput: ClaudeHookInput,
    thread: Omit<BotToolGuardInput, "toolName" | "toolInput">,
  ) => Effect.Effect<ClaudePreToolUseOutput>;
  /** Asks the guard whether a turn may start; always admits an intercepted provider. */
  readonly admitTurn: (
    input: Omit<BotToolGuardInput, "toolName" | "toolInput">,
  ) => Effect.Effect<string | null>;
}

/**
 * `strict` serves a host that mounts the bot module: with no guard registered, checks wait and
 * then refuse. `pass-through` serves runtimes without one: with no guard, everything goes ahead.
 */
export function makeBotToolGuardRegistry(
  mode: "strict" | "pass-through",
): BotToolGuardRegistryShape {
  let current: { guard: BotToolGuard; instructions: BotThreadInstructions | undefined } | undefined;
  const registered = Latch.makeUnsafe(false);
  const unguarded = () => mode === "pass-through" && current === undefined;

  const check = (input: BotToolGuardInput) =>
    unguarded()
      ? Effect.succeed(null)
      : registered.await.pipe(
          Effect.timeoutOption(REGISTRATION_WAIT),
          Effect.flatMap((ready) => {
            const guard = current?.guard;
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
    register: (guard, instructions) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const registration = { guard, instructions };
          current = registration;
          registered.openUnsafe();
          return registration;
        }),
        (registration) =>
          Effect.sync(() => {
            if (current !== registration) return;
            current = undefined;
            registered.closeUnsafe();
          }),
      ).pipe(Effect.asVoid),
    threadInstructions: (threadId) =>
      Effect.suspend(() => current?.instructions?.(threadId) ?? Effect.succeed("")),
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
    admitTurn: (input) =>
      INTERCEPTED_PROVIDERS.has(input.provider) ? Effect.succeed(null) : check(input),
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
