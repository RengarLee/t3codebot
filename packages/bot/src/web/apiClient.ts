import {
  BOT_SCHEDULES_ROUTE,
  BotSchedulesResponseSchema,
  type BotScheduleUpdate,
} from "../contracts.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  BOT_FILE_COMMANDS,
  BOT_FILES_ROUTE_PREFIX,
  BOT_LIST_ROUTE,
  BOT_MEMORY_ROUTE_PREFIX,
  BotMemorySearchResponseSchema,
  BotMemorySourceResponseSchema,
  BotDreamNowResponseSchema,
  BOT_MEMORY_TALLY_ROUTE,
  BotMemoryTallyResponseSchema,
  BOT_MEMORY_ROUTE,
  BOT_ACTIVITY_DAY_ROUTE,
  BotActivityDayPageSchema,
  type BotActivityDayRequest,
  BOT_SESSIONS_ROUTE,
  BOT_SESSION_RECEIPTS_ROUTE,
  BOT_TICKETS_STREAM_ROUTE,
  BotTicketsSnapshotSchema,
  type BotTicketsSnapshot,
  BotSessionReceiptsResponseSchema,
  BotSessionsResponseSchema,
  type BotSessionsRequest,
  BOT_HOME_ROUTE_PREFIX,
  BOT_PROFILE_ROUTE_PREFIX,
  BOT_SKILL_COMMANDS,
  BOT_SKILLS_ROUTE_PREFIX,
  BOT_WORKING_FOLDERS_ROUTE_PREFIX,
  BotEnsureHomeResponseSchema,
  BotFileResponseSchema,
  BotListResponseSchema,
  BotMemoryViewSchema,
  BotUpdateProfileResponseSchema,
  BotUpdateWorkingFoldersResponseSchema,
  SkillDeleteRequestSchema,
  SkillHistoryResponseSchema,
  SkillListResponseSchema,
  SkillReviewNowResponseSchema,
  SkillReviewSettingsResponseSchema,
  SkillRestoreRequestSchema,
  SkillRevisionResponseSchema,
  SkillSaveRequestSchema,
  SkillSuggestionDecisionResponseSchema,
  SkillSuggestionsResponseSchema,
  SkillWriteResponseSchema,
  type BotFileCommand,
  type BotFilePath,
  type BotFileSaveRequest,
  type BotSkillCommand,
  type BotEnsureHomeResponse,
  type BotListResponse,
  type BotMemoryView,
  type BotUpdateProfileRequest,
  type BotUpdateProfileResponse,
  type BotUpdateWorkingFoldersResponse,
  type SkillRef,
  type SkillScope,
} from "../contracts.ts";

export interface BotApiClientOptions {
  readonly httpBaseUrl?: string | null | undefined;
  readonly signal?: AbortSignal | undefined;
}

const BOT_STATE_CHANGED_EVENT = "t3codebot:server_state_changed";
const localListeners = new Set<() => void>();

export function notifyBotsServerStateChanged(): void {
  for (const listener of localListeners) {
    listener();
  }
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new Event(BOT_STATE_CHANGED_EVENT));
    } catch {
      // Ignore synthetic environments without Event dispatch support.
    }
  }
}

export function subscribeBotsServerStateChanged(listener: () => void): () => void {
  localListeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      localListeners.delete(listener);
    };
  }
  window.addEventListener(BOT_STATE_CHANGED_EVENT, listener);
  return () => {
    localListeners.delete(listener);
    window.removeEventListener(BOT_STATE_CHANGED_EVENT, listener);
  };
}

type BotHttpFetch = (
  baseUrl: string | null,
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

let fetchFromServer: BotHttpFetch | undefined;

export function configureBotHttpFetch(fetch: BotHttpFetch): void {
  fetchFromServer = fetch;
}

function botHttpLayer(httpBaseUrl: string | null | undefined) {
  const fetch = fetchFromServer;
  return Layer.merge(
    FetchHttpClient.layer,
    fetch
      ? Layer.succeed(FetchHttpClient.Fetch, (input, init) =>
          fetch(httpBaseUrl ?? null, input, init),
        )
      : Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }),
  );
}

function buildBotUrl(route: string, httpBaseUrl?: string | null): string {
  const base = httpBaseUrl?.trim().replace(/\/+$/, "");
  return base ? `${base}${route}` : route;
}

