import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  BOT_SESSION_RETRY_TEXT,
  BOT_SILENCE_RETRY_TEXT,
  BOT_SILENCE_STOP_REASON,
  isBotBackgroundThreadTitle,
  type BotSessionReceipt,
} from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";
import { deliverReceipt, type HomeNoticeDelivery } from "./homeNotices.ts";
import type { BotHostThreadRunResult } from "./host.ts";
import { resolveBotSession, writeOpenSessionLedger, type BotSession } from "./openSessions.ts";

/** A stopped session is quietly asked to continue this many times before Home hears about it. */
export const MAX_SESSION_RETRIES = 2;
// A foreground build can be quiet for tens of minutes between its start and its final output.
export const SESSION_SILENCE_MS = 60 * 60_000;
export const SILENCE_CHECK_INTERVAL_MS = 5 * 60_000;
const SILENCE_STOP_CONFIRM_MS = 5 * 60_000;

/** `interrupted` here is always the user's own stop; the bot's stop for silence is `silent`. */
export type SessionStopReason = "failed" | "silent" | "interrupted";

const RECOVERY_KEY_PREFIX = "session_recovery:";
const recoveryKey = (threadId: string) => `${RECOVERY_KEY_PREFIX}${threadId}`;

const SessionRecoveryJson = Schema.fromJsonString(
  Schema.Struct({
    attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_SESSION_RETRIES })),
    handledRunId: Schema.NullOr(Schema.String),
    silenceStop: Schema.NullOr(
      Schema.Struct({
        runId: Schema.String,
        lastStep: Schema.NullOr(Schema.String),
        requestedAt: Schema.Number,
      }),
    ),
  }),
);
type SessionRecovery = typeof SessionRecoveryJson.Type;
const decodeRecovery = Schema.decodeUnknownOption(SessionRecoveryJson);
const encodeRecovery = Schema.encodeSync(SessionRecoveryJson);
const EMPTY_RECOVERY: SessionRecovery = { attempts: 0, handledRunId: null, silenceStop: null };

const readRecovery = (deps: BotHomeDeps, threadId: string) =>
  deps.store.getSetting(recoveryKey(threadId)).pipe(
    Effect.map((value) => {
      const decoded = value === null ? undefined : decodeRecovery(value);
      return decoded?._tag === "Some" ? decoded.value : EMPTY_RECOVERY;
    }),
  );

const writeRecovery = (deps: BotHomeDeps, threadId: string, state: SessionRecovery) =>
  deps.store.setSetting(recoveryKey(threadId), encodeRecovery(state));

export const resetSessionRecovery = (deps: BotHomeDeps, threadId: string) =>
  deps.store.setSetting(recoveryKey(threadId), null);

const shorten = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;

const recover = Effect.fn("bot.sessionRecovery.recover")(function* (
  deps: BotHomeDeps,
  delivery: HomeNoticeDelivery | undefined,
  session: BotSession,
  latest: BotHostThreadRunResult,
  state: SessionRecovery,
  reason: Exclude<SessionStopReason, "interrupted">,
  options: { readonly lastStep: string | null; readonly stopConfirmed: boolean },
) {
  const { threadId, runId } = latest;
  if (options.stopConfirmed && state.attempts < MAX_SESSION_RETRIES) {
    const sent = yield* deps.orchestration
      .sendMessage({
        threadId,
        text: reason === "silent" ? BOT_SILENCE_RETRY_TEXT : BOT_SESSION_RETRY_TEXT,
        ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
        clientRequestId: `bot:retry:${runId}`,
      })
      .pipe(Effect.result);
    if (sent._tag === "Success") {
      yield* writeRecovery(deps, threadId, {
        attempts: state.attempts + 1,
        handledRunId: runId,
        silenceStop: null,
      });
      return true;
    }
    yield* Effect.logWarning("bot session retry failed", { threadId, runId, error: sent.failure });
  }

  const progress =
    latest.assistantText?.trim() ||
    (yield* deps.orchestration.readThreadMessages(threadId))
      ?.findLast((message) => message.role === "assistant")
      ?.text.trim();
  const receipt: BotSessionReceipt = {
    status: "needs_decision",
    outcome: [
      reason === "silent" ? "No session activity for an hour." : "Session failed.",
      ...(options.lastStep ? [`Last observed step: ${shorten(options.lastStep, 200)}.`] : []),
      ...(options.stopConfirmed ? [] : ["The provider did not confirm it stopped."]),
      progress ? `Last reported progress: ${shorten(progress, 400)}` : "No progress was reported.",
    ].join(" "),
    artifacts: [],
  };
  yield* deps.store.upsertSessionReceipt(session.ownerId, threadId, receipt, runId);
  yield* writeOpenSessionLedger(deps);
  const retrySummary =
    state.attempts === 0
      ? "No automatic retry was started."
      : `It stopped again after ${state.attempts} automatic ${state.attempts === 1 ? "retry" : "retries"}.`;
  yield* deliverReceipt(deps, delivery, {
    threadId,
    homeThreadId: session.homeThreadId,
    runId,
    title: session.thread.title,
    receipt,
    outcome: "failed",
    note: `${retrySummary} Tell the user which matter this is, where it stopped and what was already done (anything sent, deleted or paid first), then ask whether to retry, try another way, or park it. Do not retry before the user answers.`,
  });
  yield* writeRecovery(deps, threadId, { ...EMPTY_RECOVERY, handledRunId: runId });
  return true;
});

