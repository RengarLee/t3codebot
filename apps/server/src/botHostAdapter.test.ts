import {
  AuthSessionId,
  ChatAttachmentId,
  ClaudeSettings,
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  withMessageSenderNote,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { BotStore, openBotStore } from "@t3tools/bot/server/db";
import { BotServerHost } from "@t3tools/bot/server/host";
import { sendHomeWake } from "@t3tools/bot/server/homeContext";
import type {
  ProviderAdapterV2,
  ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { ServerAuthMissingCredentialError } from "./auth/EnvironmentAuth.ts";
import { BOT_SILENCE_STOP_REASON } from "@t3tools/bot/contracts";
import {
  BotToolGuardRegistry,
  makeBotToolGuardRegistry,
  makeHomeRoutingTurn,
} from "@t3tools/bot/server/banGuard";
import {
  claudeMcpQueryOverrides,
  ClaudeProviderCapabilitiesV2,
  makeClaudeQueryOptions,
} from "./orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { OrchestrationEffectWorkerV2 } from "./orchestration-v2/EffectWorker.ts";
import { EventSinkV2 } from "./orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "./orchestration-v2/Orchestrator.ts";
import { layerFromAdapters } from "./orchestration-v2/ProviderAdapterRegistry.ts";
import { layerWithRegistry } from "./orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  ThreadManagementService,
  layer as layerThreadManagement,
} from "./orchestration-v2/ThreadManagementService.ts";
import * as Receipts from "./orchestration-v2/CommandReceiptStore.ts";
import * as Projections from "./orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "./orchestration-v2/ProjectStore.ts";
import { ThreadLaunchService } from "./orchestration-v2/ThreadLaunchService.ts";
import { EnvironmentAuth } from "./auth/EnvironmentAuth.ts";
import { SessionStore } from "./auth/SessionStore.ts";
import { ProjectService } from "./project/ProjectService.ts";
import { ProviderRegistry } from "./provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "./scheduledTasks/ScheduledTaskService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerConfig from "./config.ts";
import { createPendingAttachmentId } from "./attachmentStore.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ServerSettings from "./serverSettings.ts";
import { ClaudeOrchestratorReplayHarness } from "./orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  layerBotServerHostLive,
  layerHomeThreadManagement,
  makeBotRequestAuthorizer,
  makeGenerateHomeVerification,
  makeReadActivityDayEvidence,
  makeReadHomeBanEvidence,
  makeReadHomeDispatch,
  makeReadHomeRoutingSource,
  mapDomainEvent,
  readHomeChoiceTurn,
  readBotSessionRows,
  readDeliveryMemoryContext,
  readRunStopSource,
  readRunUsage,
  readSilentRunCandidates,
  toHostThreadMessages,
} from "./botHostAdapter.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