export function fetchBotActivityDay(input: BotActivityDayRequest, options: BotApiClientOptions) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(
        buildBotUrl(BOT_ACTIVITY_DAY_ROUTE, options.httpBaseUrl),
      ).pipe(HttpClientRequest.bodyJson(input));
      const response = yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
      return yield* HttpClientResponse.schemaBodyJson(BotActivityDayPageSchema)(response);
    }).pipe(Effect.provide(botHttpLayer(options.httpBaseUrl))),
    { signal: options.signal },
  );
}

export function fetchBotSessions(input: BotSessionsRequest, options?: BotApiClientOptions) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(
        buildBotUrl(BOT_SESSIONS_ROUTE, options?.httpBaseUrl),
      ).pipe(HttpClientRequest.bodyJson(input));
      const response = yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
      return yield* HttpClientResponse.schemaBodyJson(BotSessionsResponseSchema)(response);
    }).pipe(Effect.provide(botHttpLayer(options?.httpBaseUrl))),
  );
}

export function fetchBotList(options?: BotApiClientOptions): Promise<BotListResponse> {
  return Effect.runPromise(
    HttpClient.get(buildBotUrl(BOT_LIST_ROUTE, options?.httpBaseUrl)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(BotListResponseSchema)),
      Effect.provide(botHttpLayer(options?.httpBaseUrl)),
    ),
  );
}

export function fetchBotMemory(options?: BotApiClientOptions): Promise<BotMemoryView> {
  return Effect.runPromise(
    HttpClient.get(buildBotUrl(BOT_MEMORY_ROUTE, options?.httpBaseUrl)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(BotMemoryViewSchema)),
      Effect.provide(botHttpLayer(options?.httpBaseUrl)),
    ),
  );
}

export function fetchBotReceipts(httpBaseUrl: string | null | undefined, signal: AbortSignal) {
  return Effect.runPromise(
    HttpClient.get(buildBotUrl(`${BOT_SESSION_RECEIPTS_ROUTE}?tickets=1`, httpBaseUrl)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(
          Schema.Union([BotTicketsSnapshotSchema, BotSessionReceiptsResponseSchema]),
        ),
      ),
      Effect.provide(botHttpLayer(httpBaseUrl)),
    ),
    { signal },
  );
}

const decodeTicketsEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(BotTicketsSnapshotSchema),
);

export function streamBotTickets(
  httpBaseUrl: string | null | undefined,
  signal: AbortSignal,
  onSnapshot: (snapshot: BotTicketsSnapshot) => void,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const response = yield* HttpClient.get(buildBotUrl(BOT_TICKETS_STREAM_ROUTE, httpBaseUrl));
      if (
        response.status === 404 ||
        (response.status === 200 &&
          !response.headers["content-type"]?.startsWith("text/event-stream"))
      ) {
        return "unsupported" as const;
      }
      yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap((ok) =>
          ok.stream.pipe(
            Stream.decodeText(),
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.mapEffect((event) => decodeTicketsEvent(event.data)),
            Stream.runForEach((snapshot) => Effect.sync(() => onSnapshot(snapshot))),
          ),
        ),
      );
      return "ended" as const;
    }).pipe(Effect.provide(botHttpLayer(httpBaseUrl))),
    { signal },
  );
}

/** Binds the bot's Home thread, launching one in the bot's project when none is live. */
export function ensureBotHome(
  botId: string,
  options?: BotApiClientOptions,
  signal?: AbortSignal,
): Promise<BotEnsureHomeResponse> {
  const route = `${BOT_HOME_ROUTE_PREFIX}/${encodeURIComponent(botId)}`;
  return Effect.runPromise(
    HttpClient.execute(HttpClientRequest.post(buildBotUrl(route, options?.httpBaseUrl))).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(BotEnsureHomeResponseSchema)),
      Effect.provide(botHttpLayer(options?.httpBaseUrl)),
    ),
    { signal },
  );
}

export class BotApiRequestError extends Schema.TaggedError<
  BotApiRequestError,
  { readonly brand: unique symbol }
