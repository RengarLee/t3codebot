import {
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import { BotStore, BotStoreError, openBotStore } from "./db.ts";
import { dispatchHomeMessage, readHomeHandoffRun, sendHomeWake } from "./homeContext.ts";
import type {
  BotHostHomeContext,
  BotHostOrchestrationShape,
  BotHostThreadMessage,
} from "./host.ts";
import { makeBotProviderTurn } from "./providerTurn.ts";

const command = {
  threadId: ThreadId.make("home"),
  messageId: MessageId.make("ask"),
  commandId: CommandId.make("send-ask"),
};
const human = { id: command.messageId, createdBy: "user", creationSource: "web" } as const;
const run = {
  id: RunId.make("turn"),
  threadId: command.threadId,
  userMessageId: command.messageId,
  freshContext: true,
};
const providerInstanceId = ProviderInstanceId.make("replay");
const now = DateTime.makeUnsafe("2026-11-12T12:00:00Z");
const created = {
  commandId: command.commandId,
  sequence: 1,
  event: {
    type: "run.created",
    id: EventId.make("event"),
    threadId: run.threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      ...run,
      ordinal: 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "multi-turn" },
      providerThreadId: null,
      rootNodeId: null,
      activeAttemptId: null,
      status: "starting",
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  },
} satisfies OrchestrationV2StoredEvent;
const receipt = (fresh: boolean) => Effect.succeed({ fresh, storedEvents: [created] });
const previous: BotHostThreadMessage = {
  id: "earlier",
  role: "user",
  createdBy: "user",
  text: "Quelle heure est-il ?",
};
const midday = DateTime.makeZonedUnsafe("2026-11-12T12:00:00Z", {
  timeZone: DateTime.zoneMakeLocal(),
  adjustForTimeZone: true,
});
const midpoint = DateTime.toEpochMillis(midday);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const quiet: BotHostHomeContext = {
  lastActiveAt: iso(midpoint - 1000),
  turns: 1,
  usage: { usedTokens: 10, maxTokens: 200_000 },
};
const host = {
  readHomeContext: () => Effect.succeed(quiet),
  readThreadMessages: () => Effect.succeed([previous]),
  isThreadBusy: () => Effect.succeed(false),
  withHomeLock: (_id, effect) => effect,
} satisfies Pick<
  BotHostOrchestrationShape,
  "readHomeContext" | "readThreadMessages" | "isThreadBusy" | "withHomeLock"
>;
const bind = (store: BotStore["Service"], threadId = "home") =>
  store.upsertHome(threadId, { homeThreadId: threadId, projectId: "project" });

