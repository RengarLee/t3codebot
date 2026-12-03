import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import {
  BOT_FILES_ROUTE_PREFIX,
  BOT_MEMORY_ROUTE_PREFIX,
  BOT_HEALTH_ROUTE,
  BOT_LIST_ROUTE,
  BOT_MEMORY_ROUTE,
  BOT_INSTRUCTIONS_FILE,
  BOT_MEMORY_TALLY_ROUTE,
  BOT_PROFILE_ROUTE_PREFIX,
  BOT_SESSION_RECEIPT_JSON_SCHEMA,
  BOT_TICKETS_STREAM_ROUTE,
  BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA,
  BotHealthResponseSchema,
  MAIN_BOT_ID,
} from "../contracts.ts";
import { makeBotToolGuardRegistry } from "./banGuard.ts";
import { getRetiredBotProjectIds, openBotStore } from "./db.ts";
import {
  BotHostAuthError,
  BotServerHost,
  type BotHostThreadLifecycleEvent,
  type BotServerHostShape,
} from "./host.ts";
import { botHttpRoutesLayer, createBotHealthPayload } from "./http.ts";
import {
  createBotInStateDir,
  ensureMainBotInStateDir,
  listStateDirBots,
  parseBotYaml,
} from "./registry.ts";
import { resolveBotStoragePaths } from "./storage.ts";

const decodeHealthResponse = Schema.decodeSync(BotHealthResponseSchema);
const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const allowBotRequest = () => Effect.succeed({ awaitInvalidation: Effect.never });