>()("BotApiRequestError", {
  status: Schema.Int,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Replaces a bot's allowed working folders and refreshes all subscribed bot views. */
export async function updateBotWorkingFolders(
  botId: string,
  workingFolders: ReadonlyArray<string>,
  options?: BotApiClientOptions,
): Promise<BotUpdateWorkingFoldersResponse> {
  const route = `${BOT_WORKING_FOLDERS_ROUTE_PREFIX}/${encodeURIComponent(botId)}`;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(buildBotUrl(route, options?.httpBaseUrl)).pipe(
        HttpClientRequest.bodyJson({ workingFolders }),
      );
      const response = yield* HttpClient.execute(request);
      if (response.status >= 200 && response.status < 300) {
        return yield* HttpClientResponse.schemaBodyJson(BotUpdateWorkingFoldersResponseSchema)(
          response,
        );
      }
      const payload = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      const detail =
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof payload.error === "string" &&
        payload.error.trim().length > 0
          ? payload.error
          : `Request failed with status ${response.status}.`;
      return yield* new BotApiRequestError({ status: response.status, detail });
    }).pipe(Effect.provide(botHttpLayer(options?.httpBaseUrl))),
  );
  notifyBotsServerStateChanged();
  return result;
}

/** Updates a bot's editable profile fields (such as display name) and refreshes subscribed bot views. */
export async function updateBotProfile(
  botId: string,
  input: BotUpdateProfileRequest,
  options?: BotApiClientOptions,
): Promise<BotUpdateProfileResponse> {
  const route = `${BOT_PROFILE_ROUTE_PREFIX}/${encodeURIComponent(botId)}`;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(buildBotUrl(route, options?.httpBaseUrl)).pipe(
        HttpClientRequest.bodyJson(input),
      );
      const response = yield* HttpClient.execute(request);
      if (response.status >= 200 && response.status < 300) {
        return yield* HttpClientResponse.schemaBodyJson(BotUpdateProfileResponseSchema)(response);
      }
      const payload = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      const detail =
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof payload.error === "string" &&
        payload.error.trim().length > 0
          ? payload.error
          : `Request failed with status ${response.status}.`;
      return yield* new BotApiRequestError({ status: response.status, detail });
    }).pipe(Effect.provide(botHttpLayer(options?.httpBaseUrl))),
  );
  notifyBotsServerStateChanged();
  return result;
}

async function postCommand<A>(
  route: string,
  body: unknown,
  schema: Schema.Decoder<A>,
  options?: BotApiClientOptions,
): Promise<A> {
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.post(buildBotUrl(route, options?.httpBaseUrl)).pipe(
        HttpClientRequest.bodyJson(body),
      );
      const response = yield* HttpClient.execute(request);
      if (response.status >= 200 && response.status < 300) {
        const value = yield* HttpClientResponse.schemaBodyJson(schema)(response);
        return { ok: true as const, value };
      }
      const payload = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      const detail =
        typeof payload === "object" &&
        payload !== null &&
        "error" in payload &&
        typeof payload.error === "string" &&
        payload.error.trim().length > 0
          ? payload.error
          : `Request failed with status ${response.status}.`;
      return { ok: false as const, status: response.status, detail };
    }).pipe(Effect.provide(botHttpLayer(options?.httpBaseUrl))),
    { signal: options?.signal },
  );
  if (!outcome.ok) throw new BotApiRequestError({ status: outcome.status, detail: outcome.detail });
  return outcome.value;
}

function postSkillCommand<A>(
  command: BotSkillCommand,
  body: unknown,
  schema: Schema.Decoder<A>,
  options?: BotApiClientOptions,
): Promise<A> {
  return postCommand(
    `${BOT_SKILLS_ROUTE_PREFIX}/${BOT_SKILL_COMMANDS[command]}`,
    body,
    schema,
    options,
  );
}

export function searchBotMemory(query: string, options?: BotApiClientOptions) {
  return postCommand(
    `${BOT_MEMORY_ROUTE_PREFIX}/search`,
    { query },
    BotMemorySearchResponseSchema,
    options,
  );
}

export function readBotMemorySource(
  threadId: string,
  messageId: string,
  options?: BotApiClientOptions,
) {
  return postCommand(
    `${BOT_MEMORY_ROUTE_PREFIX}/source`,
    { threadId, messageId },
    BotMemorySourceResponseSchema,
    options,
  );
}

export function startBotDream(options?: BotApiClientOptions) {
  return postCommand(`${BOT_MEMORY_ROUTE_PREFIX}/dreamNow`, {}, BotDreamNowResponseSchema, options);
}

