import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { SkillNameSchema } from "../contracts.ts";
import { guardUnavailableMessage } from "./banMessages.ts";
import { claudeHomePromptHooks } from "./homePrompt.ts";
import { makeClaudeHomeSession, makeHomeRoutingTurn, type OpenHomeRouting } from "./homeRouting.ts";
import type { BotHostHomeVerificationRuntime } from "./host.ts";
import type { BotSkillRoots } from "./skillRoots.ts";

export { makeHomeRoutingTurn };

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

const HOME_TOOL_DENIAL =
  "Bot Home routes work to sessions. Use t3_thread_launch to send this request to a work session.";
const isFileInput = Schema.is(Schema.Struct({ file_path: Schema.String }));
const isCommandInput = Schema.is(Schema.Struct({ command: Schema.String }));
const isSkillName = Schema.is(SkillNameSchema);
const HOME_TICKET_DENIAL =
  "Use the explicit threadId of a work ticket owned by this Home. Omit environmentId for this environment. Stopping requires an open ticket and stop: true.";
const isSettleAction = Schema.is(Schema.Struct({ action: Schema.Literal("settle") }));
const isThreadTarget = Schema.is(Schema.Struct({ threadId: Schema.NonEmptyString }));
export const HOME_INTERRUPT_TOOL = "mcp__t3-code__t3_thread_interrupt";
export const decodeHomeStop = Schema.decodeUnknownOption(
  Schema.Struct({
    threadId: Schema.NonEmptyString,
    stop: Schema.Literal(true),
    reason: Schema.optional(Schema.String),
    clientRequestId: Schema.optional(Schema.String),
  }),
  { onExcessProperty: "error" },
);

export const BOT_HOME_MCP_EXPOSURE = "bot-home";
const BOT_HOME_CLAUDE_TOOLS = ["Read", "Edit", "Write", "Bash", "PowerShell"] as const;
export const BOT_HOME_MCP_TOOLS: ReadonlySet<string> = new Set([
  "t3_project_list",
  "t3_project_read",
  "t3_thread_launch",
  "t3_thread_read",
  "t3_thread_interrupt",
  "t3_thread_send",
  "t3_thread_organize",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
]);

type ClaudeTools = string[] | { type: "preset"; preset: "claude_code" };

export function claudeHomeTools<T extends ClaudeTools>(
  instructions: string | undefined,
  defaultTools: T,
) {
  if (!instructions) return defaultTools;
  const tools: ReadonlyArray<string> = Array.isArray(defaultTools)
    ? defaultTools
    : BOT_HOME_CLAUDE_TOOLS;
  return tools.filter((tool) => tool !== "ToolSearch");
}

export function claudeOptions<Hook extends (...args: never[]) => Promise<unknown>>(
  base: {
    readonly tools: ClaudeTools;
    readonly hooks?: Record<string, { hooks: Hook[] }[]>;
    readonly env?: NodeJS.ProcessEnv;
    readonly pathToClaudeCodeExecutable?: string;
    readonly settings?: string | Readonly<Record<string, unknown>>;
  },
  thread: {
    readonly resume: boolean;
    readonly botThreadInstructions?: string;
    readonly clock?: Clock.Clock;
    readonly onPreToolUse?: Hook;
    readonly bindHomePrompt?: (input: ClaudeHookInput) => void;
    readonly bindHomeLaunch?: (
      launch: Omit<BotHostHomeVerificationRuntime, "model" | "cwd"> | undefined,
    ) => void;
  },
  args: Record<string, string | null>,
) {
  const { botThreadInstructions: instructions, onPreToolUse } = thread;
  if (instructions) {
    thread.bindHomeLaunch?.(
      base.env && typeof base.settings !== "string"
        ? {
            environment: base.env,
            binaryPath: base.pathToClaudeCodeExecutable,
            settings: base.settings,
            settingSources: args["setting-sources"] ?? undefined,
          }
        : undefined,
    );
  }
  const promptHooks = claudeHomePromptHooks(instructions, thread.resume, thread.clock).map(
    (hook, index) =>
      index === 0 && thread.bindHomePrompt
        ? (input: ClaudeHookInput) => {
            thread.bindHomePrompt?.(input);
            return hook();
          }
        : hook,
  );
  const extraArgs = instructions
    ? Object.fromEntries(
        Object.entries(args).filter(([key]) => key !== "tools" && key !== "mcp-config"),
      )
    : args;
  return {
    tools: claudeHomeTools(instructions, base.tools),
    ...(instructions ? { strictMcpConfig: true } : {}),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
    ...(promptHooks.length > 0 || onPreToolUse !== undefined
      ? {
          hooks: {
            ...base.hooks,
            ...(promptHooks.length > 0 ? { UserPromptSubmit: [{ hooks: promptHooks }] } : {}),
            ...(onPreToolUse === undefined ? {} : { PreToolUse: [{ hooks: [onPreToolUse] }] }),
          },
        }
      : {}),
  };
}