/**
 * A bot-dispatched run of a session ended without a receipt. A failure or the bot's own stop for
 * silence is quietly continued, then brought to Home; `null` leaves the run to the ordinary
 * fallback (a run the user stopped, scheduled work, or a run someone else started).
 */
export const handleStoppedRun = Effect.fn("bot.sessionRecovery.handleStoppedRun")(function* (
  deps: BotHomeDeps,
  delivery: HomeNoticeDelivery | undefined,
  session: BotSession,
  latest: BotHostThreadRunResult,
  status: "failed" | "interrupted",
) {
  if (latest.createdBy !== "agent" || latest.scheduledTaskId !== undefined) return null;
  const state = yield* readRecovery(deps, latest.threadId);
  if (state.handledRunId === latest.runId || !latest.isLatestRun) return false;
  const silenceStop = state.silenceStop?.runId === latest.runId ? state.silenceStop : null;
  if (
    latest.stopSource === "external" ||
    (status === "interrupted" && (silenceStop === null || latest.stopSource !== "silence"))
  ) {
    yield* resetSessionRecovery(deps, latest.threadId);
    return null;
  }
  return yield* recover(
    deps,
    delivery,
    session,
    latest,
    state,
    silenceStop === null ? "failed" : "silent",
    { lastStep: silenceStop?.lastStep ?? null, stopConfirmed: true },
  );
});

const settlePendingSilenceStops = Effect.fn("bot.sessionRecovery.settlePendingStops")(function* (
  deps: BotHomeDeps,
  delivery: HomeNoticeDelivery | undefined,
  now: number,
) {
  for (const { key, value } of yield* deps.store.listSettings(RECOVERY_KEY_PREFIX)) {
    const decoded = decodeRecovery(value);
    if (decoded._tag === "None" || decoded.value.silenceStop === null) continue;
    const state = decoded.value;
    const stop = decoded.value.silenceStop;
    const threadId = key.slice(RECOVERY_KEY_PREFIX.length);
    yield* Effect.gen(function* () {
      const latest = yield* deps.orchestration.readRunResult(threadId, stop.runId);
      if (latest?.isLatestRun && latest.stopSource === "external") {
        yield* resetSessionRecovery(deps, threadId);
        return;
      }
      const session = yield* resolveBotSession(deps, threadId);
      if (
        latest?.isLatestRun === true &&
        session !== null &&
        state.handledRunId !== stop.runId &&
        !isBotBackgroundThreadTitle(session.thread.title)
      ) {
        const stopped = latest.status === "interrupted" || latest.status === "failed";
        const ended = latest.status === "completed" || latest.status === "cancelled";
        if (!ended && (latest.status !== "interrupted" || latest.stopSource === "silence")) {
          // The provider acknowledges a stop asynchronously; give it time before giving up on it.
          if (!stopped && now - stop.requestedAt < SILENCE_STOP_CONFIRM_MS) return;
          yield* recover(deps, delivery, session, latest, state, "silent", {
            lastStep: stop.lastStep,
            stopConfirmed: stopped,
          });
          return;
        }
      }
      yield* writeRecovery(deps, threadId, { ...state, silenceStop: null });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("bot silent session recovery failed", { threadId, cause }),
      ),
    );
  }
});

export const checkSilentSessions = Effect.fn("bot.sessionRecovery.checkSilentSessions")(function* (
  deps: BotHomeDeps,
  delivery?: HomeNoticeDelivery,
) {
  const now = yield* Clock.currentTimeMillis;
  yield* settlePendingSilenceStops(deps, delivery, now);
  const homes = yield* deps.store.getHomesByBot();
  const projectIds = [...homes.values()].map((home) => home.projectId);
  if (projectIds.length === 0) return;
  const inactiveBefore = DateTime.formatIso(DateTime.makeUnsafe(now - SESSION_SILENCE_MS));
  for (const { threadId, runId, lastStep } of yield* deps.orchestration.findSilentRuns({
    projectIds,
    crossThreadIds: yield* deps.store.activity.crossThreadIds(),
    inactiveBefore,
  })) {
    yield* Effect.gen(function* () {
      const state = yield* readRecovery(deps, threadId);
      if (state.handledRunId === runId || state.silenceStop !== null) return;
      const session = yield* resolveBotSession(deps, threadId);
      if (session === null || isBotBackgroundThreadTitle(session.thread.title)) return;
      const latest = yield* deps.orchestration.readRunResult(threadId, runId);
      if (
        latest?.isLatestRun !== true ||
        (latest.status !== "running" &&
          latest.status !== "starting" &&
          latest.status !== "preparing") ||
        latest.stopSource !== undefined ||
        latest.createdBy !== "agent" ||
        latest.scheduledTaskId !== undefined ||
        latest.output !== null
      ) {
        return;
      }
      yield* writeRecovery(deps, threadId, {
        ...state,
        silenceStop: { runId, lastStep, requestedAt: now },
      });
      yield* deps.orchestration
        .interruptRun({
          threadId,
          runId,
          clientRequestId: `bot:silence-stop:${runId}`,
          reason: BOT_SILENCE_STOP_REASON,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("bot silent session interrupt failed", { threadId, runId, error }),
          ),
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("bot silent session check failed", { threadId, runId, cause }),
      ),
    );
  }
});