describe("Home direct context", () => {
  it.effect.each(["received", "lost"])(
    "retains the last unsent input when its acknowledgement was %s and later candidates never run",
    (acknowledgement) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(midpoint);
        const store = yield* openBotStore(":memory:");
        yield* bind(store);
        const readCreated = ({ commandId }: { commandId: CommandId }) =>
          commandId === command.commandId ? Stream.make(created) : Stream.empty;
        const boundary = {
          ...host,
          readHomeContext: () => Effect.succeed({ ...quiet, turns: 24, usage: null }),
          readExecutedHomeHandoff: (candidate) =>
            Effect.gen(function* () {
              const id = candidate.runId ?? (yield* readHomeHandoffRun(readCreated, candidate));
              return id === run.id ? id : null;
            }),
        } satisfies typeof host & Pick<BotHostOrchestrationShape, "readExecutedHomeHandoff">;
        const key = (name: string) => ({
          threadId: command.threadId,
          messageId: MessageId.make(name),
          commandId: CommandId.make(name),
        });
        const reject = (name: string) =>
          dispatchHomeMessage(boundary, store, key(name), Effect.succeed(false), () =>
            Effect.fail("before commit"),
          ).pipe(Effect.result);
        if (acknowledgement === "received") yield* reject("earlier-orphan");
        yield* dispatchHomeMessage(boundary, store, command, Effect.succeed(false), (fresh) =>
          acknowledgement === "lost" ? Effect.fail("after commit") : receipt(fresh),
        ).pipe(Effect.result);
        yield* reject("refused");
        const queued = key("queued-then-cancelled");
        const queuedRun = RunId.make("never-started");
        yield* dispatchHomeMessage(boundary, store, queued, Effect.succeed(false), () =>
          Effect.succeed({
            storedEvents: [
              {
                ...created,
                commandId: queued.commandId,
                event: {
                  ...created.event,
                  runId: queuedRun,
                  payload: {
                    ...created.event.payload,
                    id: queuedRun,
                    userMessageId: queued.messageId,
                    status: "queued" as const,
                  },
                },
              },
            ],
          }),
        );
        yield* reject("last-refused");
        const provider = yield* makeBotProviderTurn(() => Stream.empty).pipe(
          Effect.provideService(BotStore, store),
        );
        expect(yield* provider.handoff(run, human)).toContain(previous.text);
        expect(
          (yield* store.homeHandoffKeys(command.threadId)).map((row) => row.messageId).sort(),
        ).toEqual(["ask", "last-refused"]);
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "before idle", gap: 299_999, resets: false },
    { name: "at idle", gap: 300_000, resets: true },
    { name: "one second across local midnight", midnight: true, resets: true },
    { name: "one second on the same day", resets: false },
    { name: "below half", used: 99_999, max: 200_000, resets: false },
    { name: "half", used: 100_000, max: 200_000, resets: true },
    { name: "below cap", used: 119_999, max: 1_000_000, resets: false },
    { name: "cap", used: 120_000, max: 1_000_000, resets: true },
    { name: "23 turns without usage", turns: 23, resets: false },
    { name: "24 turns without usage", turns: 24, resets: true },
  ])("$name", ({ midnight, gap, used, max, turns, resets }) =>
    Effect.gen(function* () {
      const now = midnight ? DateTime.toEpochMillis(DateTime.startOf(midday, "day")) : midpoint;
      yield* TestClock.setTime(now);
      const store = yield* openBotStore(":memory:");
      yield* bind(store);
      const context = {
        lastActiveAt: iso(now - (gap ?? 1000)),
        turns: turns ?? 1,
        usage: turns === undefined ? { usedTokens: used ?? 10, maxTokens: max ?? 200_000 } : null,
      };
      const boundary = {
        ...host,
        readHomeContext: () => Effect.succeed(context),
        readThreadMessages: () =>
          resets ? Effect.succeed([previous]) : Effect.die("unnecessary transcript read"),
      };
      expect(
        (yield* dispatchHomeMessage(boundary, store, command, Effect.succeed(false), receipt))
          .fresh,
      ).toBe(resets);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_BOT_HOME_IDLE_MINUTES: "5" } }),
        ),
      ),
    ),
  );

  it.effect.each(["direct", "wake"] as const)(
    "shares the %s sender's boundary until its command commits",
    (first) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(midpoint);
        const store = yield* openBotStore(":memory:");
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const busy = new Set<string>();
        const semaphores = new Map<string, Semaphore.Semaphore>();
        for (const id of ["home", "other"]) {
          yield* bind(store, id);
          semaphores.set(id, yield* Semaphore.make(1));
        }
        const committed: Array<{ id: string; fresh: boolean }> = [];
        const commit = (threadId: string, id: string, fresh: boolean) =>
          Effect.gen(function* () {
            if (threadId === "home" && id === first) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            busy.add(threadId);
            committed.push({ id, fresh });
            return { threadId, messageId: id, sequence: committed.length, storedEvents: [] };
          });
        const orchestration = {
          ...host,
          withHomeLock: (id, effect) => semaphores.get(id)!.withPermit(effect),
          readHomeContext: (id) =>
            Effect.succeed(busy.has(id) ? null : { ...quiet, turns: 24, usage: null }),
          isThreadBusy: (id) => Effect.succeed(busy.has(id)),
          sendMessage: (input) => commit(input.threadId, "wake", input.freshContext === true),
        } satisfies Pick<
          BotHostOrchestrationShape,
          "readHomeContext" | "withHomeLock" | "isThreadBusy" | "readThreadMessages" | "sendMessage"
        >;
        const send = (threadId: string, id: string) =>
          dispatchHomeMessage(
            orchestration,
            store,
            { ...command, threadId, messageId: id },
            Effect.succeed(false),
            (fresh) => commit(threadId, id, fresh),
          );
        const direct = send("home", "direct");
        const wake = sendHomeWake(orchestration, { threadId: "home", text: "job done" });
        const earlier = yield* (first === "direct" ? direct : wake).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const later = yield* (first === "direct" ? wake : direct).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* send("other", "other");
        expect(committed).toEqual([{ id: "other", fresh: true }]);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(earlier);
        yield* Fiber.join(later);
        expect(committed.slice(1)).toEqual([
          { id: first, fresh: true },
          { id: first === "direct" ? "wake" : "direct", fresh: false },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers a staged send after restart and replays its receipt without replacing its handoff",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(midpoint);
        const fs = yield* FileSystem.FileSystem;
        const dbPath = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "bots.sqlite");
        const afterIdle = {
          ...host,
          readHomeContext: () => Effect.succeed({ ...quiet, turns: 24, usage: null }),
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* openBotStore(dbPath);
            yield* bind(store);
            const beforeCommit = yield* dispatchHomeMessage(
              afterIdle,
              store,
              command,
              Effect.succeed(false),
              () => Effect.fail("disconnected"),
            ).pipe(Effect.result);
            expect(beforeCommit._tag).toBe("Failure");
          }),
        );
        const reopened = yield* openBotStore(dbPath);
        const provider = yield* makeBotProviderTurn(() => Stream.empty).pipe(
          Effect.provideService(BotStore, reopened),
        );
        expect(yield* provider.handoff(run, human)).toBe("");
        const committedBeforeBinding = yield* makeBotProviderTurn(({ commandId }) =>
          commandId === command.commandId ? Stream.make(created) : Stream.empty,
        ).pipe(Effect.provideService(BotStore, reopened));
        expect(yield* committedBeforeBinding.handoff(run, human)).toContain(previous.text);
        expect(
          yield* committedBeforeBinding.handoff({ ...run, id: RunId.make("manual-fresh") }, human),
        ).toBe("");
        expect(
          (yield* dispatchHomeMessage(afterIdle, reopened, command, Effect.succeed(false), receipt))
            .fresh,
        ).toBe(true);
        const actual = yield* provider.handoff(run, human);
        expect(actual).toContain(previous.text);
        const noHistory = {
          ...afterIdle,
          readHomeContext: () => Effect.die("receipt must be replayed"),
        };
        expect(
          (yield* dispatchHomeMessage(noHistory, reopened, command, Effect.succeed(true), receipt))
            .fresh,
        ).toBe(false);
        expect(yield* provider.handoff(run, human)).toBe(actual);
        expect(
          (yield* dispatchHomeMessage(afterIdle, reopened, command, Effect.succeed(false), receipt))
            .fresh,
        ).toBe(false);
        expect(yield* provider.handoff(run, human)).toBe(actual);
        expect(yield* provider.handoff({ ...run, id: RunId.make("manual-fresh") }, human)).toBe("");
        expect(yield* provider.handoff({ ...run, freshContext: false }, human)).toBe("");
        const last = { ...command, messageId: MessageId.make("next"), commandId: "next-send" };
        const broken = {
          ...reopened,
          stageHomeHandoff: () =>
            Effect.fail(new BotStoreError({ operation: "stageHomeHandoff", detail: "disk full" })),
        };
        expect(
          (yield* dispatchHomeMessage(afterIdle, broken, last, Effect.succeed(false), receipt))
            .fresh,
        ).toBe(false);
        expect(
          yield* provider.handoff(
            { ...run, userMessageId: last.messageId },
            { ...human, id: last.messageId },
          ),
        ).toBe("");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  );
});
