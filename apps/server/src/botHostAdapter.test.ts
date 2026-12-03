import {
  AuthSessionId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";

import { ServerAuthMissingCredentialError } from "./auth/EnvironmentAuth.ts";
import { BOT_SESSION_RECEIPT_JSON_SCHEMA, BOT_SILENCE_STOP_REASON } from "@t3tools/bot/contracts";
import { BotStore, openBotStore } from "@t3tools/bot/server/db";
import { OrchestratorProjectionError } from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import {
  botMcpThreadsLayer,
  makeBotRequestAuthorizer,
  makeReadHomeBanEvidence,
  mapDomainEvent,
  readActiveUserText,
  readBotSessionRows,
  readDeliveryMemoryContext,
  readRunStopSource,
  readRunUsage,
  readSilentRunCandidates,
  toHostThreadMessages,
} from "./botHostAdapter.ts";

const message = (fields: Record<string, unknown>) =>
  ({
    streaming: false,
    createdAt: DateTime.makeUnsafe(0),
    ...fields,
  }) as unknown as OrchestrationV2ConversationMessage;

describe("bot host adapter", () => {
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
  it.effect("reads the latest direct user text from only the active run", () =>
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
          VALUES (${createdAt},'home',${runId},'user',0,${createdAt},${createdAt},${JSON.stringify(payload)})`;
      };
      yield* save("completed", "earlier");
      yield* save("running", "wake", { createdBy: "agent", creationSource: "server" });
      yield* save("queued", "later");
      expect(yield* readActiveUserText("home")).toBeNull();
      yield* save("running", "选第一个");
      yield* save("running", "wake", { createdBy: "agent", creationSource: "server" });
      expect(yield* readActiveUserText("home")).toBe("选第一个");
      yield* save("running", "旅行选第一个");
      expect(yield* readActiveUserText("home")).toBe("旅行选第一个");
      yield* save("running", "选第一个", {
        attachments: [
          { type: "image", id: "image", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(yield* readActiveUserText("home")).toBeNull();
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      expect(yield* readActiveUserText("home")).toBeNull();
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

describe("Home answers to a ticket's open decision", () => {
  const home = ThreadId.make("home");
  const ticket = ThreadId.make("ticket");
  const decisionRun = { id: RunId.make("decision"), status: "completed" as const };
  const { description: _description, ...outcomeRules } =
    BOT_SESSION_RECEIPT_JSON_SCHEMA.properties.outcome;
  const decisionSchema = {
    ...BOT_SESSION_RECEIPT_JSON_SCHEMA,
    required: BOT_SESSION_RECEIPT_JSON_SCHEMA.required.toReversed(),
    properties: {
      ...BOT_SESSION_RECEIPT_JSON_SCHEMA.properties,
      outcome: { ...outcomeRules, description: "Earlier wording." },
    },
  };
  const customSchema = {
    ...decisionSchema,
    properties: { ...decisionSchema.properties, description: { type: "string" } },
  };

  const sentSchema = Effect.fn("sentSchema")(function* (
    input: Partial<ThreadManagement.ThreadManagementSendInput>,
    ticketState: {
      readonly receipt?: "done" | "blocked" | "needs_decision" | "waiting_user";
      readonly latestRun?: Partial<OrchestrationV2Run>;
      readonly unreadable?: boolean;
    } = {},
  ) {
    const store = yield* openBotStore(":memory:");
    yield* store.upsertHome("main", { homeThreadId: home, projectId: "bot-project" });
    yield* store.upsertSessionReceipt(
      "main",
      ticket,
      { status: ticketState.receipt ?? "needs_decision", outcome: "Which one?", artifacts: [] },
      decisionRun.id,
    );
    const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: (threadId) =>
        ticketState.unreadable
          ? Effect.fail(new OrchestratorProjectionError({ threadId, cause: "unreadable" }))
          : Effect.succeed({
              runs: [{ ...decisionRun, outputSchema: decisionSchema, ...ticketState.latestRun }],
            } as never),
      sendToThread: (message) =>
        Effect.sync(() => {
          sent.push(message);
          return {} as ThreadManagement.ThreadManagementSendResult;
        }),
    });
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads.sendToThread({
        projectId: ProjectId.make("other-project"),
        commandId: CommandId.make("answer"),
        messageId: MessageId.make("answer"),
        threadId: ticket,
        senderThreadId: home,
        text: "The first one",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
        ...input,
      });
    }).pipe(
      Effect.provide(
        botMcpThreadsLayer.pipe(
          Layer.provide(layerThreads),
          Layer.provide(Layer.succeed(BotStore, store)),
        ),
      ),
    );
    expect(sent).toHaveLength(1);
    return sent[0]!.outputSchema;
  }, Effect.scoped);

  it.effect("run under the exact schema the decision ran under", () =>
    Effect.gen(function* () {
      const original = JSON.stringify(decisionSchema);
      expect(JSON.stringify(yield* sentSchema({}))).toBe(original);
      const reworded = { outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA };
      expect(JSON.stringify(yield* sentSchema(reworded))).toBe(original);
      const { memories } = BOT_SESSION_RECEIPT_JSON_SCHEMA.properties;
      const { entity } = memories.items.properties;
      const nestedRewording = {
        outputSchema: {
          ...decisionSchema,
          properties: {
            ...decisionSchema.properties,
            memories: {
              type: memories.type,
              items: {
                ...memories.items,
                properties: { ...memories.items.properties, entity: { type: entity.type } },
              },
            },
          },
        },
      };
      expect(JSON.stringify(yield* sentSchema(nestedRewording))).toBe(original);
      const stillRunning = { latestRun: { status: "running" as const } };
      expect(JSON.stringify(yield* sentSchema(reworded, stillRunning))).toBe(original);
      expect(JSON.stringify(yield* sentSchema({ mode: "queue" }, stillRunning))).toBe(original);
    }),
  );

  it.effect("leave every other message's schema as it was sent", () =>
    Effect.gen(function* () {
      const outputSchema = BOT_SESSION_RECEIPT_JSON_SCHEMA;
      expect(yield* sentSchema({ outputSchema: customSchema })).toBe(customSchema);
      for (const [input, ticketState] of [
        [{ senderThreadId: ThreadId.make("someone-else") }],
        [{ threadId: ThreadId.make("not-a-ticket") }],
        [{ mode: "steer" }],
        [{ mode: "restart" }],
        [{}, { receipt: "done" }],
        [{}, { receipt: "blocked" }],
        [{}, { receipt: "waiting_user" }],
        [{}, { latestRun: { id: RunId.make("newer") } }],
        [{}, { latestRun: { outputSchema: undefined } }],
        [{}, { unreadable: true }],
      ] satisfies ReadonlyArray<Parameters<typeof sentSchema>>) {
        expect(yield* sentSchema({ ...input, outputSchema }, ticketState)).toBe(outputSchema);
        expect(yield* sentSchema(input, ticketState)).toBeUndefined();
      }
      expect(yield* sentSchema({}, { latestRun: { status: "running" } })).toBeUndefined();
      expect(yield* sentSchema({ text: "/compact" })).toBeUndefined();
    }),
  );
});