describe("Home verification on its selected Claude instance", () => {
  const input = {
    instructions: "Classify this message.",
    prompt: '{"message":"Hello","draft":"Hello!"}',
    runtime: {
      model: "custom-home-model",
      binaryPath: "/instances/work/claude",
      cwd: "/work/home",
      environment: { CLAUDE_CONFIG_DIR: "/accounts/work", CLAUDE_CODE_MAX_RETRIES: "9" },
      settings: {
        env: { ANTHROPIC_AUTH_TOKEN: "mock-instance-token" },
        hooks: { SessionStart: [] },
      },
    },
  };
  const success = {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    stop_reason: "end_turn",
    permission_denials: [],
    result: '{"kind":"dispatch"}',
  };
  type StartQuery = NonNullable<Parameters<typeof makeGenerateHomeVerification>[1]>;

  it.effect("uses the same binary, model and private settings with a single tool-free prompt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const opened = Promise.withResolvers<string>();
      const finish = Promise.withResolvers<void>();
      const query = vi.fn<StartQuery>(({ options }) => ({
        async *[Symbol.asyncIterator]() {
          opened.resolve(String(options?.settings));
          await finish.promise;
          yield success;
        },
        close() {
          finish.resolve();
        },
      }));
      const fiber = yield* makeGenerateHomeVerification(fs, query)(input).pipe(Effect.forkChild);
      const settingsPath = yield* Effect.promise(() => opened.promise);
      const [{ prompt, options }] = query.mock.calls[0]!;
      expect(prompt).toBe(input.prompt);
      expect(options).toMatchObject({
        model: input.runtime.model,
        cwd: input.runtime.cwd,
        pathToClaudeCodeExecutable: input.runtime.binaryPath,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        persistSession: false,
        maxTurns: 1,
        permissionMode: "dontAsk",
        env: { CLAUDE_CONFIG_DIR: "/accounts/work", CLAUDE_CODE_MAX_RETRIES: "0" },
        extraArgs: { "safe-mode": null },
      });
      const settings = JSON.parse(yield* fs.readFileString(settingsPath));
      expect(settings).toMatchObject({
        disableAllHooks: true,
        env: { ANTHROPIC_AUTH_TOKEN: "mock-instance-token" },
      });
      expect(settings).not.toHaveProperty("hooks");
      finish.resolve();
      expect(yield* Fiber.join(fiber)).toBe(success.result);
      expect(query).toHaveBeenCalledTimes(1);
      expect(yield* fs.exists(settingsPath)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(
    [
      [{ ...success, is_error: true }],
      [{ ...success, stop_reason: "max_tokens" }],
      [{ ...success, num_turns: 2 }],
      [{ type: "system", subtype: "model_refusal_fallback" }, success],
      [{ type: "system", subtype: "api_retry" }, success],
      [{ ...success, terminal_reason: "aborted_streaming" }],
      [success, { type: "result", subtype: "error_during_execution" }],
      [],
    ].map((frames) => ({ frames })),
  )("fails on incomplete or ambiguous results without retrying", ({ frames }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const query = vi.fn<StartQuery>(() => ({
        async *[Symbol.asyncIterator]() {
          yield* frames;
        },
        close() {},
      }));
      expect((yield* Effect.flip(makeGenerateHomeVerification(fs, query)(input)))._tag).toBe(
        "BotHostError",
      );
      expect(query).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("interrupting the turn aborts the verifier and closes the query", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const started = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      const close = vi.fn(() => stopped.resolve());
      const query: StartQuery = () => ({
        async *[Symbol.asyncIterator]() {
          started.resolve();
          await stopped.promise;
          yield success;
        },
        close,
      });
      const fiber = yield* makeGenerateHomeVerification(fs, query)(input).pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(fiber);
      yield* Effect.promise(() => stopped.promise);
      expect(close).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const message = (fields: Record<string, unknown>) =>
  ({
    streaming: false,
    createdAt: DateTime.makeUnsafe(0),
    ...fields,
  }) as unknown as OrchestrationV2ConversationMessage;

function makeHomeDispatchFixture(name: "codex" | "claudeAgent") {
  const driver = ProviderDriverKind.make(name);
  const instanceId = ProviderInstanceId.make(name);
  const capabilities =
    name === "codex" ? CodexProviderCapabilitiesV2 : ClaudeProviderCapabilitiesV2;
  const requests: ProviderAdapterV2TurnInput[] = [];
  let nativeThreads = 0;
  const adapter: ProviderAdapterV2["Service"] = {
    driver,
    instanceId,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: ({ providerSessionId, runtimePolicy }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          driver,
          instanceId,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver,
            providerInstanceId: instanceId,
            capabilities,
            status: "ready",
            createdAt: now,
            updatedAt: now,
            cwd: runtimePolicy.cwd ?? "",
            model: "test",
            lastError: null,
          },
          events: Stream.never,
          ensureThread: ({ existingProviderThread }) =>
            Effect.succeed({
              ...existingProviderThread!,
              nativeThreadRef: {
                driver,
                nativeId: `native-${++nativeThreads}`,
                strength: "strong",
              },
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (request) =>
            Effect.sync(() => {
              requests.push(request);
            }),
          steerTurn: () => Effect.die("unexpected steer"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unexpected request"),
          readThreadSnapshot: () => Effect.die("unexpected snapshot"),
          forkThread: () => Effect.die("unexpected fork"),
          rollbackThread: () => Effect.die("unexpected rollback"),
        };
      }),
  };
  const layer = layerHomeThreadManagement.pipe(
    Layer.provideMerge(layerBotServerHostLive),
    Layer.provide(layerThreadManagement),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("home-test")),
        }),
        Layer.mock(EnvironmentAuth)({}),
        Layer.mock(SessionStore)({
          cookieName: "home-test",
          legacyCookieName: undefined,
        }),
        Layer.mock(ScheduledTaskService)({}),
        Layer.mock(ProviderRegistry)({}),
        Layer.mock(ThreadLaunchService)({}),
        Layer.mock(ProjectService)({}),
        Layer.mock(ProjectStoreV2)({}),
        Projections.layer,
        Receipts.layer,
      ),
    ),
    Layer.provideMerge(
      layerWithRegistry({ name: `home-direct-${name}` }, layerFromAdapters([adapter]), {
        runEffectWorker: false,
      }),
    ),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(Layer.effect(BotStore, openBotStore(":memory:"))),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "home-direct-" }),
        DocumentText.layer,
        ServerSettings.layerTest(),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return { instanceId, requests, layer };
}

describe("bot host adapter", () => {
  it.effect.each(["claudeAgent", "codex"] as const)(
    "direct Home dispatch starts a fresh %s conversation with the original message and provider-only history",
    (name) => {
      const { instanceId, requests, layer } = makeHomeDispatchFixture(name);
      return Effect.gen(function* () {
        const store = yield* BotStore;
        const projectId = ProjectId.make("bot-project");
        const threadId = ThreadId.make("bound-home");
        yield* store.upsertHome("fixture-bot", { homeThreadId: threadId, projectId });
        const orchestrator = yield* OrchestratorV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        const sink = yield* EventSinkV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: "A renamed Home",
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          modelSelection: { instanceId, model: "test" },
        });
        const intake = (command: OrchestrationV2Command) =>
          ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
        const before = {
          type: "message.dispatch",
          threadId,
          commandId: CommandId.make("first-send"),
          messageId: MessageId.make("first-words"),
          createdBy: "user",
          creationSource: "web",
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          attachments: [],
          text: "Bonjour, gardez mes mots.",
        } as const;
        yield* intake(before);
        yield* worker.drain();
        expect(requests).toHaveLength(1);
        const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const complete = (run: OrchestrationV2Run) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  type: "run.updated",
                  id: EventId.make(`${run.id}-completed`),
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "completed", completedAt: now },
                },
              ],
            });
          });
        yield* complete(first);
        yield* TestClock.adjust("31 minutes");
        const overrides = [
          { createdBy: "agent", creationSource: "mcp", senderThreadId: ThreadId.make("agent") },
          { scheduledTaskId: ScheduledTaskId.make("daily") },
          { guestMessageId: GuestMessageId.make("guest") },
          { freshContext: true },
          { text: "/compact" },
          { text: "$review this change" },
          { manualContinuationOfRunId: first.id },
          { dispatchMode: { type: "steer_active", targetRunId: first.id } },
          { threadId: ThreadId.make("unbound-work-thread") },
        ] as const;
        const excluded = overrides.map((fields, index) => ({
          ...before,
          commandId: CommandId.make(`other-${index}`),
          messageId: MessageId.make(`other-${index}`),
          ...fields,
        }));
        const forwarded: OrchestrationV2ServerCommand[] = [];
        yield* Effect.forEach(excluded, (command) =>
          ThreadManagementService.use((threads) => threads.dispatch(command)),
        ).pipe(
          Effect.provide(
            Layer.fresh(layerHomeThreadManagement).pipe(
              Layer.provide(
                Layer.mock(ThreadManagementService)({
                  dispatch: (command) =>
                    Effect.sync(() => {
                      forwarded.push(command);
                      return { sequence: 0, storedEvents: [] };
                    }),
                  hasReceipt: () => Effect.succeed(false),
                }),
              ),
            ),
          ),
        );
        expect(forwarded).toEqual(excluded);
        const record = {
          version: 1,
          contextId: ComposerContextId.make("terminal-result"),
          kind: "terminal",
          label: "Terminal",
          terminalId: "main",
          terminalLabel: "Terminal",
          lineStart: 1,
          lineEnd: 1,
          text: "check completed",
        } as const;
        const uploadId = ChatAttachmentId.make(createPendingAttachmentId());
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        yield* (yield* FileSystem.FileSystem).writeFile(
          path.join(attachmentsDir, `${uploadId}.png`),
          new Uint8Array([1, 2, 3]),
        );
        const after = {
          ...before,
          commandId: CommandId.make("direct-send"),
          messageId: MessageId.make("direct-words"),
          creationSource: name === "codex" ? "mobile" : "web",
          text: `What did I say? ${formatComposerContextReference(record)}`,
          context: { version: 1, records: [record] },
          attachments: [
            {
              id: uploadId,
              type: "image",
              name: "note.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        } as const;
        const atCommit = yield* Deferred.make<void>();
        const releaseCommit = yield* Deferred.make<void>();
        const commit = orchestrator.dispatch;
        const capture = vi.spyOn(orchestrator, "dispatch").mockImplementationOnce((command) =>
          Deferred.succeed(atCommit, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCommit)),
            Effect.andThen(() => commit(command)),
          ),
        );
        const direct = yield* intake(after).pipe(Effect.forkScoped);
        yield* Deferred.await(atCommit);
        const { orchestration } = yield* BotServerHost;
        const wake = yield* sendHomeWake(orchestration!, {
          threadId,
          clientRequestId: "task-completed",
          text: "Your open ticket is ready.",
          notification: { summary: "Task completed", outcome: "completed" },
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(releaseCommit, undefined);
        const accepted = yield* Fiber.join(direct);
        const receipt = yield* Fiber.join(wake);
        capture.mockRestore();
        const acceptedMessage = accepted.storedEvents.find(
          ({ event }) => event.type === "message.updated" && event.payload.id === after.messageId,
        );
        expect(acceptedMessage?.commandId).toBe(after.commandId);
        const claimed =
          acceptedMessage?.event.type === "message.updated"
            ? acceptedMessage.event.payload.attachments
            : [];
        expect(claimed).toMatchObject([
          { name: "note.png", type: "image", mimeType: "image/png", sizeBytes: 3 },
        ]);
        expect(claimed[0]?.id).not.toBe(uploadId);
        expect((yield* intake(after)).replayed).toBe(true);
        yield* worker.drain();
        expect(requests).toHaveLength(2);
        const [oldTurn, newTurn] = requests as [
          ProviderAdapterV2TurnInput,
          ProviderAdapterV2TurnInput,
        ];
        expect(newTurn.threadId).toBe(threadId);
        expect(newTurn.providerThread.id).not.toBe(oldTurn.providerThread.id);
        expect(newTurn.providerThread.nativeThreadRef?.nativeId).toBe("native-2");
        if (name === "claudeAgent")
          expect(newTurn.providerThread.providerSessionId).not.toBe(
            oldTurn.providerThread.providerSessionId,
          );
        expect(newTurn.message).toMatchObject({
          messageId: after.messageId,
          createdBy: after.createdBy,
          creationSource: after.creationSource,
          attachments: claimed,
        });
        expect(newTurn.inlineContextLength).toBeGreaterThan(0);
        expect(newTurn.message.text.slice(0, newTurn.inlineContextLength)).toContain(
          JSON.stringify({ role: "user", text: before.text }),
        );
        expect(newTurn.message.text.slice(newTurn.inlineContextLength)).toContain(
          "What did I say?",
        );
        expect(newTurn.message.text).toContain(record.text);
        const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
        expect(runs.filter((run) => run.freshContext).map((run) => run.userMessageId)).toEqual([
          after.messageId,
        ]);
        expect(runs.map((run) => run.userMessageId)).toEqual([
          before.messageId,
          after.messageId,
          receipt.messageId,
        ]);
        expect(messages.filter(({ id }) => id === after.messageId)).toMatchObject([
          {
            id: after.messageId,
            text: after.text,
            attachments: claimed,
            context: after.context,
            createdBy: after.createdBy,
            creationSource: after.creationSource,
          },
        ]);
        yield* complete(runs[1]!);
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        expect(requests.map((turn) => turn.message.messageId)).toEqual([
          before.messageId,
          after.messageId,
          receipt.messageId,
        ]);
        expect(requests[2]!.providerThread.id).toBe(newTurn.providerThread.id);
        expect(requests[2]!.message.text).toContain("Your open ticket is ready.");
        yield* complete((yield* orchestrator.getThreadProjection(threadId)).runs[2]!);
        yield* TestClock.adjust("31 minutes");
        const manual = {
          ...before,
          commandId: CommandId.make("manual-clear"),
          messageId: MessageId.make("clean-turn"),
          text: "Start with an empty conversation.",
          freshContext: true,
        };
        yield* intake(manual);
        yield* worker.drain();
        expect(requests).toHaveLength(4);
        expect(requests[3]!.providerThread.id).not.toBe(newTurn.providerThread.id);
        expect(requests[3]!.message.text).toBe(manual.text);
      }).pipe(Effect.provide(layer));
    },
  );
  it("loads the scoped T3 tool list before the first Bot Home prompt", () => {
    const input = {
      mcpSession: {
        environmentId: EnvironmentId.make("env"),
        threadId: ThreadId.make("home"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      },
      readOnlySandbox: false,
    };
    const work = claudeMcpQueryOverrides(input);
    const homeInput = { ...input, botHome: true };
    const home = claudeMcpQueryOverrides(homeInput);
    expect(home.mcpServers?.["t3-code"]).toEqual({
      ...work.mcpServers?.["t3-code"],
      alwaysLoad: true,
      headers: { Authorization: "Bearer token", "t3-tool-exposure": "bot-home" },
    });
    expect(work.mcpServers?.["t3-code"]).toMatchObject({
      headers: { Authorization: "Bearer token" },
    });
    expect(work.mcpServers?.["t3-code"]).not.toHaveProperty("alwaysLoad");
    expect(work.mcpServers?.["t3-code"]).not.toHaveProperty("headers.t3-tool-exposure");

    const query = {
      modelSelection: { instanceId: input.mcpSession.providerInstanceId, model: "test-model" },
      nativeThreadId: "native-thread",
      resume: false,
      cwd: null,
      settings: decodeClaudeSettings({
        launchArgs: "--tools Read,ToolSearch --mcp-config fixture.json",
      }),
    };
    const homeQuery = makeClaudeQueryOptions({ ...query, ...home, botThreadInstructions: "Home" });
    expect(homeQuery).toHaveProperty("strictMcpConfig", true);
    expect(homeQuery.extraArgs).not.toHaveProperty("tools");
    expect(homeQuery.extraArgs).not.toHaveProperty("mcp-config");

    const workQuery = makeClaudeQueryOptions({ ...query, ...work });
    expect(workQuery).not.toHaveProperty("strictMcpConfig");
    expect(workQuery.extraArgs).toMatchObject({
      tools: "Read,ToolSearch",
      "mcp-config": "fixture.json",
    });
  });

  it.effect("reads the run's recorded input and approval windows from both request links", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const startAt = "2026-12-03T00:00:00.000Z";
      const endAt = "2026-12-04T00:00:00.000Z";
      const middle = "2026-12-03T12:00:00.000Z";
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('child','bot','Child','replay','auto','default',${startAt},${endAt},'{"lineage":{"parentThreadId":"parent"}}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES ('run','child',1,'replay','running',${startAt},'{}')`;
      const saveRequest = (id: string, kind: string, start: string, end: string | null) =>
        sql`INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id,thread_id,node_id,kind,status,created_at,resolved_at,payload_json)
          VALUES (${id},'child',${id},${kind},${end ? "resolved" : "pending"},${start},${end},'{}')`;
      yield* saveRequest("input", "user_input", middle, null);
      yield* saveRequest("approval", "command", startAt, middle);
      yield* saveRequest("earlier", "command", startAt, startAt);
      yield* saveRequest("other-round", "user_input", middle, null);
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id,thread_id,run_id,root_node_id,kind,status,runtime_request_id,payload_json)
        VALUES ('approval','child','run','root','approval_request','completed','approval','{}'),
               ('earlier','child','run','root','approval_request','completed','earlier','{}'),
               ('input','child','run','root','user_input_request','waiting',NULL,'{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
        VALUES ('input-card','child','run',1,'user_input_request','waiting',${middle},'{"requestId":"input"}'),
               ('other-card','child','another',2,'user_input_request','waiting',${middle},'{"requestId":"other-round"}')`;
      expect(yield* makeReadActivityDayEvidence(sql)({ runIds: ["run"], startAt, endAt })).toEqual([
        {
          runId: "run",
          parentThreadId: "parent",
          workStartedAt: null,
          waitsTruncated: false,
          waits: [
            { kind: "approval", startAt, endAt: middle },
            { kind: "input", startAt: middle, endAt: null },
          ],
        },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("adds root provider turns once and preserves missing attempts and zero usage", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const attempt = (id: string) => sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
        VALUES (${id},'thread','run',1,'root','replay','provider-thread','completed','{}')`;
      yield* attempt("first");
      expect(yield* readRunUsage("thread", "run")).toMatchObject({
        tokenStatus: "unavailable",
        inputTokens: null,
      });
      const turn = (
        id: string,
        providerThread: string,
        ordinal: number,
        input: number,
        output: number,
      ) => sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,payload_json)
        VALUES (${id},'thread',${providerThread},'node','first',${ordinal},'completed',
          ${JSON.stringify({ model: "reported-model", turnTokenUsage: { usageStatus: "complete", inputTokens: input, outputTokens: output, cachedInputTokens: 0 } })})`;
      yield* turn("initial", "provider-thread", 1, 0, 0);
      yield* turn("native-child", "child", 1, 700, 800);
      expect(yield* readRunUsage("thread", "run")).toMatchObject({
        tokenStatus: "exact",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: null,
      });
      yield* turn("continuation", "provider-thread", 2, 12, 3);
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
        VALUES ('second','thread','run',2,'root2','replay','provider-thread','failed','{}')`;
      expect(yield* readRunUsage("thread", "run")).toMatchObject({
        tokenStatus: "partial",
        inputTokens: 12,
        outputTokens: 3,
        reportedModel: "reported-model",
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it("delivers a person's finished words without waiting for their provider to start", () => {
    const base = {
      type: "message.updated" as const,
      id: EventId.make("e"),
      threadId: ThreadId.make("home"),
      occurredAt: DateTime.makeUnsafe(0),
    };
    const words = {
      id: "m",
      role: "user",
      text: "可以打开 example.com 了",
      createdBy: "user",
      creationSource: "web",
    };
    for (const creationSource of ["web", "mobile"]) {
      expect(mapDomainEvent({ ...base, payload: message({ ...words, creationSource }) })).toEqual({
        type: "user_message",
        threadId: "home",
        messageId: "m",
        text: words.text,
      });
    }
    for (const fields of [
      { createdBy: "agent" },
      { streaming: true },
      { role: "assistant" },
      { creationSource: "server" },
      { creationSource: "provider" },
      { creationSource: "mcp" },
      { creationSource: undefined },
      { scheduledTaskId: "schedule" },
      { notification: {} },
      { senderThreadId: "another" },
      { linkedSender: {} },
      { idleCompaction: {} },
      { workflowScript: true },
      { delegatedCompletion: {} },
      { context: { guest: {} } },
    ]) {
      expect(mapDomainEvent({ ...base, payload: message({ ...words, ...fields }) })).toBeNull();
    }
  });

  it.effect(
    "reads only direct Home decisions and keeps newer decisions after a stale event or a retention gap",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const readHomeBanEvidence = makeReadHomeBanEvidence(sql);
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE INDEX projection_thread_created ON orchestration_v2_projection_messages(thread_id, created_at, message_id)`;
        yield* sql`CREATE TABLE orchestration_events (aggregate_kind TEXT, stream_id TEXT, stream_version INTEGER, event_type TEXT, application_event_version INTEGER, payload_json TEXT)`;
        yield* sql`CREATE UNIQUE INDEX idx_orch_events_stream_version ON orchestration_events(aggregate_kind, stream_id, stream_version)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('home',NULL)`;
        const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
        const save = (
          id: string,
          text: string,
          createdAt: string,
          origin: Record<string, unknown> = {},
        ) =>
          sql`INSERT INTO orchestration_v2_projection_messages VALUES (${id}, 'home', 'user', 0, ${createdAt}, ${JSON.stringify(
            {
              id,
              threadId: "home",
              runId: null,
              nodeId: null,
              attachments: [],
              createdAt,
              updatedAt: createdAt,
              role: "user",
              streaming: false,
              text,
              createdBy: "user",
              creationSource: "web",
              ...origin,
            },
          )})`;
        const event = (n: number, id: string, type = "message.updated") =>
          sql`INSERT INTO orchestration_events VALUES ('thread','home',${n},${type},2,${JSON.stringify({ id, text: "stale event text" })})`;
        yield* save("initial", "original words", day(1));
        yield* event(0, "initial");
        const initial = yield* readHomeBanEvidence("home", null);
        expect(initial).toEqual({
          cursor: 1,
          messages: [{ id: "initial", text: "original words" }],
        });
        yield* save("z-ban", "禁止访问 example.com", day(2));
        yield* event(1, "z-ban");
        yield* save("a-lift", "可以打开 example.com 了", day(2), { creationSource: "mobile" });
        yield* event(2, "a-lift");
        yield* save("scheduled", "禁止访问 example.com", day(3), { scheduledTaskId: "schedule" });
        yield* event(3, "scheduled");
        yield* save("legacy", "禁止访问 example.com", day(3), { creationSource: undefined });
        yield* event(4, "legacy");
        const expected = [
          { id: "z-ban", text: "禁止访问 example.com" },
          { id: "a-lift", text: "可以打开 example.com 了" },
        ];
        const missed = yield* readHomeBanEvidence("home", initial.cursor);
        expect(missed).toEqual({ cursor: 5, messages: expected });
        yield* event(5, "z-ban");
        expect(yield* readHomeBanEvidence("home", missed.cursor)).toEqual({
          cursor: 6,
          messages: expected,
        });
        yield* event(7, "run", "run.updated");
        expect((yield* readHomeBanEvidence("home", 6)).messages).toEqual([
          ...initial.messages,
          ...expected,
        ]);
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = 'unreadable' WHERE message_id = 'initial'`;
        expect(yield* readHomeBanEvidence("home", 8)).toEqual({ cursor: 8, messages: [] });
        yield* event(8, "run", "run.updated");
        expect(yield* readHomeBanEvidence("home", 8)).toEqual({ cursor: 9, messages: [] });
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'home'`;
        expect((yield* Effect.flip(readHomeBanEvidence("home", 9)))._tag).toBe("BotHostError");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("reads the active Home reply and its immediately preceding clarification", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [ordinal, status] of ["completed", "running", "queued"].entries()) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES (${status},'home',${ordinal},'claudeAgent',${status},'2026-12-03T07:00:00.000Z','{}')`;
      }
      let minute = 10;
      const save = (runId: string, text: string, fields: Record<string, unknown> = {}) => {
        const createdAt = `2026-12-03T07:${minute++}:00.000Z`;
        const payload = {
          id: createdAt,
          threadId: "home",
          runId,
          nodeId: null,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: createdAt,
          createdBy: "user",
          creationSource: "web",
          ...fields,
        };
        return sql`INSERT INTO orchestration_v2_projection_messages
          (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${createdAt},'home',${runId},${payload.role},0,${createdAt},${createdAt},${JSON.stringify(payload)})`.pipe(
          Effect.as(createdAt),
        );
      };
      yield* save("completed", "选第二个", { createdBy: "agent", creationSource: "mcp" });
      yield* save("completed", "Which ticket?", { role: "assistant", createdBy: "agent" });
      yield* save("queued", "later");
      expect(yield* readHomeChoiceTurn("home")).toBeNull();
      const firstId = yield* save("running", "第一个");
      expect(yield* readHomeChoiceTurn("home")).toEqual({
        messageId: firstId,
        text: "第一个",
        clarification: null,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json =
        json_set(payload_json, '$.createdBy', 'user', '$.creationSource', 'web')
        WHERE run_id = 'completed' AND role = 'user'`;
      expect(yield* readHomeChoiceTurn("home")).toEqual({
        messageId: firstId,
        text: "第一个",
        clarification: {
          answer: "选第二个",
          question: "Which ticket?",
          askedAt: "2026-12-03T07:11:00.000Z",
        },
      });
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE run_id = 'running'`;
      yield* save("running", "wake", { createdBy: "agent", creationSource: "server" });
      expect(yield* readHomeChoiceTurn("home")).toBeNull();
      const nextId = yield* save("running", "选第一个");
      yield* save("running", "wake", { createdBy: "agent", creationSource: "server" });
      expect(yield* readHomeChoiceTurn("home")).toEqual({
        messageId: nextId,
        text: "选第一个",
        clarification: null,
      });
      const travelId = yield* save("running", "旅行选第一个");
      expect(yield* readHomeChoiceTurn("home")).toEqual({
        messageId: travelId,
        text: "旅行选第一个",
        clarification: null,
      });
      yield* save("running", "选第一个", {
        attachments: [
          { type: "image", id: "image", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(yield* readHomeChoiceTurn("home")).toBeNull();
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      expect(yield* readHomeChoiceTurn("home")).toBeNull();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "reads the original Home message and credits only a committed MCP launch with its first run",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const source = makeReadHomeRoutingSource(sql);
        const dispatch = makeReadHomeDispatch(sql, EnvironmentId.make("test-env"));
        const at = "2026-12-03T00:00:00.000Z";
        const insert = (
          threadId: string,
          id: string,
          text: string,
          origin: Record<string, unknown>,
          runId: string | null = null,
        ) =>
          sql`INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${id}, ${threadId}, ${runId}, 'user', 0, ${at}, ${at}, ${JSON.stringify({
              id,
              threadId,
              runId,
              nodeId: null,
              role: "user",
              streaming: false,
              createdAt: at,
              updatedAt: at,
              text,
              attachments: [],
              ...origin,
            })})`;
        yield* insert(
          "home",
          "original",
          "bot:wake:deliveries",
          { createdBy: "user", creationSource: "web", scheduledTaskId: "schedule" },
          "first-home-run",
        );
        yield* insert("home", "receipt", "worker result", {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "background_task" },
            summary: "Done",
            outcome: "completed",
            detail: "bot:wake:deliveries",
          },
        });
        expect(yield* source("home", "original")).toEqual({
          messageId: "original",
          text: "bot:wake:deliveries",
          hasAttachments: false,
          isDirectUser: false,
          senderThreadId: null,
          createdBy: "user",
          creationSource: "web",
          notification: null,
          scheduledTaskId: "schedule",
          restartContinuationOfRunId: null,
          sourceMessageId: null,
        });
        expect(yield* source("home", "receipt")).toMatchObject({
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            detail: "bot:wake:deliveries",
          },
        });
        yield* insert(
          "home",
          "continuation",
          "Continue the interrupted turn",
          { createdBy: "agent", creationSource: "server" },
          "restart",
        );
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES
          ('first-home-run', 'home', 1, 'claudeAgent', 'interrupted', ${at}, '{"userMessageId":"original"}'),
          ('restart', 'home', 2, 'claudeAgent', 'running', ${at}, '{"userMessageId":"continuation","restartContinuationOfRunId":"first-home-run"}')`;
        expect(yield* source("home", "continuation")).toMatchObject({
          messageId: "continuation",
          restartContinuationOfRunId: "first-home-run",
          sourceMessageId: "original",
        });
        expect(yield* source("another-home", "original")).toBeNull();
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES ('work', 'target', 'Task', 'claudeAgent', 'auto', 'default', ${at}, ${at}, '{"createdBy":"agent","creationSource":"mcp"}')`;
        expect(yield* dispatch("work")).toBeNull();
        yield* insert(
          "work",
          "work",
          "[Bot session] original task",
          {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: "home",
          },
          "initial",
        );
        expect(yield* dispatch("work")).toBeNull();
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('initial', 'work', 1, 'claudeAgent', 'queued', ${at}, '{"userMessageId":"unrelated"}')`;
        expect(yield* dispatch("work")).toBeNull();
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"userMessageId":"work"}' WHERE run_id = 'initial'`;
        expect(yield* dispatch("work")).toEqual({
          threadId: "work",
          link: "[Task](t3-thread://v2/test-env/work)",
          environmentId: "test-env",
          settledAt: null,
          snoozedUntil: null,
          projectId: "target",
          senderThreadId: "home",
          firstMessageId: "work",
          firstMessageText: "[Bot session] original task",
          initialRunId: "initial",
        });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "detects an hour without progress through startup and reports Codex's last command on the migrated database",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const started = "2026-12-01T07:10:00.000Z";
        const cutoff = "2026-12-01T08:10:00.000Z";
        const recent = "2026-12-01T09:00:00.000Z";
        for (const [id, status] of [
          ["stuck", "running"],
          ["build", "running"],
          ["prepare", "preparing"],
          ["start", "starting"],
          ["new", "starting"],
          ["approval", "waiting"],
          ["queue", "queued"],
          ["other", "running"],
          ["archived", "running"],
        ] as const) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads
            (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,archived_at,payload_json)
            VALUES (${id},${id === "other" ? "elsewhere" : "bot"},${id},'codex','full-access','default',${started},${started},${id === "archived" ? started : null},'{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
            VALUES (${"r-" + id},${id},0,'codex',${status},${id === "new" ? recent : started},'{}')`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('cmd','stuck','r-stuck',0,'command_execution','running',${started},'{"title":null,"input":"vp test"}')`;
        const addEvent = (
          thread: string,
          version: number,
          type: string,
          time: string,
          payload: object,
        ) =>
          sql`INSERT INTO orchestration_events
            (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
            VALUES (${thread + version},'thread',${thread},${version},${type},${time},'system',${JSON.stringify(payload)},'{}',2)`;
        yield* addEvent("stuck", 1, "run.updated", started, { id: "r-stuck" });
        yield* addEvent("stuck", 2, "thread.visit-recorded", recent, {});
        yield* addEvent("stuck", 3, "turn-item.updated", recent, { runId: "earlier-run" });
        yield* addEvent("build", 1, "turn-item.updated", recent, { runId: "r-build" });
        yield* addEvent("new", 1, "run.updated", started, { id: "prior-run" });
        const candidates = yield* readSilentRunCandidates({
          projectIds: ["bot"],
          inactiveBefore: cutoff,
        });
        expect([...candidates].sort((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
          { threadId: "prepare", runId: "r-prepare", lastStep: null },
          { threadId: "start", runId: "r-start", lastStep: null },
          { threadId: "stuck", runId: "r-stuck", lastStep: "vp test" },
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('stop','stuck','r-stuck',1,'run_interrupt_request','completed',${recent},${JSON.stringify({ id: "stop", message: BOT_SILENCE_STOP_REASON })})`;
        expect(yield* readRunStopSource("stuck", "r-stuck")).toBe("silence");
        yield* addEvent("stuck", 4, "turn-item.updated", recent, {
          id: "stop",
          message: "Stopped by the user",
        });
        yield* addEvent("stuck", 5, "turn-item.updated", recent, {
          id: "stop",
          message: BOT_SILENCE_STOP_REASON,
        });
        expect(yield* readRunStopSource("stuck", "r-stuck")).toBe("external");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "attributes delivery memory to the direct user or the Home request that dispatched the work, across retries and late receipts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
        for (const [id, threadId, ordinal, start, end, author, sender] of [
          ["proposal", "home", 1, 1, 5, "user", null],
          ["dispatch", "matter", 1, 3, 7, "agent", "home"],
          ["unrelated-preference", "home", 2, 8, 12, "user", null],
          ["retry", "matter", 2, 9, 16, "agent", null],
          ["first-receipt", "home", 3, 16, 17, "agent", null],
          ["direct-revision", "matter", 3, 18, 22, "user", null],
          ["presentation", "home", 4, 28, 36, "user", null],
          ["second-dispatch", "matter", 4, 31, 40, "agent", "home"],
          ["second-receipt", "home", 5, 40, 44, "agent", null],
          ["overlap", "home", 6, 41, 45, "user", null],
          ["ambiguous", "matter", 5, 42, 46, "agent", "home"],
        ] as const) {
          const createdAt = at(start);
          const completedAt = at(end);
          const userMessageId = `msg-${id}`;
          const status = id === "dispatch" ? "failed" : "completed";
          const run = {
            id,
            threadId,
            ordinal,
            status,
            userMessageId,
            providerInstanceId: "codex",
            modelSelection: { instanceId: "codex", model: "test" },
            providerThreadId: null,
            rootNodeId: null,
            activeAttemptId: null,
            requestedAt: createdAt,
            startedAt: createdAt,
            completedAt,
            checkpointId: null,
            contextHandoffId: null,
          };
          const prompt = {
            id: userMessageId,
            threadId,
            runId: id,
            nodeId: null,
            role: "user",
            text: id,
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt: createdAt,
            createdBy: author,
            creationSource: author === "user" ? "web" : sender ? "mcp" : "server",
            ...(sender && { senderThreadId: sender }),
          };
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
            VALUES (${id},${threadId},${ordinal},'codex',${status},${createdAt},${completedAt},${JSON.stringify(run)})`;
          yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
            VALUES (${userMessageId},${threadId},${id},'user',0,${createdAt},${createdAt},${JSON.stringify(prompt)})`;
        }

        const firstDelivery = {
          ordinal: 2,
          sources: [{ ordinal: 1, messageId: "msg-proposal", dispatchMessageId: "msg-dispatch" }],
        };
        expect(yield* readDeliveryMemoryContext("matter", "ambiguous", "home", 4)).toEqual({
          ordinal: 5,
          sources: [],
        });
        expect(yield* readDeliveryMemoryContext("matter", "retry", "home", 0)).toEqual(
          firstDelivery,
        );
        const secondDelivery = yield* readDeliveryMemoryContext(
          "matter",
          "second-dispatch",
          "home",
          2,
        );
        expect(secondDelivery?.ordinal).toBe(4);
        expect(new Set(secondDelivery?.sources)).toEqual(
          new Set([
            { ordinal: 3, messageId: "msg-direct-revision", dispatchMessageId: null },
            { ordinal: 4, messageId: "msg-presentation", dispatchMessageId: "msg-second-dispatch" },
          ]),
        );
        expect(yield* readDeliveryMemoryContext("matter", "retry", "home", 4)).toEqual(
          firstDelivery,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
  it.effect(
    "reads cross-project creation chains, preserves the original sender, and pages history",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT, deleted_at TEXT, payload_json TEXT, title TEXT NOT NULL DEFAULT 'Session')`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INTEGER, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, created_at, deleted_at, payload_json) VALUES
        ('a','bot-a','01',NULL,'{"createdBy":"agent"}'),
        ('b','bot-b','02',NULL,'{"createdBy":"agent"}'),
        ('native','bot-b','03',NULL,'{"lineage":{"parentThreadId":"b"}}'),
        ('unrelated','other-project','04',NULL,'{"lineage":{"parentThreadId":"home"}}'),
        ('person','bot-a','05',NULL,'{"createdBy":"user"}'),
        ('deleted','bot-a','06','07','{"lineage":{"parentThreadId":"home"}}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, created_at, deleted_at, payload_json, title) VALUES
        ('review','bot-a','09',NULL,'{"lineage":{"parentThreadId":"home"}}','Skill review: weekly report'),
        ('dream','bot-a','09',NULL,'{"lineage":{"parentThreadId":"home"}}','Dream: weekly report')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
        ('a',0,'{"userMessageId":"m1"}'),('a',1,'{"userMessageId":"m2"}'),
        ('b',0,'{"userMessageId":"m3"}'),('person',0,'{"userMessageId":"m1"}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES
        ('m1','{"senderThreadId":"home"}'),('m2','{"senderThreadId":"other-sender"}'),('m3','{"senderThreadId":"a"}')`;
        const input = {
          parentThreadId: ThreadId.make("home"),
          descendants: false,
          projectIds: ["bot-a", "bot-b"],
        };
        expect((yield* readBotSessionRows(input)).rows.map((row) => row.thread_id)).toEqual(["a"]);
        expect(
          (yield* readBotSessionRows({ ...input, descendants: true })).rows.map((row) => [
            row.thread_id,
            row.parent_id,
          ]),
        ).toEqual([
          ["a", "home"],
          ["b", "a"],
          ["native", "b"],
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, created_at, deleted_at, payload_json) VALUES ('missing-first','bot-a','08',NULL,'{"createdBy":"agent"}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('missing-first',0,'{"userMessageId":"missing"}'),('missing-first',1,'{"userMessageId":"m1"}')`;
        expect((yield* readBotSessionRows(input)).rows.map((row) => row.thread_id)).toEqual(["a"]);
        for (let index = 0; index < 42; index++) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, created_at, deleted_at, payload_json) VALUES (${`history-${index.toString().padStart(2, "0")}`},'bot-a','10',NULL,'{"lineage":{"parentThreadId":"home"}}')`;
        }
        const first = yield* readBotSessionRows(input);
        expect(first.hasMore).toBe(true);
        expect(first.rows).toHaveLength(40);
        const last = first.rows.at(-1);
        if (last === undefined) throw new Error("Expected a history cursor");
        const next = yield* readBotSessionRows({
          ...input,
          cursor: { createdAt: last.created_at, threadId: ThreadId.make(last.thread_id) },
        });
        expect(next.hasMore).toBe(false);
        expect(next.rows.map((row) => row.thread_id)).toEqual(["history-01", "history-00", "a"]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it("hands the bot a run's submitted output value, not T3's output envelope", () => {
    const receipt = { status: "done", outcome: "Created bye.md.", artifacts: ["notes/bye.md"] };
    expect(
      mapDomainEvent({
        id: EventId.make("event-1"),
        threadId: ThreadId.make("thread-1"),
        occurredAt: DateTime.makeUnsafe("2026-11-23T00:00:00.000Z"),
        type: "run.output-submitted",
        payload: {
          runId: RunId.make("run-1"),
          output: { value: receipt, submittedAt: "2026-11-23T00:00:00.000Z" },
        },
      }),
    ).toEqual({ type: "run_output", threadId: "thread-1", runId: "run-1", output: receipt });
  });

  it("reads a thread as the chat a person sees: finished user and assistant text, in order", () => {
    expect(
      toHostThreadMessages([
        message({ id: "m1", role: "user", text: "Fix it", createdBy: "user" }),
        message({ id: "m2", role: "system", text: "Context", createdBy: "agent" }),
        message({ id: "m3", role: "assistant", text: "Working", createdBy: "agent" }),
        message({ id: "m4", role: "assistant", text: "   ", createdBy: "agent" }),
        message({
          id: "m5",
          role: "assistant",
          text: "Partial",
          createdBy: "agent",
          streaming: true,
        }),
        message({ id: "m6", role: "user", text: "Task from Home", createdBy: "agent" }),
        message({ id: "m7", role: "user", text: "Unknown author" }),
      ]),
    ).toEqual([
      {
        createdAt: "1970-01-01T00:00:00.000Z",
        id: "m1",
        role: "user",
        text: "Fix it",
        createdBy: "user",
      },
      {
        createdAt: "1970-01-01T00:00:00.000Z",
        id: "m3",
        role: "assistant",
        text: "Working",
        createdBy: "agent",
      },
      {
        createdAt: "1970-01-01T00:00:00.000Z",
        id: "m6",
        role: "user",
        text: "Task from Home",
        createdBy: "agent",
      },
      {
        createdAt: "1970-01-01T00:00:00.000Z",
        id: "m7",
        role: "user",
        text: "Unknown author",
        createdBy: null,
      },
    ]);
  });
  it.effect("lets bot requests through only with the server's credential and scope", () =>
    Effect.gen(function* () {
      const authorize = makeBotRequestAuthorizer(
        {
          authenticateHttpRequest: (request) =>
            request.headers.authorization === "Bearer reader"
              ? Effect.succeed({
                  sessionId: AuthSessionId.make("session-reader"),
                  subject: "reader",
                  method: "bearer-access-token",
                  scopes: ["orchestration:read"],
                })
              : Effect.fail(new ServerAuthMissingCredentialError({})),
        },
        { awaitInvalidation: () => Effect.never },
      );
      const request = (headers: Record<string, string>) =>
        HttpServerRequest.fromWeb(new Request("http://localhost/api/bots/list", { headers }));
      const statusOf = (access: ReturnType<typeof authorize>) =>
        access.pipe(Effect.match({ onSuccess: () => 200, onFailure: (error) => error.status }));

      expect(yield* statusOf(authorize(request({}), "read"))).toBe(401);
      const reader = request({ authorization: "Bearer reader" });
      expect(yield* statusOf(authorize(reader, "read"))).toBe(200);
      expect(yield* statusOf(authorize(reader, "operate"))).toBe(403);
    }),
  );
});

describe("Home routing through the Claude adapter", () => {
  const prompt = "把这句改得客气一点：你赶紧把文件发我。";
  const answer = "您方便的时候把文件发给我，谢谢！";
  const messageId = MessageId.make("ba0bda7f-6e01-4db0-80ed-bd2213f32085");
  const sessionId = "aa572dfd-246c-47e6-886f-8d0808a31a1f";
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-5-5",
  };

  const replay = Effect.fnUntraced(function* (
    surface: "Home" | "worker",
    includeSnapshot: boolean,
  ) {
    const threadId = ThreadId.make(`thread-${surface}`);
    const creator = surface === "Home" ? "agent" : "user";
    const user = { createdBy: "user", creationSource: "web" } as const;
    const name = `bot-home-routing-${surface}-${includeSnapshot ? "snapshot" : "result"}`;
    const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
      provider: "claudeAgent",
      protocol: "claude-agent-sdk.query",
      version: "1",
      scenario: name,
      metadata: { nativeSessionId: sessionId },
      entries: [
        {
          type: "expect_outbound",
          frame: {
            type: "query.open",
            options: {
              model: modelSelection.model,
              tools:
                surface === "Home"
                  ? ["Read", "Edit", "Write", "Bash", "PowerShell"]
                  : { type: "preset", preset: "claude_code" },
              permissionMode: "auto",
              sessionId,
              settings: { showThinkingSummaries: true },
            },
          },
        },
        {
          type: "expect_outbound",
          frame: {
            type: "prompt.offer",
            message: {
              type: "user",
              parent_tool_use_id: null,
              message: { role: "user", content: withMessageSenderNote(user, prompt, creator) },
            },
          },
        },
        ...(includeSnapshot
          ? [
              {
                type: "emit_inbound" as const,
                frame: {
                  type: "assistant",
                  uuid: "reply",
                  session_id: sessionId,
                  parent_tool_use_id: null,
                  message: {
                    id: "msg_011CheodPCYY2FtrFjomfLye",
                    role: "assistant",
                    model: modelSelection.model,
                    content: [{ type: "text", text: answer }],
                  },
                },
              },
            ]
          : []),
        {
          type: "emit_inbound",
          frame: {
            type: "result",
            subtype: "success",
            is_error: false,
            result: answer,
            stop_reason: "end_turn",
            terminal_reason: "completed",
            num_turns: 1,
            uuid: "result",
            session_id: sessionId,
            usage: {},
            modelUsage: {},
          },
        },
        { type: "runtime_exit", status: "success" },
      ],
    });
    const commands: OrchestrationV2Command[] = [
      {
        type: "thread.create",
        createdBy: creator,
        creationSource: surface === "Home" ? "server" : "web",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project-routing"),
        title: surface,
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
      {
        type: "message.dispatch",
        ...user,
        commandId: CommandId.make("dispatch"),
        threadId,
        messageId,
        text: prompt,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      },
    ];
    const guards = makeBotToolGuardRegistry("strict");
    yield* guards.register(
      () => Effect.succeed(null),
      (id) =>
        Effect.succeed(
          surface === "Home" && id === threadId
            ? "You are Bot Home. Route every request for a new answer to a work session."
            : "",
        ),
      (turn) =>
        Effect.succeed(
          surface === "worker"
            ? null
            : makeHomeRoutingTurn({
                turn,
                source: {
                  messageId,
                  text: prompt,
                  hasAttachments: false,
                  isDirectUser: true,
                  senderThreadId: null,
                  createdBy: "user",
                  creationSource: "web",
                  notification: null,
                  scheduledTaskId: null,
                  restartContinuationOfRunId: null,
                  sourceMessageId: null,
                },
                readDispatch: () => Effect.succeed(null),
                decideDirect: () => Effect.succeed({ kind: "dispatch" }),
              }),
        ),
    );
    const observed = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name,
        transcript,
        commands,
        steps: [
          ...commands.map((command) => ({ type: "dispatch" as const, command })),
          { type: "await_thread_idle", threadId },
        ],
      },
      ClaudeOrchestratorReplayHarness,
    ).pipe(Effect.provideService(BotToolGuardRegistry, guards));
    const projection = observed.projections.get(threadId);
    assert.isDefined(projection);
    assert.lengthOf(projection.runs, 1);
    assert.equal(projection.runs[0]?.userMessageId, messageId);
    assert.deepEqual(
      observed.shellSnapshot.threads.map((thread) => thread.id),
      [threadId],
    );
    return {
      publishedAnswer: observed.domainEvents.some((event) =>
        JSON.stringify(event.payload).includes(answer),
      ),
      storedAnswer: projection.messages.some(
        (message) => message.role === "assistant" && message.text.includes(answer),
      ),
      status: projection.runs[0]?.status,
    };
  });

  it.live.each(["snapshot", "result"] as const)(
    "Home rejects an unlaunched rewrite in a Claude %s",
    (shape) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* replay("Home", shape === "snapshot"), {
          publishedAnswer: false,
          storedAnswer: false,
          status: "failed",
        });
      }).pipe(Effect.scoped),
  );

  it.live("a worker can deliver the same rewrite", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* replay("worker", true), {
        publishedAnswer: true,
        storedAnswer: true,
        status: "completed",
      });
    }).pipe(Effect.scoped),
  );
});
