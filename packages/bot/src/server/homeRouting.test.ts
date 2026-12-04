import { expect, it } from "@effect/vitest";
import {
  OrchestratorMcpClientRequestId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import { botDeliveryWakeDetail } from "../contracts.ts";
import { BotStore, openBotStore, prepareBotLaunch } from "./db.ts";
import {
  makeClaudeHomeSession,
  makeOpenHomeRouting,
  type HomeDirectDecision,
  type HomeRoutingTurn,
} from "./homeRouting.ts";
import type { BotHostHomeDispatch, BotHostHomeRoutingSource } from "./host.ts";

const isRequestKey = Schema.is(OrchestratorMcpClientRequestId);
const source: BotHostHomeRoutingSource = {
  messageId: "original",
  text: "Translate the greeting and find the capital.",
  hasAttachments: false,
  isDirectUser: true,
  senderThreadId: null,
  createdBy: "user",
  creationSource: "web",
  notification: null,
  scheduledTaskId: null,
  restartContinuationOfRunId: null,
  sourceMessageId: null,
};
const turn = {
  threadId: ThreadId.make("home"),
  runId: RunId.make("run"),
  message: { messageId: source.messageId },
};
const launch = "mcp__t3-code__t3_thread_launch";
const stop = {
  hook_event_name: "Stop",
  prompt_id: "test-prompt",
  last_assistant_message: "Unverified answer",
};

function proposed(message: string) {
  return { tool_name: launch, tool_input: { projectId: "work", message } };
}

const fixture = Effect.gen(function* () {
  const store = yield* openBotStore(":memory:");
  yield* store.upsertHome("main", { homeThreadId: turn.threadId, projectId: "bot" });
  const sources = new Map([[source.messageId, source]]);
  const workers = new Map<string, BotHostHomeDispatch>();
  const checks: string[] = [];
  const menus = new Map<string, string>();
  let verdict: Effect.Effect<HomeDirectDecision> = Effect.succeed({ kind: "dispatch" });
  const open = makeOpenHomeRouting(
    store,
    {
      readHomeRoutingSource: (home, id) =>
        Effect.succeed(home === turn.threadId ? (sources.get(id) ?? null) : null),
      readHomeDispatch: (id) => Effect.succeed(workers.get(id) ?? null),
    },
    (ids) => store.hasHomeDeliveryNotices(ids).pipe(Effect.orDie),
    (original) =>
      Effect.suspend(() => {
        checks.push(original.messageId);
        return verdict;
      }),
    (_homeId, original) => Effect.sync(() => menus.get(original.messageId) ?? null),
  );
  const route = yield* open(turn);
  if (!route || route === "notice") throw new Error("Expected a direct Home turn");
  const prepare = Effect.fnUntraced(function* (workerId: string, message: string) {
    const admitted = yield* route.preTool(proposed(message), `toolu-${workerId}`);
    const hook = admitted.hookSpecificOutput;
    if (
      !hook ||
      !("updatedInput" in hook) ||
      typeof hook.updatedInput.clientRequestId !== "string"
    ) {
      throw new Error("Expected the native launch to receive a bound request key");
    }
    const initial = yield* prepareBotLaunch(turn.threadId, workerId, "work", {
      message,
      clientRequestId: hook.updatedInput.clientRequestId,
    }).pipe(Effect.provideService(BotStore, store));
    const worker: BotHostHomeDispatch = {
      threadId: workerId,
      environmentId: "local",
      projectId: "work",
      senderThreadId: turn.threadId,
      firstMessageId: workerId,
      firstMessageText: initial.message ?? "",
      initialRunId: `run-${workerId}`,
      link: `[${workerId}](t3-thread://v2/local/${workerId})`,
      settledAt: null,
      snoozedUntil: null,
    };
    return worker;
  });
  return {
    store,
    route,
    open,
    prepare,
    workers,
    sources,
    checks,
    menus,
    decideWith: (next: Effect.Effect<HomeDirectDecision>) => {
      verdict = next;
    },
  };
});

function completedTool(route: HomeRoutingTurn, id: string) {
  route.hold({
    type: "turn_item.updated",
    turnItem: {
      type: "dynamic_tool",
      id: TurnItemId.make(`item-${id}`),
      threadId: turn.threadId,
      runId: turn.runId,
      nativeItemRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: `toolu-${id}`,
        strength: "strong",
      },
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      parentItemId: null,
      ordinal: 1,
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(0),
      status: "completed",
      toolName: launch,
      input: {},
    },
  });
}

