import { runBotScheduleCommand } from "./schedules.ts";
import {
  BOT_SCHEDULES_ROUTE,
  BotSchedulesRequestSchema,
  BotScheduleUpdateSchema,
  BotSchedulesResponseSchema,
} from "../contracts.ts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  BOT_FILE_COMMANDS,
  BOT_FILES_ROUTE_PREFIX,
  BOT_ACTIVITY_ROUTE,
  BOT_ACTIVITY_DAY_ROUTE,
  BotActivityDayRequestSchema,
  BotActivityDayPageSchema,
  BotActivityRequestSchema,
  BotActivityPageSchema,
  BotTicketsSnapshotSchema,
  BOT_MEMORY_COMMANDS,
  BOT_MEMORY_ROUTE_PREFIX,
  BOT_HEALTH_ROUTE,
  BOT_MEMORY_TALLY_ROUTE,
  BotMemoryTallyRequestSchema,
  BotMemoryTallyResponseSchema,
  BOT_SESSION_RECEIPTS_ROUTE,
  BOT_TICKETS_STREAM_ROUTE,
  BotSessionReceiptsResponseSchema,
  BOT_SESSIONS_ROUTE,
  BotSessionsRequestSchema,
  BotSessionsResponseSchema,
  BOT_HOME_ROUTE_PREFIX,
  BOT_LIST_ROUTE,
  BOT_MEMORY_ROUTE,
  BotMemoryViewSchema,
  BOT_PROFILE_ROUTE_PREFIX,
  BOT_SKILL_COMMANDS,
  BOT_SKILLS_ROUTE_PREFIX,
  BOT_WORKING_FOLDERS_ROUTE_PREFIX,
  BotUpdateProfileRequestSchema,
  BotUpdateWorkingFoldersRequestSchema,
  MAIN_BOT_ID,
  type BotHealthResponse,
} from "../contracts.ts";
import { makeHomeToolPolicy } from "./banGuard.ts";
import { makeBanPolicy } from "./banPolicy.ts";
import { makeBotFileService } from "./botFiles.ts";
import { BotStore, openBotStore, type BotHome } from "./db.ts";
import { startBotEventSyncWorker } from "./eventSync.ts";
import { ensureBotHome, type BotHomeDeps } from "./home.ts";
import { checkHomeChoice, readHomeChoiceMenu } from "./homeChoice.ts";
import { makeOpenHomeRouting } from "./homeRouting.ts";
import { verifyHomeDirect } from "./homeDirectVerification.ts";
import { makeHomeNoticeDelivery } from "./homeNotices.ts";
import { readBotMemoryView } from "./memoryView.ts";
import { BotServerHost, type BotRequestAccess } from "./host.ts";
import { refreshBotsForSkills } from "./instructions.ts";
import {
  canControlHomeTicket,
  readTicketsSnapshot,
  writeOpenSessionLedger,
} from "./openSessions.ts";
import { updateBotProfile } from "./profile.ts";
import { ensureMainBotInStateDir, listStateDirBots } from "./registry.ts";
import { MEMORY_CLI_PATH, writeMemoryCli } from "./memoryCli.ts";
import { exportMemory } from "./memoryExport.ts";
import { importLegacyMemory } from "./memoryImport.ts";
import { makeDream } from "./dream.ts";
import { runMemoryCommand } from "./memoryCommands.ts";
import { makeSkillReview } from "./skillReview.ts";
import { botSkillRoots } from "./skillRoots.ts";
import { installBuiltinSkills, runSkillCommand, type SkillCommandDeps } from "./skills.ts";
import { resolveBotStoragePaths } from "./storage.ts";
import { BOT_HOME_DISPATCH_INSTRUCTIONS } from "./template.ts";
import { updateBotWorkingFolders } from "./workingFolders.ts";

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
} as const;

// Cloudflare closes a stream after about 100 idle seconds.
const HEARTBEAT_INTERVAL = Duration.seconds(20);

export const createBotHealthPayload = (botsCount = 0): BotHealthResponse => ({
  ok: true,
  module: "t3codebot",
  botsCount,
});