describe("bot server module", () => {
  it("builds a schema-valid health payload on /api/bots/health", () => {
    expect(BOT_HEALTH_ROUTE).toBe("/api/bots/health");
    const payload = createBotHealthPayload(2);
    expect(decodeHealthResponse(payload)).toEqual({
      ok: true,
      module: "t3codebot",
      botsCount: 2,
    });
  });

  it("parses bot.yaml metadata fields cleanly", () => {
    const parsed = parseBotYaml(
      [
        "# comment",
        'id: "11111111-2222-4333-8444-555555555555"',
        'name: "个人总管"',
        'version: "0.2.0"',
        'status: "active" # draft | active',
        'summary: "日程统筹与待办跟踪"',
        'working_folders: ["/tmp/notes", "/tmp/docs"]',
        "runtime:",
        '  session_mode: "fresh_per_run"',
      ].join("\n"),
    );
    expect(parsed).toEqual({
      id: "11111111-2222-4333-8444-555555555555",
      name: "个人总管",
      version: "0.2.0",
      status: "active",
      summary: "日程统筹与待办跟踪",
      workingFolders: ["/tmp/notes", "/tmp/docs"],
      sessionMode: "fresh_per_run",
    });
  });

  it.effect("isolates bot persistence paths outside upstream statev2.sqlite", () =>
    Effect.gen(function* () {
      const paths = yield* resolveBotStoragePaths("/tmp/t3-state");
      const sep = (yield* Path.Path).sep;
      expect(paths.directory).toBe(["", "tmp", "t3-state", "bots"].join(sep));
      expect(paths.sqlitePath).toContain("bots.sqlite");
      expect(paths.sqlitePath).not.toContain("statev2.sqlite");
      expect(paths.configPath).toContain("bots-config.json");
    }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect("discovers bots under <stateDir>/bots while skipping internal directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const botsDir = path.join(stateDir, "bots");

      yield* fs.makeDirectory(path.join(botsDir, "_shared"), { recursive: true });
      yield* fs.makeDirectory(path.join(botsDir, "_template"), { recursive: true });
      yield* fs.makeDirectory(path.join(botsDir, ".local"), { recursive: true });

      const botId = "11111111-2222-4333-8444-555555555555";
      const botDir = path.join(botsDir, botId);
      yield* fs.makeDirectory(path.join(botDir, "skills", "daily-briefing"), { recursive: true });
      yield* fs.writeFileString(
        path.join(botDir, "bot.yaml"),
        [
          `id: "${botId}"`,
          'name: "个人总管"',
          'version: "0.1.0"',
          'status: "active"',
          'summary: "统筹日程与任务"',
          "runtime:",
          '  session_mode: "fresh_per_run"',
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(botDir, "skills", "daily-briefing", "SKILL.md"),
        "# Daily Briefing\n",
      );

      const result = yield* listStateDirBots(stateDir);
      expect(result.directory).toBe(botsDir);
      expect(result.bots).toHaveLength(1);
      expect(result.bots[0]).toMatchObject({
        id: botId,
        name: "个人总管",
        status: "active",
        summary: "统筹日程与任务",
        skillsCount: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("creates a new bot under <stateDir>/bots and rejects duplicate names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();

      const created = yield* createBotInStateDir(stateDir, {
        name: "代码评审助手",
        summary: "盯 PR 和测试回归",
      });
      expect(created.name).toBe("代码评审助手");
      expect(created.summary).toBe("盯 PR 和测试回归");
      expect(created.status).toBe("active");
      expect(yield* fs.exists(`${created.path}/SOUL.md`)).toBe(false);
      expect(yield* fs.exists(`${created.path}/POLICY.md`)).toBe(false);
      expect(yield* fs.exists(`${created.path}/INSTRUCTIONS.md`)).toBe(false);
      expect(yield* fs.exists(`${created.path}/MEMORY.md`)).toBe(false);

      const duplicate = yield* Effect.exit(createBotInStateDir(stateDir, { name: "代码评审助手" }));
      expect(Exit.isFailure(duplicate)).toBe(true);

      const listed = yield* listStateDirBots(stateDir);
      expect(listed.bots).toHaveLength(1);
      expect(listed.bots[0]?.id).toBe(created.id);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("keeps exactly one main bot with its instructions rendered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));

      const main = yield* ensureMainBotInStateDir(stateDir, store);
      expect(main).toMatchObject({ id: MAIN_BOT_ID });
      expect(main.path).toBe(path.join(stateDir, "bots", MAIN_BOT_ID));

      const instructionsPath = path.join(main.path, "workspace", "AGENTS.md");
      const initialInstructions = yield* fs.readFileString(instructionsPath);
      expect(initialInstructions).toContain(JSON.stringify(BOT_SESSION_RECEIPT_JSON_SCHEMA));
      expect(initialInstructions).toContain(JSON.stringify(BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA));
      expect(initialInstructions).not.toContain("Settings → Bots");
      expect(initialInstructions.toLowerCase()).not.toContain("sub-bot");
      expect(yield* fs.readFileString(path.join(main.path, "workspace", "CLAUDE.md"))).toBe(
        "@AGENTS.md\n",
      );

      yield* fs.writeFileString(instructionsPath, "# Bot\n\nIf no tool is needed, just answer.\n");
      const again = yield* ensureMainBotInStateDir(stateDir, store);
      expect(again.path).toBe(main.path);
      expect(yield* fs.readFileString(instructionsPath)).toBe(initialInstructions);

      const listed = yield* listStateDirBots(stateDir);
      expect(listed.bots.map((bot) => bot.id)).toEqual([MAIN_BOT_ID]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("limits Claude Home to the tools its dispatch and administration rules need", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const { directory, sqlitePath } = yield* resolveBotStoragePaths(stateDir);
      const store = yield* openBotStore(sqlitePath);
      const projectId = "bot-project";
      const threadId = "home-thread";
      yield* store.upsertHome(MAIN_BOT_ID, { projectId, homeThreadId: threadId });
      yield* store.activity.registerDispatch("external-ticket", MAIN_BOT_ID, "code", threadId);
      yield* store.activity.registerDispatch(
        "other-bot-ticket",
        "other-bot",
        projectId,
        "other-home",
      );
      const tickets = [
        { threadId, projectId, title: "Home" },
        { threadId: "work-thread", projectId, title: "Write the draft" },
        { threadId: "external-ticket", projectId: "code", title: "Review the parser" },
        {
          threadId: "settled-ticket",
          projectId,
          title: "Delivered",
          settledAt: "2026-12-01T00:00:00Z",
        },
        { threadId: "other-bot-ticket", projectId, title: "Other work" },
        { threadId: "memory-update", projectId, title: "Update memory" },
        { threadId: "unrelated", projectId: "code", title: "Unrelated work" },
      ];

      const pending = ["tool-ticket", "trip-ticket"].map((id) => ({
        threadId: id,
        title: id === "trip-ticket" ? "旅行" : "工具",
        projectId,
        updatedAt: "2026-12-03T07:46:00.000Z",
        snoozedUntil: null,
        runId: `run:${id}`,
        requestedAt: "2026-12-03T07:45:00.000Z",
        runStatus: "completed",
      }));
      let open = pending;
      let activeUserText: string | null = null;
      let clarification: { answer: string; question: string; askedAt: string } | null = null;
      const homeReads = {
        localEnvironmentId: "local-environment",
        readHomeChoiceTurn: () =>
          Effect.sync(() =>
            activeUserText === null ? null : { text: activeUserText, clarification },
          ),
      };
      for (const ticket of pending) {
        yield* store.upsertSessionReceipt(
          MAIN_BOT_ID,
          ticket.threadId,
          { status: "needs_decision", outcome: "Choose an option.", artifacts: [] },
          ticket.runId,
        );
      }
      const registry = makeBotToolGuardRegistry("strict");
      const routes = botHttpRoutesLayer.pipe(
        Layer.provide(
          Layer.succeed(BotServerHost, {
            stateDir,
            authorize: allowBotRequest,
            readHomeBanEvidence: () => Effect.succeed({ cursor: 0, messages: [] }),
            registerToolGuard: registry.register,
            postNotice: () => Effect.void,
            orchestration: {
              isThreadBusy: () => Effect.succeed(false),
              ...homeReads,
              readOpenSessions: (projects, dispatches = []) =>
                Effect.succeed([
                  ...open,
                  ...tickets
                    .filter(
                      (t) =>
                        !t.settledAt &&
                        (projects.includes(t.projectId) || dispatches.includes(t.threadId)),
                    )
                    .map((t) => ({
                      ...t,
                      updatedAt: "2026-12-01T00:00:00Z",
                      snoozedUntil: null,
                      runId: null,
                      requestedAt: null,
                      runStatus: null,
                    })),
                ]),
              readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
              ensureProject: () => Effect.succeed({ projectId }),
              syncProjectFolders: () => Effect.void,
              updateProjectTitle: () => Effect.void,
              getThread: (id) =>
                Effect.succeed(tickets.find((ticket) => ticket.threadId === id) ?? null),
              launchThread: () => Effect.die("unused"),
              sendMessage: () => Effect.die("unused"),
              settleThread: () => Effect.die("unused"),
              findSilentRuns: () => Effect.succeed([]),
              interruptRun: () => Effect.die("unused"),
              readRunResult: () => Effect.succeed(null),
              readThreadMessages: () => Effect.succeed(null),
              readDeliveryMemoryContext: () => Effect.succeed(null),
              subscribeThreadEvents: () => Stream.empty,
            },
          }),
        ),
        Layer.provide(nodeLayer),
      );
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        ({ dispose }) => Effect.promise(() => dispose()),
      );
      const ready = yield* Effect.promise(() =>
        web.handler(new Request(`http://localhost${BOT_HEALTH_ROUTE}`), services),
      );
      expect(ready.status).toBe(200);

      const hook = (tool_name: string, tool_input: unknown, id = threadId) =>
        registry.claudePreToolUse(
          { hook_event_name: "PreToolUse", tool_name, tool_input },
          { threadId: id, projectId, provider: "claudeAgent" },
        );
      const ledger = path.join(directory, MAIN_BOT_ID, "workspace", "OPEN_SESSIONS.md");
      const word = path.join(stateDir, "code-project", "word.txt");
      expect(yield* hook("Read", { file_path: ledger })).toEqual({});
      expect(yield* hook("Read", { file_path: "./OPEN_SESSIONS.md" })).toEqual({});
      expect(yield* hook("mcp__t3-code__t3_thread_launch", { title: "Read word.txt" })).toEqual({});
      expect(yield* hook("Bash", { command: 'node .bot/memory.mjs search "生日 祝福"' })).toEqual(
        {},
      );
      expect(yield* hook("Read", { file_path: word }, "work-thread")).toEqual({});
      expect(yield* registry.admitTurn({ threadId, projectId, provider: "codex" })).toBeNull();

      activeUserText = "选第一个";
      const send = { threadId: "trip-ticket", message: "用户选杭州" };
      for (const tool of ["t3_thread_send", "t3_thread_launch", "t3_thread_organize"]) {
        expect(yield* hook(`mcp__t3-code__${tool}`, send)).toMatchObject({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining("which ticket"),
          },
        });
      }
      expect(yield* hook("Read", { file_path: ledger })).toEqual({});
      expect(yield* hook("mcp__t3-code__t3_thread_send", send, "work-thread")).toEqual({});
      activeUserText = "第一个";
      clarification = {
        answer: "选第二个",
        question:
          "你想把这个选择发给哪个会话？回复编号即可。\n1. [旅行](t3-thread://v1/trip-ticket)\n2. [工具](t3-thread://v1/tool-ticket)",
        askedAt: "2099-01-01T00:00:00.000Z",
      };
      const chosen = { threadId: "trip-ticket", message: "选第二个" };
      expect(yield* hook("mcp__t3-code__t3_thread_send", chosen)).toEqual({});
      for (const input of [
        { ...chosen, threadId: "tool-ticket" },
        { ...chosen, message: "第一个" },
        { ...chosen, environmentId: "another-environment" },
      ]) {
        expect(yield* hook("mcp__t3-code__t3_thread_send", input)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      }
      expect(yield* hook("mcp__t3-code__t3_thread_organize", chosen)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
      open = [pending[0]!];
      expect(
        yield* hook("mcp__t3-code__t3_thread_send", { ...chosen, threadId: "tool-ticket" }),
      ).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("Ask the user"),
        },
      });
      open = pending;
      const ticketRows =
        "1. [工具](t3-thread://v1/tool-ticket)：2 Asana\n2. [旅行](t3-thread://v1/trip-ticket)：2 杭州";
      const originalAnswer = { threadId: "tool-ticket", message: "选第二个" };
      for (const menu of [
        `Two tickets are waiting on a decision, so I need to know which one "第二个" is for:\n\n${ticketRows}\n\nReply with 1 or 2.`,
        `${ticketRows}\n请回复 1 或 2。`,
        `${ticketRows}\nPlease reply with 1 or 2.`,
        ticketRows,
      ]) {
        clarification.question = menu;
        expect(yield* hook("mcp__t3-code__t3_thread_send", originalAnswer)).toEqual({});
      }
      for (const footer of [
        "Or send it to [another ticket](t3-thread://v1/another-ticket).",
        "Reply with 1 for 杭州 or 2 for Asana.",
        "Reply with 1 or 3.",
      ]) {
        clarification.question = `Which ticket?\n${ticketRows}\n${footer}`;
        expect(yield* hook("mcp__t3-code__t3_thread_send", originalAnswer)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      }
      clarification.answer = "选第一个";
      for (const option of ["选", "选项 1 是"]) {
        clarification.question = `两个工单都在等你选，你要的是哪一个？请回复编号：\n\n1. [工具](t3-thread://v1/tool-ticket)：${option} Trello\n2. [旅行](t3-thread://v1/trip-ticket)：${option} 苏州`;
        expect(
          yield* hook("mcp__t3-code__t3_thread_send", {
            threadId: "tool-ticket",
            message: "选第一个",
          }),
        ).toEqual({});
      }
      clarification.question =
        '两个工单都在等你选，"第一个"可能指哪个，请告诉我编号：\n\n1. [旅行](t3-thread://v1/trip-ticket)（选杭州）\n2. [工具](t3-thread://v1/tool-ticket)（选 Trello）';
      const annotated = { threadId: "trip-ticket", message: "选第一个" };
      expect(yield* hook("mcp__t3-code__t3_thread_send", annotated)).toEqual({});
      const localSend = {
        ...annotated,
        environmentId: homeReads.localEnvironmentId,
        mode: "auto",
        outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
      };
      for (const message of ["选第一个（杭州）。请排从上海出发的两天杭州行程。", "第一个"]) {
        const denied = yield* hook("mcp__t3-code__t3_thread_send", { ...localSend, message });
        const reason = denied.hookSpecificOutput?.permissionDecisionReason;
        expect(reason).toContain(annotated.threadId);
        const retry = JSON.parse(reason!.split("\n").at(-1)!);
        expect(retry).toMatchObject({
          ...annotated,
          outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
        });
        expect(yield* hook("mcp__t3-code__t3_thread_send", retry)).toEqual({});
      }
      expect(yield* hook("mcp__t3-code__t3_thread_send", localSend)).toEqual({});
      for (const ambiguous of [
        clarification.question.replace("2. [工具]", "1. [工具]"),
        clarification.question.replace("（选杭州）", "（或 [工具](t3-thread://v1/tool-ticket)）"),
      ]) {
        clarification.question = ambiguous;
        expect(yield* hook("mcp__t3-code__t3_thread_send", annotated)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      }
      clarification.question = "工具和旅行都有第一个选项。你要哪个？旅行的话就是厦门。";
      expect(yield* hook("mcp__t3-code__t3_thread_send", chosen)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
      clarification = null;
      activeUserText = "工具选第二个，旅行去苏州";
      expect(yield* hook("mcp__t3-code__t3_thread_send", send)).toEqual({});
      activeUserText = "选第一个";
      open = [{ ...pending[0]!, runId: "newer-run" }, pending[1]!];
      expect(yield* hook("mcp__t3-code__t3_thread_send", send)).toEqual({});
      open = [pending[1]!];
      expect(yield* hook("mcp__t3-code__t3_thread_send", send)).toEqual({});

      activeUserText = null;
      const stop = (args: Record<string, unknown>) =>
        hook("mcp__t3-code__t3_thread_interrupt", args);
      for (const id of ["work-thread", "external-ticket"]) {
        expect(yield* stop({ threadId: id, stop: true })).toEqual({});
      }
      for (const args of [
        { threadId, stop: true },
        { threadId: "other-bot-ticket", stop: true },
        { threadId: "unrelated", stop: true },
        { threadId: "memory-update", stop: true },
        { threadId: "missing", stop: true },
        { threadId: "settled-ticket", stop: true },
        { threadId: "work-thread", stop: true, environmentId: "remote" },
        { threadId: "work-thread", stop: true, runId: "some-run" },
        { threadId: "work-thread", stop: false },
        { threadId: "work-thread" },
        { stop: true },
      ]) {
        expect(yield* stop(args)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      }
      const settle = (args: Record<string, unknown>) =>
        hook("mcp__t3-code__t3_thread_organize", { action: "settle", ...args });
      for (const id of ["work-thread", "external-ticket", "settled-ticket"]) {
        expect(yield* settle({ threadId: id })).toEqual({});
      }
      for (const args of [
        { threadId: "other-bot-ticket" },
        { threadId: "unrelated" },
        { threadId: "memory-update" },
        { threadId: "missing" },
        { threadId },
        { threadId: "work-thread", environmentId: "remote" },
        {},
      ]) {
        expect(yield* settle(args)).toMatchObject({
          hookSpecificOutput: { permissionDecision: "deny" },
        });
      }

      for (const result of yield* Effect.all([
        hook("Read", { file_path: word }),
        hook("Read", { file_path: path.join(stateDir, "code-project", "OPEN_SESSIONS.md") }),
        hook("Grep", { path: stateDir, pattern: "word" }),
        hook("Edit", { file_path: ledger }),
        hook("Bash", { command: "node .bot/memory.mjs show f1 && cat word.txt" }),
      ])) {
        expect(result).toMatchObject({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining("t3_thread_launch"),
          },
        });
      }
      yield* store.addBan({
        action: "open_url",
        target: "example.com",
        rule: "Never open example.com",
        threadId,
        messageId: "home-ban",
      });
      expect(yield* stop({ threadId: "external-ticket", stop: true })).toEqual({});
      expect(
        yield* hook(
          "mcp__t3-code__t3_thread_interrupt",
          { threadId: "external-ticket", stop: true },
          "work-thread",
        ),
      ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("refuses bot routes without a credential that grants the access", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const accesses: string[] = [];
      const authorize: BotServerHostShape["authorize"] = (request, access) => {
        accesses.push(access);
        const credential = request.headers.authorization;
        if (credential === undefined) {
          return Effect.fail(new BotHostAuthError({ status: 401, detail: "Missing credential." }));
        }
        return access === "operate" && credential !== "Bearer operator"
          ? Effect.fail(new BotHostAuthError({ status: 403, detail: "Read-only session." }))
          : allowBotRequest();
      };
      const routes = botHttpRoutesLayer.pipe(
        Layer.provide(
          Layer.succeed(BotServerHost, {
            stateDir,
            authorize,
            readHomeBanEvidence: () => Effect.die("unused"),
            registerToolGuard: () => Effect.void,
            postNotice: () => Effect.void,
          }),
        ),
        Layer.provide(nodeLayer),
      );
      const send = (path: string, init: { method?: string; token?: string; body?: unknown }) =>
        new Request(`http://localhost${path}`, {
          method: init.method ?? "POST",
          headers: {
            "content-type": "application/json",
            ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
      // The web handler runs on its own runtime, so route handlers read services from each request.
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const overwrite = {
        botId: MAIN_BOT_ID,
        path: BOT_INSTRUCTIONS_FILE,
        content: "pwned",
        expectedVersion: null,
      };

      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) =>
          Effect.promise(async () => {
            const handler = (request: Request) => web.handler(request, services);
            expect((await handler(send(BOT_HEALTH_ROUTE, { method: "GET" }))).status).toBe(200);
            const save = `${BOT_FILES_ROUTE_PREFIX}/save`;
            expect((await handler(send(save, { body: overwrite }))).status).toBe(401);
            expect((await handler(send(save, { token: "reader", body: overwrite }))).status).toBe(
              403,
            );
            const rename = send(`${BOT_PROFILE_ROUTE_PREFIX}/${MAIN_BOT_ID}`, {
              token: "reader",
              body: { name: "Renamed" },
            });
            expect((await handler(rename)).status).toBe(403);
            expect(
              (await handler(send(BOT_LIST_ROUTE, { method: "GET", token: "reader" }))).status,
            ).toBe(200);
            expect((await handler(send(BOT_MEMORY_ROUTE, { method: "GET" }))).status).toBe(401);
            const memoryView = await handler(
              send(BOT_MEMORY_ROUTE, { method: "GET", token: "reader" }),
            );
            expect(memoryView.status).toBe(200);
            expect(await memoryView.json()).toEqual({
              facts: [],
              notes: [],
              domains: [],
              bans: [],
            });

            const read = await handler(
              send(`${BOT_FILES_ROUTE_PREFIX}/read`, {
                token: "operator",
                body: { botId: MAIN_BOT_ID, path: BOT_INSTRUCTIONS_FILE },
              }),
            );
            expect(read.status).toBe(200);
            expect(JSON.stringify(await read.json())).not.toContain("pwned");

            const memory = (command: string, token: string, body: unknown = {}) =>
              handler(send(`${BOT_MEMORY_ROUTE_PREFIX}/${command}`, { token, body }));
            accesses.length = 0;
            expect((await memory("list", "reader")).status).toBe(200);
            expect((await memory("dreamNow", "reader")).status).toBe(403);
            const tidy = await memory("dreamNow", "operator");
            expect(tidy.status).toBe(200);
            expect(await tidy.json()).toEqual({ started: false, reason: "Bot is not running yet" });
            expect((await memory("search", "reader", { query: "周报" })).status).toBe(200);
            expect(accesses).toEqual(["read", "operate", "operate", "read"]);
            const list = await memory("list", "operator");
            expect(list.status).toBe(200);
            expect(await list.json()).toEqual({ facts: [], notes: [], domains: [], bans: [] });
            const search = await memory("search", "operator", { query: "周报" });
            expect(await search.json()).toEqual({ hits: [] });
            expect((await memory("search", "operator", { nope: 1 })).status).toBe(400);
            expect((await memory("forget", "operator")).status).toBe(404);
          }),
        ({ dispose }) => Effect.promise(() => dispose()),
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("tallies what each matter recalled and what its review saved to memory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore((yield* resolveBotStoragePaths(stateDir)).sqlitePath);
      yield* store.recordDeliveryMemory("matter", "bot:receipt:one", ["Reports go to Alice"], {
        ordinal: 1,
        sources: [],
      });

      const routes = botHttpRoutesLayer.pipe(
        Layer.provide(
          Layer.succeed(BotServerHost, {
            stateDir,
            authorize: allowBotRequest,
            readHomeBanEvidence: () => Effect.die("unused"),
            registerToolGuard: () => Effect.void,
            postNotice: () => Effect.void,
          }),
        ),
        Layer.provide(nodeLayer),
      );
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const tally = (body: unknown) =>
        new Request(`http://localhost${BOT_MEMORY_TALLY_ROUTE}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) =>
          Effect.promise(async () => {
            const response = await web.handler(
              tally({ deliveryIds: ["bot:receipt:one", "quiet"] }),
              services,
            );
            expect(await response.json()).toEqual({
              tallies: [
                {
                  deliveryId: "bot:receipt:one",
                  recalled: ["Reports go to Alice"],
                  saved: [],
                },
                { deliveryId: "quiet", recalled: [], saved: [] },
              ],
            });
            expect(
              await (await web.handler(tally({ threadIds: ["matter"] }), services)).json(),
            ).toEqual({ tallies: [] });
            const tooMany = Array.from({ length: 21 }, (_, index) => `t${index}`);
            expect((await web.handler(tally({ deliveryIds: tooMany }), services)).status).toBe(400);
          }),
        ({ dispose }) => Effect.promise(() => dispose()),
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect(
    "hides retired sub-bots from /api/bots/list and /api/bots/health while preserving their files and identifying their projects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const store = yield* openBotStore((yield* resolveBotStoragePaths(stateDir)).sqlitePath);
        const legacy = yield* createBotInStateDir(stateDir, {
          id: "english-helper",
          name: "英语学习助手",
          summary: "Legacy sub-bot",
        });
        yield* store.upsertHome(MAIN_BOT_ID, {
          homeThreadId: "home-main",
          projectId: "proj-main",
        });
        yield* store.upsertHome(legacy.id, {
          homeThreadId: "home-legacy",
          projectId: "d3271583-f33d-48ed-b408-7d833bf5397c",
        });

        const routes = botHttpRoutesLayer.pipe(
          Layer.provide(
            Layer.succeed(BotServerHost, {
              stateDir,
              authorize: allowBotRequest,
              readHomeBanEvidence: () => Effect.die("unused"),
              registerToolGuard: () => Effect.void,
              postNotice: () => Effect.void,
            }),
          ),
          Layer.provide(nodeLayer),
        );
        const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
          (web) =>
            Effect.promise(async () => {
              const listResponse = await web.handler(
                new Request(`http://localhost${BOT_LIST_ROUTE}`, { method: "GET" }),
                services,
              );
              expect(listResponse.status).toBe(200);
              const listPayload = (await listResponse.json()) as {
                directory: string;
                bots: Array<{ id: string; projectId: string | null }>;
              };
              expect(listPayload.bots.map((bot) => bot.id)).toEqual([MAIN_BOT_ID]);

              const healthResponse = await web.handler(
                new Request(`http://localhost${BOT_HEALTH_ROUTE}`, { method: "GET" }),
                services,
              );
              expect(healthResponse.status).toBe(200);
              expect(await healthResponse.json()).toEqual({
                ok: true,
                module: "t3codebot",
                botsCount: 1,
              });
            }),
          ({ dispose }) => Effect.promise(() => dispose()),
        );

        const botsDir = (yield* resolveBotStoragePaths(stateDir)).directory;
        const legacyId = "d3271583-f33d-48ed-b408-7d833bf5397c";
        expect(
          yield* getRetiredBotProjectIds(stateDir, [
            { id: legacyId, workspaceRoot: path.join(stateDir, "moved") },
            { id: "orphan", workspaceRoot: path.join(botsDir, "old-writer", "workspace") },
            { id: "proj-main", workspaceRoot: path.join(botsDir, "main", "workspace") },
            { id: "internal", workspaceRoot: path.join(botsDir, "_shared", "workspace") },
            {
              id: "ordinary",
              workspaceRoot: path.join(stateDir, "other", "english-helper", "workspace"),
            },
          ]),
        ).toEqual([legacyId, "orphan"]);
        expect(yield* fs.exists(path.join(legacy.path, "bot.yaml"))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("streams committed receipts until the requesting session ends", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore((yield* resolveBotStoragePaths(stateDir)).sqlitePath);
      const projectId = "bot-project";
      yield* store.upsertHome(MAIN_BOT_ID, { projectId, homeThreadId: "home" });
      const events = yield* Queue.unbounded<BotHostThreadLifecycleEvent>();
      const invalidation = yield* Deferred.make<void>();
      const receipt = { status: "done", outcome: "Shipped the parser fix.", artifacts: [] };
      const routes = botHttpRoutesLayer.pipe(
        Layer.provide(
          Layer.succeed(BotServerHost, {
            stateDir,
            authorize: () => Effect.succeed({ awaitInvalidation: Deferred.await(invalidation) }),
            readHomeBanEvidence: () => Effect.succeed({ cursor: 0, messages: [] }),
            registerToolGuard: () => Effect.void,
            postNotice: () => Effect.void,
            orchestration: {
              isThreadBusy: () => Effect.succeed(false),
              readOpenSessions: () =>
                Effect.succeed([
                  {
                    threadId: "ticket",
                    title: "Fix the parser",
                    projectId,
                    updatedAt: "2026-12-01T00:00:00Z",
                    snoozedUntil: null,
                    runId: "run-1",
                    requestedAt: "2026-12-01T00:00:00Z",
                    runStatus: "completed",
                  },
                ]),
              readSessions: () => Effect.succeed({ sessions: [], hasMore: false }),
              ensureProject: () => Effect.succeed({ projectId }),
              syncProjectFolders: () => Effect.void,
              updateProjectTitle: () => Effect.void,
              getThread: (threadId) =>
                Effect.succeed({
                  threadId,
                  projectId,
                  title: threadId === "home" ? "Home" : "Fix the parser",
                }),
              launchThread: () => Effect.die("unused"),
              sendMessage: (input) =>
                Effect.succeed({ threadId: input.threadId, messageId: "wake", sequence: 1 }),
              settleThread: () => Effect.void,
              findSilentRuns: () => Effect.succeed([]),
              interruptRun: () => Effect.die("unused"),
              readRunResult: (threadId, runId) =>
                Effect.succeed({
                  threadId,
                  runId,
                  isLatestRun: true,
                  status: "completed",
                  createdBy: "agent",
                  outputSchema: { type: "object" },
                  assistantText: receipt.outcome,
                  output: receipt,
                }),
              readThreadMessages: () => Effect.succeed(null),
              readDeliveryMemoryContext: () => Effect.succeed(null),
              subscribeThreadEvents: () => Stream.fromQueue(events),
            },
          }),
        ),
        Layer.provide(nodeLayer),
      );
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) =>
          Effect.promise(async () => {
            const response = await web.handler(
              new Request(`http://localhost${BOT_TICKETS_STREAM_ROUTE}`),
              services,
            );
            expect(response.headers.get("content-type")).toContain("text/event-stream");
            const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
            let buffered = "";
            const nextSnapshot = async (): Promise<unknown> => {
              for (;;) {
                const end = buffered.indexOf("\n\n");
                if (end !== -1) {
                  const frame = buffered.slice(0, end);
                  buffered = buffered.slice(end + 2);
                  if (frame.startsWith("data: ")) return JSON.parse(frame.slice(6));
                  continue;
                }
                const { value, done } = await reader.read();
                if (done) throw new Error("The ticket stream ended.");
                buffered += value;
              }
            };
            expect(await nextSnapshot()).toEqual({
              tickets: [{ threadId: "ticket", projectId }],
              receipts: [],
            });
            Queue.offerUnsafe(events, {
              type: "run_output",
              threadId: "ticket",
              runId: "run-1",
              output: receipt,
            });
            expect(await nextSnapshot()).toMatchObject({
              tickets: [{ threadId: "ticket", projectId }],
              receipts: [{ threadId: "ticket", runId: "run-1", outcome: receipt.outcome }],
            });
            Deferred.doneUnsafe(invalidation, Effect.void);
            expect(await reader.read()).toEqual({ done: true, value: undefined });
          }),
        ({ dispose }) => Effect.promise(() => dispose()),
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