it.effect("reports both committed workers when the second tool response is lost", () =>
  Effect.gen(function* () {
    const { workers, prepare, route, checks } = yield* fixture;
    const first = yield* prepare("translation", "Translate the greeting.");
    workers.set(first.threadId, first);
    completedTool(route, first.threadId);
    const second = yield* prepare("capital", "Find the capital.");
    workers.set(second.threadId, second);
    expect(yield* route.stop(stop.last_assistant_message)).toEqual({});
    const replay = yield* route.preTool(proposed("Find the capital."), "retry");
    expect(replay.hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
    expect(yield* route.finish("completed", "A fabricated result")).toEqual({
      text: [first.link, second.link].join("\n"),
    });
    expect(checks).toEqual([]);
  }),
);

it.effect("a second topic refused during a pending launch does not count as dispatched", () =>
  Effect.gen(function* () {
    const { workers, prepare, route } = yield* fixture;
    const first = yield* prepare("translation", "Translate the greeting.");
    workers.set(first.threadId, first);
    const other = yield* route.preTool(proposed("Find the capital."), "capital");
    expect(other).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    completedTool(route, first.threadId);
    expect(yield* route.finish("completed", "Both tasks dispatched")).toMatchObject({
      text: first.link,
      failure: { class: "validation_error", retryable: false },
    });
  }),
);

it.effect.each(["no tools", "read", "denied", "unknown"] as const)(
  "publishes only a native ticket menu after %s and never calls the verifier",
  (action) =>
    Effect.gen(function* () {
      const { route, checks, menus } = yield* fixture;
      menus.set(source.messageId, "Which ticket?\n1. First\n2. Second");
      if (action !== "no tools") {
        const tool = action === "read" ? "Read" : "mcp__t3-code__t3_thread_send";
        yield* route.preTool({ tool_name: tool, tool_input: {} }, "call");
        if (action === "denied") route.denyTool("call");
      }
      expect(yield* route.stop(stop.last_assistant_message)).toEqual({});
      const finished = yield* route.finish("completed", "Unverified user's draft");
      if (action === "unknown")
        expect(finished).toMatchObject({ text: "", failure: { retryable: false } });
      else expect(finished).toEqual({ text: menus.get(source.messageId) });
      expect(checks).toEqual([]);
    }),
);

it.effect("binds long native message IDs to valid, distinct MCP request keys", () =>
  Effect.gen(function* () {
    const { open, sources, store } = yield* fixture;
    const keys = [];
    for (const suffix of ["one", "two"]) {
      const id = `message:mcp:session:thread-send:${"x".repeat(250)}${suffix}`;
      sources.set(id, { ...source, messageId: id });
      const owner = yield* open({ ...turn, message: { messageId: id } });
      if (!owner || owner === "notice") throw new Error("Expected a direct Home turn");
      yield* owner.preTool(proposed("Translate this"), "toolu-1");
      const [row] = yield* store.homeDispatches.list(turn.threadId, id);
      expect(isRequestKey(row?.requestKey)).toBe(true);
      keys.push(row?.requestKey);
    }
    expect(keys[0]).not.toBe(keys[1]);
  }),
);

it.effect.each([
  ["only a reservation", null],
  ["another project", { projectId: "unrelated" }],
  ["a different sender", { senderThreadId: "another-home" }],
  ["a later message", { firstMessageId: "follow-up" }],
  ["a different first message", { firstMessageText: "Filled in by another request" }],
  ["missing initial run", { initialRunId: "" }],
] as const)("fails the turn when the worker evidence shows %s", ([, mismatch]) =>
  Effect.gen(function* () {
    const { workers, prepare, route } = yield* fixture;
    const worker = yield* prepare("translation", "Translate the greeting.");
    if (mismatch) workers.set(worker.threadId, { ...worker, ...mismatch });
    completedTool(route, worker.threadId);
    expect(yield* route.finish("completed", worker.link)).toMatchObject({
      text: "",
      failure: { class: "validation_error", retryable: false },
    });
  }),
);

it.effect("a recovery run reconciles the original message without starting another worker", () =>
  Effect.gen(function* () {
    const { open, sources, workers, prepare, store } = yield* fixture;
    const worker = yield* prepare("translation", "Translate the greeting.");
    workers.set(worker.threadId, worker);
    sources.set("recovery", {
      ...source,
      messageId: "recovery",
      isDirectUser: false,
      text: "Continue where you left off.",
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: turn.runId,
      sourceMessageId: source.messageId,
    });
    sources.set("later", { ...source, messageId: "later", text: "An unrelated request." });
    const recovered = makeClaudeHomeSession(open);
    yield* recovered.start({ ...turn, runId: "restored", message: { messageId: "recovery" } });
    expect(yield* recovered.stop(stop)).toEqual({});
    expect(
      yield* recovered.preTool(proposed("Translate the greeting."), "new-cli-tool-id"),
    ).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(yield* recovered.finish("completed")).toEqual({ text: worker.link });
    expect(yield* store.homeDispatches.list(turn.threadId, "recovery")).toHaveLength(0);
    expect(yield* store.homeDispatches.list(turn.threadId, source.messageId)).toHaveLength(1);
  }),
);

it.effect("a provider exit after native commit retains the worker link", () =>
  Effect.gen(function* () {
    const { workers, prepare, route } = yield* fixture;
    const worker = yield* prepare("translation", "Translate the greeting.");
    workers.set(worker.threadId, worker);
    expect(yield* route.finish("failed", undefined)).toEqual({ text: worker.link });
  }),
);

it.effect("corrects a direct answer at most once and preserves a user interruption", () =>
  Effect.gen(function* () {
    const { open, sources, checks } = yield* fixture;
    for (const status of ["completed", "interrupted"] as const) {
      const session = makeClaudeHomeSession(open);
      sources.set(status, { ...source, messageId: status });
      yield* session.start({ ...turn, message: { messageId: status } });
      session.bindPrompt(stop);
      expect(yield* session.stop({ ...stop, prompt_id: "earlier-prompt" })).toEqual({});
      expect(yield* session.stop({ ...stop, agent_id: "worker" })).toEqual({});
      expect(yield* session.stop(stop)).toMatchObject({ decision: "block" });
      expect(yield* session.stop(stop)).toEqual({});
      const outcome = yield* session.finish(status, {
        subtype: "success",
        result: "Unverified answer",
      });
      if (status === "completed") {
        expect(outcome).toMatchObject({ text: "", failure: { retryable: false } });
      } else {
        expect(outcome).toEqual({ text: "" });
      }
    }
    expect(checks).toEqual(["completed", "interrupted"]);
  }),
);

it.effect(
  "shares one pending verification between Stop and the final snapshot for the original user message",
  () =>
    Effect.gen(function* () {
      const { route, open, checks, decideWith } = yield* fixture;
      const started = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<HomeDirectDecision>();
      decideWith(Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answer))));
      const stopped = yield* Effect.forkChild(route.stop("Earlier draft"));
      yield* Deferred.await(started);
      const final = yield* Effect.forkChild(route.finish("completed", "Later draft"));
      yield* Deferred.succeed(answer, { kind: "reply", text: "Merci !" });
      expect(yield* Fiber.join(stopped)).toEqual({});
      expect(yield* Fiber.join(final)).toEqual({ text: "Merci !" });
      const replay = yield* open(turn);
      if (!replay || replay === "notice") throw new Error("Expected a direct Home turn");
      expect(yield* replay.finish("completed", "Still a task answer")).toMatchObject({
        failure: { retryable: false },
      });
      expect(checks).toEqual([source.messageId]);
    }),
);