function postFileCommand<A>(
  command: BotFileCommand,
  body: unknown,
  schema: Schema.Decoder<A>,
  options?: BotApiClientOptions,
): Promise<A> {
  return postCommand(
    `${BOT_FILES_ROUTE_PREFIX}/${BOT_FILE_COMMANDS[command]}`,
    body,
    schema,
    options,
  );
}

export function readBotFile(botId: string, path: BotFilePath, options?: BotApiClientOptions) {
  return postFileCommand("read", { botId, path }, BotFileResponseSchema, options);
}

/** Rejected with status 409 when the file changed since `expectedVersion`. */
export function saveBotFile(input: BotFileSaveRequest, options?: BotApiClientOptions) {
  return postFileCommand("save", input, BotFileResponseSchema, options);
}

export type SkillSaveInput = typeof SkillSaveRequestSchema.Type;
export type SkillDeleteInput = typeof SkillDeleteRequestSchema.Type;
export type SkillRestoreInput = typeof SkillRestoreRequestSchema.Type;

export function listSkills(scope: SkillScope, options?: BotApiClientOptions) {
  return postSkillCommand("list", { scope }, SkillListResponseSchema, options);
}

export function fetchSkillHistory(ref: SkillRef, options?: BotApiClientOptions) {
  return postSkillCommand("history", ref, SkillHistoryResponseSchema, options);
}

export function fetchSkillRevision(ref: SkillRef, revision: number, options?: BotApiClientOptions) {
  return postSkillCommand("revision", { ...ref, revision }, SkillRevisionResponseSchema, options);
}

export function saveSkill(input: SkillSaveInput, options?: BotApiClientOptions) {
  return postSkillCommand("save", input, SkillWriteResponseSchema, options);
}

export function deleteSkill(input: SkillDeleteInput, options?: BotApiClientOptions) {
  return postSkillCommand("delete", input, SkillWriteResponseSchema, options);
}

export function restoreSkill(input: SkillRestoreInput, options?: BotApiClientOptions) {
  return postSkillCommand("restore", input, SkillWriteResponseSchema, options);
}

/** Pending suggestions across every scope. */
export function listSkillSuggestions(options?: BotApiClientOptions) {
  return postSkillCommand("suggestions", {}, SkillSuggestionsResponseSchema, options);
}

/** Asks the suggesting bot to apply it. The suggestion stays pending until the bot's edit lands. */
export function acceptSkillSuggestion(id: string, options?: BotApiClientOptions) {
  return postSkillCommand(
    "acceptSuggestion",
    { id },
    SkillSuggestionDecisionResponseSchema,
    options,
  );
}

export function dismissSkillSuggestion(id: string, options?: BotApiClientOptions) {
  return postSkillCommand(
    "dismissSuggestion",
    { id },
    SkillSuggestionDecisionResponseSchema,
    options,
  );
}

/** The background review switch. */
export function fetchSkillReviewSettings(options?: BotApiClientOptions) {
  return postSkillCommand("reviewSettings", {}, SkillReviewSettingsResponseSchema, options);
}

export function setSkillReviewEnabled(enabled: boolean, options?: BotApiClientOptions) {
  return postSkillCommand(
    "setReviewSettings",
    { enabled },
    SkillReviewSettingsResponseSchema,
    options,
  );
}

/** Starts a review of the bot's unreviewed chats without waiting for them; ignores the switch. */
export function startSkillReview(botId: string, options?: BotApiClientOptions) {
  return postSkillCommand("reviewNow", { botId }, SkillReviewNowResponseSchema, options);
}

/** What each delivery recalled and saved; read-only and never shown to the model. */
export function fetchBotMemoryTallies(
  deliveryIds: ReadonlyArray<string>,
  options?: BotApiClientOptions,
) {
  return postCommand(
    BOT_MEMORY_TALLY_ROUTE,
    { deliveryIds },
    BotMemoryTallyResponseSchema,
    options,
  );
}

export function listBotSchedules(botId: string, options?: BotApiClientOptions) {
  return postCommand(BOT_SCHEDULES_ROUTE, { botId }, BotSchedulesResponseSchema, options);
}

export function updateBotSchedule(input: BotScheduleUpdate, options?: BotApiClientOptions) {
  return postCommand(`${BOT_SCHEDULES_ROUTE}/update`, input, BotSchedulesResponseSchema, options);
}