function jsonOk(payload: unknown, status = 200) {
  return HttpServerResponse.jsonUnsafe(payload, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

function jsonError(message: string, status = 400) {
  return HttpServerResponse.jsonUnsafe(
    { ok: false, error: message },
    {
      status,
      headers: NO_STORE_HEADERS,
    },
  );
}

function parseBotIdParam(originalUrl: string, routePrefix: string): string | null {
  const pathname = new URL(originalUrl, "http://localhost").pathname;
  const prefix = `${routePrefix}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).replace(/\/+$/, "");
  return rest && !rest.includes("/") ? decodeURIComponent(rest) : null;
}

/** The `<command>` of `<routePrefix>/<command>`; commands may hold one slash (`suggestions/accept`). */
function parseCommandParam(originalUrl: string, routePrefix: string): string | null {
  const pathname = new URL(originalUrl, "http://localhost").pathname;
  const prefix = `${routePrefix}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).replace(/\/+$/, "");
  return rest ? decodeURIComponent(rest) : null;
}

const decodeUpdateWorkingFoldersRequest = Schema.decodeUnknownEffect(
  BotUpdateWorkingFoldersRequestSchema,
);
const decodeUpdateProfileRequest = Schema.decodeUnknownEffect(BotUpdateProfileRequestSchema);
const decodeSessionsRequest = Schema.decodeUnknownEffect(BotSessionsRequestSchema);
const encodeSessionsResponse = Schema.encodeEffect(BotSessionsResponseSchema);
const encodeReceiptsResponse = Schema.encodeEffect(BotSessionReceiptsResponseSchema);
const encodeSchedulesResponse = Schema.encodeEffect(BotSchedulesResponseSchema);
const decodeMemoryTallyRequest = Schema.decodeUnknownEffect(BotMemoryTallyRequestSchema);
const isLegacyMemoryTallyRequest = Schema.is(
  Schema.Struct({
    threadIds: BotMemoryTallyRequestSchema.fields.deliveryIds,
    deliveryIds: Schema.optional(Schema.Never),
  }),
);
const encodeMemoryTallyResponse = Schema.encodeEffect(BotMemoryTallyResponseSchema);
const encodeMemoryView = Schema.encodeEffect(BotMemoryViewSchema);
const encodeTicketsSnapshot = Schema.encodeEffect(BotTicketsSnapshotSchema);
const decodeActivityRequest = Schema.decodeUnknownEffect(BotActivityRequestSchema);
const encodeActivityPage = Schema.encodeEffect(BotActivityPageSchema);
const decodeActivityDayRequest = Schema.decodeUnknownEffect(BotActivityDayRequestSchema);
const encodeActivityDayPage = Schema.encodeEffect(BotActivityDayPageSchema);

/**
 * Single mount point for all bot HTTP routes under `/api/bots/*`.
 * Mounted via `apps/server/src/botHostAdapter.ts` so upstream `server.ts` stays minimal.
 */
export const botHttpRoutesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* BotServerHost;
    const { stateDir } = host;
    const path = yield* Path.Path;
    const paths = yield* resolveBotStoragePaths(stateDir);
    const mainBotPath = path.join(paths.directory, MAIN_BOT_ID);
    const workspace = path.join(mainBotPath, "workspace");
    const sharedStore = yield* Effect.serviceOption(BotStore);
    const store =
      sharedStore._tag === "Some" ? sharedStore.value : yield* openBotStore(paths.sqlitePath);

    const ticketsChanged = yield* Effect.acquireRelease(
      PubSub.sliding<void>({ capacity: 1, replay: 1 }),
      PubSub.shutdown,
    );
    const publishTicketsChanged = PubSub.publish(ticketsChanged, undefined).pipe(Effect.asVoid);
    yield* publishTicketsChanged;
    const homeDeps: BotHomeDeps | null =
      host.orchestration === undefined
        ? null
        : { stateDir, store, orchestration: host.orchestration, publishTicketsChanged };
    // Two clients opening Home at once must not launch two Home threads.
    const homeLock = yield* Semaphore.make(1);

    // Concurrent first requests must not write the main bot's directory twice.
    const mainBotLock = yield* Semaphore.make(1);
    const refreshInstructions = mainBotLock
      .withPermit(ensureMainBotInStateDir(stateDir, store))
      .pipe(Effect.asVoid);
    const ensureMainBot = refreshInstructions.pipe(
      Effect.catchCause((cause) => Effect.logWarning("bot main bot creation failed", { cause })),
    );
    const bans =
      homeDeps === null
        ? null
        : makeBanPolicy({
            store,
            lock: yield* Semaphore.make(1),
            readEvidence: host.readHomeBanEvidence,
            postNotice: host.postNotice,
            refreshInstructions: refreshInstructions.pipe(
              Effect.orDie,
              Effect.provide(yield* Effect.context<FileSystem.FileSystem | Path.Path>()),
            ),
          });
    if (bans !== null && homeDeps !== null) {
      const checkHomeTool = makeHomeToolPolicy(
        path,
        workspace,
        botSkillRoots(path, { id: MAIN_BOT_ID, path: mainBotPath }),
        MEMORY_CLI_PATH,
        (threadId, action) => canControlHomeTicket(homeDeps, threadId, action),
      );
      yield* host.registerToolGuard(
        (input) =>
          Effect.gen(function* () {
            if (input.toolName !== undefined) {
              const home = yield* store.getHome(MAIN_BOT_ID);
              if (home?.homeThreadId === input.threadId) {
                const denial =
                  (yield* checkHomeTool(input.toolName, input.toolInput)) ??
                  (yield* checkHomeChoice(
                    homeDeps,
                    input.threadId,
                    input.toolName,
                    input.toolInput,
                  ));
                if (denial !== null) return denial;
              }
            }
            return yield* bans.checkBotPermission(input);
          }).pipe(Effect.orDie),
        (threadId) =>
          store.getHome(MAIN_BOT_ID).pipe(
            Effect.map((home) =>
              home?.homeThreadId === threadId ? BOT_HOME_DISPATCH_INSTRUCTIONS : "",
            ),
            Effect.orElseSucceed(() => ""),
          ),
        makeOpenHomeRouting(
          store,
          host.orchestration,
          (ids) => store.hasHomeDeliveryNotices(ids).pipe(Effect.orElseSucceed(() => false)),
          (source, draft, runtime) =>
            runtime
              ? verifyHomeDirect(host.orchestration, { source, draft, runtime })
              : Effect.succeed({ kind: "unresolved" }),
          (homeId, source) =>
            readHomeChoiceMenu(homeDeps, homeId, source).pipe(Effect.orElseSucceed(() => null)),
        ),
      );
    }
    yield* ensureMainBot;

    yield* importLegacyMemory(paths.directory, store).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("bot legacy memory migration will retry on startup", { cause }),
      ),
    );
    yield* exportMemory({ stateDir, store }, "all").pipe(
      Effect.catchCause((cause) => Effect.logWarning("bot memory export failed", { cause })),
    );
    yield* writeMemoryCli(workspace).pipe(
      Effect.catchCause((cause) => Effect.logWarning("bot memory CLI write failed", { cause })),
    );

    const botFiles = yield* makeBotFileService(
      stateDir,
      ensureMainBot.pipe(
        Effect.andThen(
          refreshBotsForSkills({ stateDir, store, orchestration: host.orchestration }),
        ),
      ),
    );

    // Background review of chats; its timers and loop live as long as this layer.
    const skillReview = homeDeps === null ? undefined : yield* makeSkillReview(homeDeps);
    const dream = homeDeps === null ? undefined : yield* makeDream(homeDeps);

    const skillDeps: SkillCommandDeps = {
      stateDir,
      store,
      ...(skillReview === undefined ? {} : { skillReview }),
      ...(homeDeps === null
        ? {}
        : {
            orchestration: homeDeps.orchestration,
            ensureHome: (botId: string) => homeLock.withPermits(1)(ensureBotHome(homeDeps, botId)),
          }),
    };
    // The shipped skill and the Skills section reach bots made before they existed.
    yield* installBuiltinSkills(skillDeps).pipe(
      Effect.andThen(
        refreshBotsForSkills({
          stateDir,
          store,
          ...(host.orchestration !== undefined ? { orchestration: host.orchestration } : {}),
        }),
      ),
      Effect.catchCause((cause) => Effect.logWarning("bot skills startup failed", { cause })),
    );

    if (homeDeps !== null) {
      yield* writeOpenSessionLedger(homeDeps).pipe(
        Effect.catchCause((cause) => Effect.logWarning("bot ledger startup failed", { cause })),
      );
      const notices = yield* makeHomeNoticeDelivery(homeDeps);
      yield* notices.start;
      yield* startBotEventSyncWorker(homeDeps, skillReview, notices, dream, bans ?? undefined);
      // Best effort so the first click opens instantly; the sidebar retries on demand.
      yield* homeLock
        .withPermits(1)(ensureBotHome(homeDeps, MAIN_BOT_ID))
        .pipe(
          Effect.catchCause((cause) => Effect.logWarning("bot main Home warmup failed", { cause })),
          Effect.forkScoped,
        );
    }

    // The host's own routes sit behind its auth; these mount beside them, so they check here.
    const addAuthorizedRoute = <E, R>(
      access: BotRequestAccess,
      method: "GET" | "POST",
      path: HttpRouter.PathInput,
      handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    ) =>
      HttpRouter.add(method, path, (request) =>
        host.authorize(request, access).pipe(
          Effect.matchEffect({
            onFailure: (error) => Effect.succeed(jsonError(error.detail, error.status)),
            onSuccess: () => handler,
          }),
        ),
      );

    const healthRoute = HttpRouter.add(
      "GET",
      BOT_HEALTH_ROUTE,
      Effect.gen(function* () {
        const { bots } = yield* listStateDirBots(stateDir);
        return jsonOk(createBotHealthPayload(bots.filter((bot) => bot.id === MAIN_BOT_ID).length));
      }),
    );

    const sessionsRoute = addAuthorizedRoute(
      "read",
      "POST",
      BOT_SESSIONS_ROUTE,
      Effect.gen(function* () {
        if (homeDeps === null) return jsonError("Bot orchestration is unavailable.", 503);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* request.json.pipe(
          Effect.flatMap(decodeSessionsRequest),
          Effect.option,
        );
        if (input._tag === "None") return jsonError("Invalid session query.");
        const mainHome = yield* store.getHome(MAIN_BOT_ID);
        const projectIds = mainHome?.projectId == null ? [] : [mainHome.projectId];
        const parent = yield* homeDeps.orchestration.getThread(input.value.parentThreadId);
        const dispatches = yield* store.activity.dispatchParents();
        if (
          parent === null ||
          (!projectIds.includes(parent.projectId) &&
            !dispatches.some((d) => d.threadId === parent.threadId))
        )
          return jsonError("Session not found.", 404);
        const result = yield* homeDeps.orchestration.readSessions({
          ...input.value,
          projectIds,
          dispatches,
        });
        return jsonOk(yield* encodeSessionsResponse(result));
      }).pipe(
        Effect.catchTags({
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const receiptsRoute = addAuthorizedRoute(
      "read",
      "GET",
      BOT_SESSION_RECEIPTS_ROUTE,
      Effect.gen(function* () {
        if (homeDeps === null) return jsonError("Bot orchestration is unavailable.", 503);
        const snapshot = yield* readTicketsSnapshot(homeDeps);
        const request = yield* HttpServerRequest.HttpServerRequest;
        return jsonOk(
          new URL(request.originalUrl, "http://localhost").searchParams.has("tickets")
            ? yield* encodeTicketsSnapshot(snapshot)
            : yield* encodeReceiptsResponse(snapshot.receipts),
        );
      }).pipe(
        Effect.catchTags({
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const ticketsStreamRoute = HttpRouter.add("GET", BOT_TICKETS_STREAM_ROUTE, (request) =>
      host.authorize(request, "read").pipe(
        Effect.match({
          onFailure: (error) => jsonError(error.detail, error.status),
          onSuccess: ({ awaitInvalidation }) => {
            if (homeDeps === null) return jsonError("Bot orchestration is unavailable.", 503);
            const snapshots = Stream.fromPubSub(ticketsChanged).pipe(
              Stream.mapEffect(() =>
                readTicketsSnapshot(homeDeps).pipe(
                  Effect.flatMap(encodeTicketsSnapshot),
                  Effect.map((snapshot) => `data: ${JSON.stringify(snapshot)}\n\n`),
                ),
              ),
              Stream.changes,
              Stream.catch((error) =>
                Stream.fromEffect(Effect.logWarning("bot ticket stream ended", { error })).pipe(
                  Stream.drain,
                ),
              ),
            );
            const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(Stream.map(() => ": ping\n\n"));
            return HttpServerResponse.stream(
              snapshots.pipe(
                Stream.merge(heartbeat, { haltStrategy: "left" }),
                Stream.interruptWhen(awaitInvalidation),
                Stream.encodeText,
              ),
              {
                contentType: "text/event-stream",
                // no-transform keeps compression from buffering the stream.
                headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
              },
            );
          },
        }),
      ),
    );

    const activityRoute = addAuthorizedRoute(
      "read",
      "POST",
      BOT_ACTIVITY_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* request.json.pipe(
          Effect.flatMap(decodeActivityRequest),
          Effect.option,
        );
        if (input._tag === "None") return jsonError("Invalid activity query.");
        return jsonOk(
          yield* store.activity.list(input.value).pipe(Effect.flatMap(encodeActivityPage)),
        );
      }).pipe(
        Effect.catchTags({
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const activityDayRoute = addAuthorizedRoute(
      "read",
      "POST",
      BOT_ACTIVITY_DAY_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* request.json.pipe(
          Effect.flatMap(decodeActivityDayRequest),
          Effect.option,
        );
        if (input._tag === "None") return jsonError("Invalid activity day query.");
        const page = yield* store.activity.day(
          input.value,
          host.orchestration?.readActivityDayEvidence,
        );
        return jsonOk(yield* encodeActivityDayPage(page));
      }).pipe(
        Effect.catchTags({
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const memoryTallyRoute = addAuthorizedRoute(
      "read",
      "POST",
      BOT_MEMORY_TALLY_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.option);
        if (body._tag === "None") return jsonError("Invalid memory tally query.");
        const input = yield* decodeMemoryTallyRequest(body.value).pipe(Effect.option);
        if (input._tag === "None" && isLegacyMemoryTallyRequest(body.value)) {
          return jsonOk({ tallies: [] });
        }
        if (input._tag === "None") return jsonError("Invalid memory tally query.");
        const tallies = yield* store.readDeliveryTallies(input.value.deliveryIds);
        return jsonOk(yield* encodeMemoryTallyResponse({ tallies }));
      }).pipe(
        Effect.catchTags({
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const listBotsRoute = addAuthorizedRoute(
      "read",
      "GET",
      BOT_LIST_ROUTE,
      Effect.gen(function* () {
        yield* ensureMainBot;
        let homes = yield* store
          .getHomesByBot()
          .pipe(Effect.orElseSucceed(() => new Map<string, BotHome>()));
        if (homeDeps !== null && homes.get(MAIN_BOT_ID)?.projectId == null) {
          yield* homeLock
            .withPermits(1)(ensureBotHome(homeDeps, MAIN_BOT_ID))
            .pipe(Effect.catchCause(() => Effect.void));
          homes = yield* store
            .getHomesByBot()
            .pipe(Effect.orElseSucceed(() => new Map<string, BotHome>()));
        }
        const listed = yield* listStateDirBots(stateDir, homes);
        const bots = listed.bots.filter((bot) => bot.id === MAIN_BOT_ID);
        return jsonOk({ directory: listed.directory, bots });
      }),
    );

    const memoryViewRoute = addAuthorizedRoute(
      "read",
      "GET",
      BOT_MEMORY_ROUTE,
      readBotMemoryView(paths.sqlitePath).pipe(
        Effect.flatMap(encodeMemoryView),
        Effect.map((view) => jsonOk(view)),
        Effect.catchTags({
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/home/:botId
    const homeRoute = addAuthorizedRoute(
      "operate",
      "POST",
      `${BOT_HOME_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const botId = parseBotIdParam(request.originalUrl, BOT_HOME_ROUTE_PREFIX);
        if (botId === null) return jsonError("Missing botId.", 400);
        if (homeDeps === null) return jsonError("Bot orchestration is unavailable.", 503);
        const home = yield* homeLock.withPermits(1)(ensureBotHome(homeDeps, botId));
        return jsonOk({ home });
      }).pipe(
        Effect.catchTags({
          BotNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/working-folders/:botId (POST stays within T3's CORS allowed methods).
    const workingFoldersRoute = addAuthorizedRoute(
      "operate",
      "POST",
      `${BOT_WORKING_FOLDERS_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const botId = parseBotIdParam(request.originalUrl, BOT_WORKING_FOLDERS_ROUTE_PREFIX);
        if (botId === null) return jsonError("Missing botId.", 400);
        const rawBody = yield* request.json.pipe(Effect.option);
        if (rawBody._tag === "None") return jsonError("Invalid JSON request body.", 400);
        const decoded = yield* decodeUpdateWorkingFoldersRequest(rawBody.value).pipe(Effect.option);
        if (decoded._tag === "None") {
          return jsonError("Expected { workingFolders: string[] }.", 400);
        }
        yield* ensureMainBot;
        const bot = yield* homeLock.withPermits(1)(
          updateBotWorkingFolders(
            {
              stateDir,
              store,
              ...(host.orchestration !== undefined ? { orchestration: host.orchestration } : {}),
            },
            botId,
            decoded.value.workingFolders,
          ),
        );
        return jsonOk({ bot });
      }).pipe(
        Effect.catchTags({
          BotNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          BotWorkingFoldersValidationError: (error) =>
            Effect.succeed(jsonError(error.message, 400)),
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotCreateIoError: (error) => Effect.succeed(jsonError(error.message, 500)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/profile/:botId (POST stays within T3's CORS allowed methods).
    const profileRoute = addAuthorizedRoute(
      "operate",
      "POST",
      `${BOT_PROFILE_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const botId = parseBotIdParam(request.originalUrl, BOT_PROFILE_ROUTE_PREFIX);
        if (botId === null) return jsonError("Missing botId.", 400);
        const rawBody = yield* request.json.pipe(Effect.option);
        if (rawBody._tag === "None") return jsonError("Invalid JSON request body.", 400);
        const decoded = yield* decodeUpdateProfileRequest(rawBody.value).pipe(Effect.option);
        if (decoded._tag === "None") {
          return jsonError("Expected { name?: string, summary?: string }.", 400);
        }
        yield* ensureMainBot;
        const bot = yield* homeLock.withPermits(1)(
          updateBotProfile(
            {
              stateDir,
              store,
              ...(host.orchestration !== undefined ? { orchestration: host.orchestration } : {}),
            },
            botId,
            decoded.value,
          ),
        );
        return jsonOk({ bot });
      }).pipe(
        Effect.catchTags({
          BotNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          BotProfileValidationError: (error) => Effect.succeed(jsonError(error.message, 400)),
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotCreateIoError: (error) => Effect.succeed(jsonError(error.message, 500)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/skills/<command>: skill list, history, edits, and suggestions.
    const skillsRoute = addAuthorizedRoute(
      "operate",
      "POST",
      `${BOT_SKILLS_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const command = parseCommandParam(request.originalUrl, BOT_SKILLS_ROUTE_PREFIX);
        if (command === null || !Object.values<string>(BOT_SKILL_COMMANDS).includes(command)) {
          return jsonError("Unknown skill command.", 404);
        }
        const rawBody = yield* request.json.pipe(Effect.option);
        if (rawBody._tag === "None") return jsonError("Invalid JSON request body.", 400);
        yield* ensureMainBot;
        return jsonOk(yield* runSkillCommand(skillDeps, command, rawBody.value));
      }).pipe(
        Effect.catchTags({
          SkillValidationError: (error) => Effect.succeed(jsonError(error.message, 400)),
          SkillNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          BotNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          SkillConflictError: (error) => Effect.succeed(jsonError(error.message, 409)),
          SkillUnavailableError: (error) => Effect.succeed(jsonError(error.message, 503)),
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotCreateIoError: (error) => Effect.succeed(jsonError(error.message, 500)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/files/<command>: a bot's instructions and memory files.
    const filesRoute = addAuthorizedRoute(
      "operate",
      "POST",
      `${BOT_FILES_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const command = parseCommandParam(request.originalUrl, BOT_FILES_ROUTE_PREFIX);
        if (command === null || !Object.values<string>(BOT_FILE_COMMANDS).includes(command)) {
          return jsonError("Unknown file command.", 404);
        }
        const rawBody = yield* request.json.pipe(Effect.option);
        if (rawBody._tag === "None") return jsonError("Invalid JSON request body.", 400);
        yield* ensureMainBot;
        return jsonOk(yield* botFiles.command(command, rawBody.value));
      }).pipe(
        Effect.catchTags({
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
          BotFileValidationError: (error) => Effect.succeed(jsonError(error.message, 400)),
          BotNotFoundError: (error) => Effect.succeed(jsonError(error.message, 404)),
          BotFileConflictError: (error) => Effect.succeed(jsonError(error.message, 409)),
          BotCreateIoError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    // POST /api/bots/memory/<command>: Settings reads memory; dreamNow starts the tidy-up.
    const memoryRoute = HttpRouter.add(
      "POST",
      `${BOT_MEMORY_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const command = parseCommandParam(request.originalUrl, BOT_MEMORY_ROUTE_PREFIX);
        yield* host.authorize(
          request,
          command === BOT_MEMORY_COMMANDS.dreamNow ? "operate" : "read",
        );
        if (command === null || !Object.values<string>(BOT_MEMORY_COMMANDS).includes(command)) {
          return jsonError("Unknown memory command.", 404);
        }
        const rawBody = yield* request.json.pipe(Effect.option);
        if (rawBody._tag === "None") return jsonError("Invalid JSON request body.", 400);
        return jsonOk(
          yield* runMemoryCommand(
            { store, orchestration: host.orchestration, dream },
            command,
            rawBody.value,
          ),
        );
      }).pipe(
        Effect.catchTags({
          BotFileValidationError: (error) => Effect.succeed(jsonError(error.message, 400)),
          BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
          BotHostAuthError: (error) => Effect.succeed(jsonError(error.detail, error.status)),
          BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
        }),
      ),
    );

    const scheduleRoute = (update: boolean) =>
      addAuthorizedRoute(
        "operate",
        "POST",
        update ? `${BOT_SCHEDULES_ROUTE}/update` : BOT_SCHEDULES_ROUTE,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const input = yield* request.json.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                update ? BotScheduleUpdateSchema : BotSchedulesRequestSchema,
              ),
            ),
            Effect.option,
          );
          if (input._tag === "None") return jsonError("Invalid scheduled task command.");
          const result = yield* runBotScheduleCommand(host, store, input.value);
          return jsonOk(yield* encodeSchedulesResponse(result));
        }).pipe(
          Effect.catchTags({
            BotHostError: (error) => Effect.succeed(jsonError(error.message, 502)),
            BotStoreError: (error) => Effect.succeed(jsonError(error.message, 500)),
          }),
        ),
      );

    return Layer.mergeAll(
      scheduleRoute(false),
      scheduleRoute(true),
      healthRoute,
      sessionsRoute,
      receiptsRoute,
      ticketsStreamRoute,
      activityRoute,
      activityDayRoute,
      memoryTallyRoute,
      listBotsRoute,
      memoryViewRoute,
      homeRoute,
      workingFoldersRoute,
      profileRoute,
      skillsRoute,
      filesRoute,
      memoryRoute,
    );
  }),
);