it.effect(
  "cancels a pending verifier with the native Stop and cannot reuse its draft as success",
  () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { route, checks, decideWith } = yield* fixture;
      const started = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      decideWith(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(closed, undefined)),
        ),
      );
      const stopped = yield* Effect.forkChild(route.stop("Premature answer", controller.signal));
      yield* Deferred.await(started);
      controller.abort();
      expect(yield* Fiber.join(stopped)).toEqual({});
      yield* Deferred.await(closed);
      expect(yield* route.finish("completed", "Premature answer")).toMatchObject({
        text: "",
        failure: { retryable: false },
      });
      expect(checks).toEqual([source.messageId]);
    });
  },
);

it.effect(
  "only a trusted delivery wake can report its result while concurrent Home messages wait",
  () =>
    Effect.gen(function* () {
      const { open, sources, store } = yield* fixture;
      yield* store.queueHomeNotice({
        id: "bot:receipt:worker-run",
        threadId: "worker",
        kind: "delivery",
        title: "Translation",
        text: "Result",
        outcome: "completed",
        availableAt: 0,
      });
      yield* store.finishHomeNotices(["bot:receipt:worker-run"]);
      const detail = botDeliveryWakeDetail(["bot:receipt:worker-run"]);
      const notice = {
        ...source,
        messageId: "receipt",
        isDirectUser: false,
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "background_task" }, outcome: "completed", detail },
      } satisfies BotHostHomeRoutingSource;
      sources.set("receipt", notice);
      sources.set("mismatched", notice);
      sources.set("imitation", { ...source, messageId: "imitation", text: detail });
      sources.set("unknown", {
        ...notice,
        messageId: "unknown",
        notification: {
          ...notice.notification,
          detail: botDeliveryWakeDetail(["bot:receipt:unknown"]),
        },
      });
      const session = makeClaudeHomeSession(open);
      for (const id of ["receipt", "mismatched", "imitation", "unknown"]) {
        yield* session.start({ ...turn, message: { messageId: id } });
        expect(session.separateSteer()).toBe(true);
        const outcome = yield* session.finish("completed", {
          subtype: "success",
          result: "Result",
        });
        if (id === "receipt") expect(outcome).toBeNull();
        else expect(outcome).toMatchObject({ text: "", failure: { retryable: false } });
      }
    }),
);
