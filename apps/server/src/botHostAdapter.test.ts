import {
  AuthSessionId,
  EventId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";

import { ServerAuthMissingCredentialError } from "./auth/EnvironmentAuth.ts";
import {
  makeBotRequestAuthorizer,
  mapDomainEvent,
  readBotSessionRows,
  makeReadHomeBanEvidence,
  toHostThreadMessages,
} from "./botHostAdapter.ts";

const message = (fields: Record<string, unknown>) =>
  ({ streaming: false, ...fields }) as unknown as OrchestrationV2ConversationMessage;

describe("bot host adapter", () => {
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
  it.effect(
    "reads cross-project creation chains, preserves the original sender, and pages history",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT, deleted_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INTEGER, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
        ('a','bot-a','01',NULL,'{"createdBy":"agent"}'),
        ('b','bot-b','02',NULL,'{"createdBy":"agent"}'),
        ('native','bot-b','03',NULL,'{"lineage":{"parentThreadId":"b"}}'),
        ('unrelated','other-project','04',NULL,'{"lineage":{"parentThreadId":"home"}}'),
        ('person','bot-a','05',NULL,'{"createdBy":"user"}'),
        ('deleted','bot-a','06','07','{"lineage":{"parentThreadId":"home"}}')`;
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
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('missing-first','bot-a','08',NULL,'{"createdBy":"agent"}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('missing-first',0,'{"userMessageId":"missing"}'),('missing-first',1,'{"userMessageId":"m1"}')`;
        expect((yield* readBotSessionRows(input)).rows.map((row) => row.thread_id)).toEqual(["a"]);
        for (let index = 0; index < 42; index++) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${`history-${index.toString().padStart(2, "0")}`},'bot-a','10',NULL,'{"lineage":{"parentThreadId":"home"}}')`;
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
      { id: "m1", role: "user", text: "Fix it", createdBy: "user" },
      { id: "m3", role: "assistant", text: "Working", createdBy: "agent" },
      { id: "m6", role: "user", text: "Task from Home", createdBy: "agent" },
      { id: "m7", role: "user", text: "Unknown author", createdBy: null },
    ]);
  });
  it.effect("lets bot requests through only with the server's credential and scope", () =>
    Effect.gen(function* () {
      const authorize = makeBotRequestAuthorizer({
        authenticateHttpRequest: (request) =>
          request.headers.authorization === "Bearer reader"
            ? Effect.succeed({
                sessionId: AuthSessionId.make("session-reader"),
                subject: "reader",
                method: "bearer-access-token",
                scopes: ["orchestration:read"],
              })
            : Effect.fail(new ServerAuthMissingCredentialError({})),
      });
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