export function claudeHomeMcp(
  enabled: boolean | undefined,
  authorization: string,
  exposureHeader: string,
) {
  return enabled
    ? {
        alwaysLoad: true,
        headers: { Authorization: authorization, [exposureHeader]: BOT_HOME_MCP_EXPOSURE },
      }
    : {};
}

export function makeHomeToolPolicy<E>(
  path: Path.Path,
  workspace: string,
  skills: BotSkillRoots,
  memoryCliPath: string,
  canControlTicket: (threadId: string, action: "stop" | "settle") => Effect.Effect<boolean, E>,
) {
  const skillRoots = [skills.sharedDir, skills.ownDir];
  const ledger = path.join(workspace, "OPEN_SESSIONS.md");
  const isSkillFile = (file: string) =>
    skillRoots.some((root) => {
      const [name, basename, ...rest] = path.relative(root, file).split(path.sep);
      return basename === "SKILL.md" && rest.length === 0 && isSkillName(name);
    });
  const isSkillInboxEntry = (file: string) =>
    skillRoots.some((root) =>
      /^\.inbox[/\\][\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.json$/i.test(
        path.relative(root, file),
      ),
    );
  const allowMemoryLookup = (input: unknown) => {
    if (!isCommandInput(input)) return false;
    const [, script, action, args = ""] =
      /^node +(\S+) +(search|show)(.+)$/u.exec(input.command) ?? [];
    if (script !== memoryCliPath && script !== `./${memoryCliPath}`) return false;
    return action === "show"
      ? /^(?: +[fnbr]\d+)+$/u.test(args)
      : /^(?: +(?:[\p{L}\p{N}\p{M}_.:/,-]+|"[\p{L}\p{N}\p{M}_.:/, -]+"|'[\p{L}\p{N}\p{M}_.:/, -]+'))+$/u.test(
          args,
        );
  };

  // Keep this in sync with the Home procedures in template.ts.
  const allowed = new Map<string, true | ((input: unknown) => boolean)>([
    ...Array.from(BOT_HOME_MCP_TOOLS, (name) => [`mcp__t3-code__${name}`, true] as const),
    [
      "Read",
      (input) => {
        if (!isFileInput(input)) return false;
        const file = path.resolve(workspace, input.file_path);
        return path.relative(ledger, file) === "" || isSkillFile(file);
      },
    ],
    [
      "Edit",
      (input) => isFileInput(input) && isSkillFile(path.resolve(workspace, input.file_path)),
    ],
    [
      "Write",
      (input) => {
        if (!isFileInput(input)) return false;
        const file = path.resolve(workspace, input.file_path);
        return isSkillFile(file) || isSkillInboxEntry(file);
      },
    ],
    ["Bash", allowMemoryLookup],
    ["PowerShell", allowMemoryLookup],
  ]);

  const checkTicket = (threadId: string, action: "stop" | "settle") =>
    canControlTicket(threadId, action).pipe(
      Effect.map((allowed) => (allowed ? null : HOME_TICKET_DENIAL)),
    );

  return (toolName: string, input: unknown): Effect.Effect<string | null, E> => {
    if (toolName === HOME_INTERRUPT_TOOL) {
      const stop = decodeHomeStop(input);
      return Option.isNone(stop)
        ? Effect.succeed(HOME_TICKET_DENIAL)
        : checkTicket(stop.value.threadId, "stop");
    }
    if (toolName === "mcp__t3-code__t3_thread_organize" && isSettleAction(input)) {
      return isThreadTarget(input) && !("environmentId" in input)
        ? checkTicket(input.threadId, "settle")
        : Effect.succeed(HOME_TICKET_DENIAL);
    }
    const rule = allowed.get(toolName);
    return Effect.succeed(rule === true || rule?.(input) === true ? null : HOME_TOOL_DENIAL);
  };
}

const REGISTRATION_WAIT = "30 seconds";

interface ClaudeHookInput {
  readonly hook_event_name: string;
  readonly prompt_id?: string | undefined;
  readonly agent_id?: string | undefined;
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
    openHomeRouting?: OpenHomeRouting,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly openHomeRouting: OpenHomeRouting;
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
  let current:
    | {
        guard: BotToolGuard;
        instructions: BotThreadInstructions | undefined;
        openHomeRouting: OpenHomeRouting | undefined;
      }
    | undefined;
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
    register: (guard, instructions, openHomeRouting) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const registration = { guard, instructions, openHomeRouting };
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
    openHomeRouting: Effect.fn("bot.openRegisteredHomeRouting")(function* (turn, runtime) {
      if (unguarded()) return null;
      const ready = yield* registered.await.pipe(Effect.timeoutOption(REGISTRATION_WAIT));
      if (Option.isSome(ready) && current !== undefined) {
        return yield* current.openHomeRouting?.(turn, runtime) ?? Effect.succeed(null);
      }
      return makeHomeRoutingTurn({
        turn,
        source: null,
        readDispatch: () => Effect.succeed(null),
        decideDirect: () => Effect.succeed({ kind: "unresolved" }),
      });
    }),
    threadInstructions: (threadId) =>
      Effect.suspend(() => current?.instructions?.(threadId) ?? Effect.succeed("")),
    checkToolCall: check,
    claudePreToolUse: (hookInput, thread) =>
      check({
        ...thread,
        toolName: typeof hookInput.tool_name === "string" ? hookInput.tool_name : "",
        toolInput: hookInput.tool_input,
      }).pipe(
        // PreToolUse can deny calls even in bypass mode. An empty result keeps T3's prompts.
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

export const claudeThread = Effect.fnUntraced(function* (
  guards: BotToolGuardRegistryShape,
  turn: { readonly threadId: string; readonly appThread: { readonly projectId: string } },
  runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>,
  homeRouting?: Pick<
    ReturnType<typeof makeClaudeHomeSession>,
    "preTool" | "denyTool" | "bindPrompt" | "bindLaunch"
  >,
) {
  const thread = {
    threadId: turn.threadId,
    projectId: turn.appThread.projectId,
    provider: "claudeAgent",
  };
  return {
    botThreadInstructions: yield* guards.threadInstructions(turn.threadId),
    clock: yield* Clock.Clock,
    ...(homeRouting
      ? { bindHomePrompt: homeRouting.bindPrompt, bindHomeLaunch: homeRouting.bindLaunch }
      : {}),
    onPreToolUse: (hookInput: ClaudeHookInput, toolUseId?: string) => {
      const bound = homeRouting?.preTool(hookInput, toolUseId);
      return runPromise(
        Effect.gen(function* () {
          const result = yield* guards.claudePreToolUse(hookInput, thread);
          if (result.hookSpecificOutput?.permissionDecision === "deny")
            homeRouting?.denyTool(hookInput, toolUseId);
          if (result.hookSpecificOutput || !bound) return result;
          return yield* bound;
        }),
      );
    },
  };
});

export function claudeSession(
  guards: BotToolGuardRegistryShape,
  runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>,
) {
  const routing = makeClaudeHomeSession(guards.openHomeRouting);
  return {
    ...routing,
    thread: (turn: Parameters<typeof claudeThread>[1]) =>
      claudeThread(guards, turn, runPromise, routing),
    replaceDraft(
      assistant: {
        emittedNativeItemIds: Set<string>;
        earlierFallbackText: string;
        fallbackText: string;
      },
      text: string,
    ) {
      assistant.emittedNativeItemIds.clear();
      assistant.earlierFallbackText = "";
      assistant.fallbackText = text;
    },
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
