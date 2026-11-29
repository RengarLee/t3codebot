import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  DREAM_TITLE_PREFIX,
  BOT_WAKE_NOTIFICATION_DETAIL,
  BOT_SILENCE_RETRY_TEXT,
  botReceiptWakeDetail,
  BotSessionReceiptSchema,
  BotSubBotSpecSchema,
  BotWorkingFoldersUpdateSchema,
  MAIN_BOT_ID,
  REMEMBER_TITLE_PREFIX,
  SKILL_REVIEW_TITLE_PREFIX,
  type BotSessionReceipt,
} from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";
import type { DreamService } from "./dream.ts";
import { speaksToBans } from "./banEvidence.ts";
import { ingestHandback, refreshDaytimeFiles } from "./handback.ts";
import type { BotHostThreadLifecycleEvent, BotHostThreadRunResult } from "./host.ts";
import { reconcileScopes } from "./skillReconciler.ts";
import type { SkillReviewService } from "./skillReview.ts";
import { createSubBot } from "./subBots.ts";
import { applyBotWorkingFoldersUpdate } from "./workingFolders.ts";

const decodeReceipt = Schema.decodeUnknownOption(BotSessionReceiptSchema);
const decodeSubBotSpec = Schema.decodeUnknownOption(BotSubBotSpecSchema);
const decodeWorkingFoldersUpdate = Schema.decodeUnknownOption(BotWorkingFoldersUpdateSchema);

const MAX_HOME_RECEIPT_OUTCOME_CHARS = 240;

/** A failed session is asked to continue this many times before Home hears about it. */
export const MAX_SESSION_RETRIES = 2;
const SESSION_RETRY_KEY_PREFIX = "session_retry:";
const SESSION_RETRY_TEXT =
  "[Bot session] The last run stopped with an error. Check what you already did, continue from where you stopped, and finish with the handback.";
const MAX_HOME_RECEIPT_ARTIFACTS = 3;

function formatSessionLink(threadId: string, title: string): string {
  const safeTitle = title.replaceAll(/\r?\n/g, " ").replaceAll("[", "(").replaceAll("]", ")");
  return `[${safeTitle}](t3-thread://v1/${threadId})`;
}

function compactTextForHome(raw: string): { readonly text: string; readonly truncated: boolean } {
  const normalized = raw.replaceAll(/\s+/g, " ").trim();
  if (normalized.length <= MAX_HOME_RECEIPT_OUTCOME_CHARS) {
    return { text: normalized, truncated: false };
  }
  const clipped = normalized.slice(0, MAX_HOME_RECEIPT_OUTCOME_CHARS - 1).trimEnd();
  return { text: `${clipped}…`, truncated: true };
}

function formatArtifactLabel(rawArtifact: string): string {
  const artifact = rawArtifact.trim();
  if (/^https?:\/\//i.test(artifact)) return artifact;
  const isAbsolutePath = /^(?:[A-Za-z]:[\\/]|\/)/.test(artifact);
  if (!isAbsolutePath && artifact.length <= 48) return artifact;
  const segments = artifact.split(/[\\/]+/).filter(Boolean);
  return segments.at(-1) ?? artifact;
}

function formatReceiptForHome(threadId: string, title: string, receipt: BotSessionReceipt): string {
  const link = formatSessionLink(threadId, title);
  const { text: summary, truncated } = compactTextForHome(receipt.outcome);
  const lines = [`Session finished (${receipt.status}): ${link}`];
  if (summary.length > 0) {
    lines.push(truncated ? `${summary} (full details in session)` : summary);
  }
  if (receipt.artifacts.length > 0) {
    const shown = receipt.artifacts.slice(0, MAX_HOME_RECEIPT_ARTIFACTS).map(formatArtifactLabel);
    const extra = receipt.artifacts.length - shown.length;
    lines.push(`Artifacts: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`);
  }
  return lines.join("\n");
}

/** The bot whose project holds the thread, Home included; null for any other thread. */
const resolveThreadOwner = Effect.fn("bot.eventSync.resolveThreadOwner")(function* (
  deps: BotHomeDeps,
  threadId: string,
) {
  const thread = yield* deps.orchestration.getThread(threadId);
  if (thread === null) return null;
  const homes = yield* deps.store.getHomesByBot();
  const owner = [...homes].find(([, home]) => home.projectId === thread.projectId);
  return owner === undefined ? null : owner[0];
});

const resolveBotSession = Effect.fn("bot.eventSync.resolveBotSession")(function* (
  deps: BotHomeDeps,
  threadId: string,
) {
  const thread = yield* deps.orchestration.getThread(threadId);
  if (thread === null) return null;
  const homes = yield* deps.store.getHomesByBot();
  const owner = [...homes].find(([, home]) => home.projectId === thread.projectId);
  const homeThreadId = homes.get(MAIN_BOT_ID)?.homeThreadId ?? null;
  if (owner === undefined || homeThreadId === null || threadId === homeThreadId) {
    return null;
  }
  return {
    ownerId: owner[0],
    homeThreadId,
    thread,
  };
});

const trySettleThread = Effect.fn("bot.eventSync.trySettleThread")(function* (
  deps: BotHomeDeps,
  threadId: string,
  runId: string,
) {
  yield* deps.orchestration
    .settleThread({
      threadId,
      clientRequestId: `bot:settle:${runId}`,
    })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("bot session auto-settle skipped", { threadId, runId, error }),
      ),
    );
});

/**
 * A run just ended in some bot's project, so the skill edits it made (to the shared folder or to
 * its own) are now settled. Any thread counts, Home included: that is where an approved suggestion
 * is applied. Never fails the event: the next skill command reconciles again.
 */
const reconcileSkillsAfterRun = Effect.fn("bot.eventSync.reconcileSkills")(function* (
  deps: BotHomeDeps,
  threadId: string,
) {
  const thread = yield* deps.orchestration.getThread(threadId);
  if (thread === null) return;
  const homes = yield* deps.store.getHomesByBot();
  const owner = [...homes].find(([, home]) => home.projectId === thread.projectId);
  if (owner === undefined) return;
  yield* reconcileScopes(deps, [{ scope: "bot", botId: owner[0] }, { scope: "shared" }], {
    threadId,
  });
});

/** The events that can answer or end a review thread; the others never concern it. */
const isReviewRelevant = (event: BotHostThreadLifecycleEvent) =>
  event.type !== "run_status" ||
  event.status === "completed" ||
  event.status === "failed" ||
  event.status === "interrupted" ||
  event.status === "cancelled";

/**
 * Wakes Home on `run_output` (without settling mid-run) and handles auto-settle or missing-receipt
 * fallback once a bot-dispatched run reaches a terminal `run_status`.
 */
export const applyThreadLifecycleEvent = Effect.fn("bot.eventSync.applyEvent")(function* (
  deps: BotHomeDeps,
  event: BotHostThreadLifecycleEvent,
  review?: SkillReviewService,
  dream?: DreamService,
) {
  if (event.type === "user_message") {
    if (dream === undefined) return false;
    yield* dream.noteActivity;
    if (speaksToBans(event.text)) yield* dream.handleHomeMessage(event.threadId, event.messageId);
    return false;
  }
  // A background review's or dream's own thread sits in the bot's project but is nobody's
  // session: it never reaches the receipt logic below, so it cannot wake Home or be settled.
  if (isReviewRelevant(event)) {
    const thread = yield* deps.orchestration.getThread(event.threadId);
    if (thread?.title.startsWith(SKILL_REVIEW_TITLE_PREFIX) === true) {
      if (review !== undefined) yield* review.handleThreadEvent(event);
      return false;
    }
    if (thread !== null && dream !== undefined) {
      if (yield* dream.handleThreadEvent(event, thread.title)) return false;
    }
  }
  if (dream !== undefined) {
    yield* dream.noteActivity;
  }

  if (event.type === "run_output") {
    const receipt = decodeReceipt(event.output);
    const spec = receipt._tag === "None" ? decodeSubBotSpec(event.output) : undefined;
    const workingFoldersUpdate =
      receipt._tag === "None" && spec?._tag !== "Some"
        ? decodeWorkingFoldersUpdate(event.output)
        : undefined;
    if (receipt._tag === "None" && spec?._tag !== "Some" && workingFoldersUpdate?._tag !== "Some") {
      return false;
    }

    const session = yield* resolveBotSession(deps, event.threadId);
    if (session === null) return false;
    const run = yield* deps.orchestration.readRunResult(event.threadId, event.runId);
    if (run?.createdBy !== "agent") return false;

    if (receipt._tag === "Some") {
      yield* deps.store.upsertSessionReceipt(session.ownerId, event.threadId, receipt.value);
      yield* deps.store.memory.setSetting(`${SESSION_RETRY_KEY_PREFIX}${event.threadId}`, null);
      const remembered = session.thread.title.startsWith(REMEMBER_TITLE_PREFIX);
      const handback =
        session.ownerId === MAIN_BOT_ID
          ? yield* ingestHandback(
              deps,
              event.threadId,
              receipt.value,
              !remembered && receipt.value.status !== "waiting_user",
            ).pipe(
              Effect.tap(() =>
                refreshDaytimeFiles(deps).pipe(Effect.catchCause(Effect.logWarning)),
              ),
              Effect.catchCause((cause) =>
                Effect.as(
                  Effect.logWarning("bot handback memory skipped", {
                    threadId: event.threadId,
                    cause,
                  }),
                  undefined,
                ),
              ),
            )
          : undefined;
      // Home already told the user it will remember; the write itself is not news.
      if (remembered) {
        yield* trySettleThread(deps, event.threadId, event.runId);
        return true;
      }
      if (receipt.value.status === "waiting_user") return true;
      yield* deps.orchestration.sendMessage({
        threadId: session.homeThreadId,
        text: [
          formatReceiptForHome(event.threadId, session.thread.title, receipt.value),
          ...(handback?.unsureRules.length
            ? [
                `In your report, mention in passing that you followed this earlier request again. Invite a correction if it was just for last time. Do not ask or wait: ${handback.unsureRules.join(" / ")}`,
              ]
            : []),
        ].join("\n"),
        notification: {
          summary: session.thread.title,
          outcome: "completed",
          detail: handback ? botReceiptWakeDetail(handback) : BOT_WAKE_NOTIFICATION_DETAIL,
        },
        // One delivery per session run, even if the event is replayed.
        clientRequestId: `bot:receipt:${event.runId}`,
      });
      return true;
    }

    if (session.ownerId !== MAIN_BOT_ID) return false;

    if (spec?._tag === "Some") {
      const created = yield* createSubBot(deps, spec.value).pipe(
        Effect.map(({ bot, projectId }) => {
          const foldersNote =
            bot.workingFolders.length > 0
              ? ` Working folders: ${bot.workingFolders.join(", ")}.`
              : "";
          return {
            ok: true as const,
            text: `Sub-bot created: "${bot.name}" (projectId ${projectId}). ${bot.summary}${foldersNote}`,
          };
        }),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            text: `Sub-bot "${spec.value.name}" was not created: ${error.message}`,
          }),
        ),
      );
      yield* deps.orchestration.sendMessage({
        threadId: session.homeThreadId,
        text: created.text,
        notification: {
          summary: session.thread.title,
          outcome: created.ok ? "completed" : "failed",
          detail: BOT_WAKE_NOTIFICATION_DETAIL,
        },
        clientRequestId: `bot:sub-bot:${event.runId}`,
      });
      return true;
    }

    if (workingFoldersUpdate?._tag !== "Some") return false;
    const updated = yield* applyBotWorkingFoldersUpdate(deps, workingFoldersUpdate.value).pipe(
      Effect.map((bot) => {
        const folderSummary =
          bot.workingFolders.length === 0
            ? "Working folders: none (workspace only)."
            : `Working folders: ${bot.workingFolders.join(", ")}.`;
        const projectNote = bot.projectId ? `, projectId ${bot.projectId}` : "";
        return {
          ok: true as const,
          text: `Working folders updated for "${bot.name}" (botId ${bot.id}${projectNote}). ${folderSummary}`,
        };
      }),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          text: `Working folders were not updated for "${workingFoldersUpdate.value.botId}": ${error.message}`,
        }),
      ),
    );
    yield* deps.orchestration.sendMessage({
      threadId: session.homeThreadId,
      text: updated.text,
      notification: {
        summary: session.thread.title,
        outcome: updated.ok ? "completed" : "failed",
        detail: BOT_WAKE_NOTIFICATION_DETAIL,
      },
      clientRequestId: `bot:working-folders:${event.runId}`,
    });
    return true;
  }

  if (
    event.type !== "run_status" ||
    (event.status !== "completed" && event.status !== "failed" && event.status !== "interrupted")
  ) {
    return false;
  }

  yield* reconcileSkillsAfterRun(deps, event.threadId).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("bot skill reconcile failed", { threadId: event.threadId, cause }),
    ),
  );

  if (event.status === "completed" && review !== undefined) {
    // Home counts too: it is where the user corrects Bot most, so it holds most of the lessons.
    const owner = yield* resolveThreadOwner(deps, event.threadId);
    if (owner !== null) {
      yield* review
        .noteRunCompleted(owner, event.threadId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot skill review count failed", { threadId: event.threadId, cause }),
          ),
        );
    }
  }

  const session = yield* resolveBotSession(deps, event.threadId);
  if (session === null) return false;

  const latest = yield* deps.orchestration.readRunResult(event.threadId, event.runId);
  if (latest === null || latest.blockedByBan) return false;
  if (latest.createdBy !== "agent" && latest.scheduledTaskId === undefined) return false;

  const receipt = decodeReceipt(latest.output);
  if (receipt._tag === "Some") {
    if (latest.isLatestRun && event.status === "completed" && receipt.value.status === "done") {
      yield* trySettleThread(deps, event.threadId, event.runId);
      return true;
    }
    return false;
  }

  const spec = decodeSubBotSpec(latest.output);
  if (spec._tag === "Some" && session.ownerId === MAIN_BOT_ID) {
    if (latest.isLatestRun && event.status === "completed") {
      yield* trySettleThread(deps, event.threadId, event.runId);
      return true;
    }
    return false;
  }

  const workingFoldersUpdate = decodeWorkingFoldersUpdate(latest.output);
  if (workingFoldersUpdate._tag === "Some" && session.ownerId === MAIN_BOT_ID) {
    if (latest.isLatestRun && event.status === "completed") {
      yield* trySettleThread(deps, event.threadId, event.runId);
      return true;
    }
    return false;
  }

  const assistantDetail = latest.assistantText?.trim() ?? "";
  if (event.status === "completed") {
    if (latest.scheduledTaskId !== undefined && assistantDetail === "NO_ACTION") return false;
    yield* deps.orchestration.sendMessage({
      threadId: session.homeThreadId,
      text: formatReceiptForHome(event.threadId, session.thread.title, {
        status: "done",
        outcome: assistantDetail || "Completed without a structured summary.",
        artifacts: [],
      }),
      notification: {
        summary: session.thread.title,
        outcome: "completed",
        detail: BOT_WAKE_NOTIFICATION_DETAIL,
      },
      clientRequestId: `bot:receipt:${event.runId}`,
    });
    return true;
  }

  if (!latest.isLatestRun) return false;
  if (yield* alreadyHandled(deps, event.threadId, event.runId)) return false;
  const pending = (yield* pendingSilenceStops(deps)).find((stop) => stop.runId === event.runId);
  if (pending) {
    yield* handleStoppedSession(deps, session, latest, "silent", pending.lastStep);
    yield* clearSilenceStop(deps, event.runId);
    return true;
  }
  return yield* handleStoppedSession(deps, session, latest, event.status);
});

type Session = NonNullable<Effect.Success<ReturnType<typeof resolveBotSession>>>;

const handledRunKey = (threadId: string) => `session_last_stopped_run:${threadId}`;
const alreadyHandled = (deps: BotHomeDeps, threadId: string, runId: string) =>
  deps.store.memory
    .getSetting(handledRunKey(threadId))
    .pipe(Effect.map((value) => value === runId));

const handleStoppedSession = Effect.fn("bot.eventSync.stoppedSession")(function* (
  deps: BotHomeDeps,
  session: Session,
  latest: BotHostThreadRunResult,
  reason: "failed" | "silent" | "interrupted",
  lastStep?: string | null,
  canRetry = true,
) {
  const { threadId, runId } = latest;
  const retryKey = `${SESSION_RETRY_KEY_PREFIX}${threadId}`;
  const retries = Number((yield* deps.store.memory.getSetting(retryKey)) ?? "0");
  if (
    canRetry &&
    reason !== "interrupted" &&
    latest.scheduledTaskId === undefined &&
    retries < MAX_SESSION_RETRIES
  ) {
    const sent = yield* deps.orchestration
      .sendMessage({
        threadId,
        text: reason === "silent" ? BOT_SILENCE_RETRY_TEXT : SESSION_RETRY_TEXT,
        outputSchema: latest.outputSchema,
        clientRequestId: `bot:retry:${runId}`,
      })
      .pipe(Effect.result);
    if (sent._tag === "Success") {
      yield* deps.store.memory.setSetting(retryKey, String(retries + 1));
      yield* deps.store.memory.setSetting(handledRunKey(threadId), runId);
      return true;
    }
  }

  if (reason === "interrupted" || latest.scheduledTaskId !== undefined) {
    yield* deps.orchestration.sendMessage({
      threadId: session.homeThreadId,
      text: formatReceiptForHome(threadId, session.thread.title, {
        status: "blocked",
        outcome: latest.assistantText?.trim() || `Session ended (${reason}).`,
        artifacts: [],
      }),
      notification: {
        summary: session.thread.title,
        outcome: "failed",
        detail: BOT_WAKE_NOTIFICATION_DETAIL,
      },
      clientRequestId: `bot:receipt:${runId}`,
    });
    return true;
  }
  const progress =
    latest.assistantText?.trim() ||
    (yield* deps.orchestration.readThreadMessages(threadId))?.findLast(
      (m) => m.role === "assistant",
    )?.text;
  const receipt: BotSessionReceipt = {
    status: "waiting_user",
    outcome: [
      reason === "silent" ? "No session activity for an hour." : `Session ${reason}.`,
      ...(lastStep ? [`Last observed step: ${compactTextForHome(lastStep).text}.`] : []),
      ...(!canRetry ? ["The provider did not confirm it stopped."] : []),
      progress
        ? `Last reported progress: ${compactTextForHome(progress).text}`
        : "No completed work has been reported.",
    ].join(" "),
    artifacts: [],
  };
  yield* deps.store.upsertSessionReceipt(session.ownerId, threadId, receipt);
  yield* deps.orchestration.sendMessage({
    threadId: session.homeThreadId,
    text: [
      `Session waiting for you: ${formatSessionLink(threadId, session.thread.title)}\n${receipt.outcome}`,
      `${retries} automatic retries. Tell the user where this stopped and what was already done. Ask whether to retry, try another way, or park it.`,
    ].join("\n"),
    notification: {
      summary: session.thread.title,
      outcome: "failed",
      detail: BOT_WAKE_NOTIFICATION_DETAIL,
    },
    clientRequestId: `bot:receipt:${runId}`,
  });
  yield* deps.store.memory.setSetting(handledRunKey(threadId), runId);
  return true;
});

// A foreground build can be quiet for tens of minutes between its start and final output.
export const SESSION_SILENCE_MS = 60 * 60_000;

// Persist the stop before dispatch. A provider acknowledges asynchronously, possibly after restart.
const pendingStopSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      runId: Schema.String,
      lastStep: Schema.NullOr(Schema.String),
      requestedAt: Schema.Number,
    }),
  ),
);
const pendingStopsKey = "pending_silence_stops";
const decodeStops = Schema.decodeUnknownEffect(pendingStopSchema);
const encodeStops = Schema.encodeEffect(pendingStopSchema);
const pendingSilenceStops = Effect.fnUntraced(function* (deps: BotHomeDeps) {
  const json = yield* deps.store.memory.getSetting(pendingStopsKey);
  return json === null ? [] : yield* decodeStops(json);
});
const clearSilenceStop = Effect.fnUntraced(function* (deps: BotHomeDeps, runId: string) {
  const remaining = (yield* pendingSilenceStops(deps)).filter((stop) => stop.runId !== runId);
  yield* deps.store.memory.setSetting(
    pendingStopsKey,
    remaining.length ? yield* encodeStops(remaining) : null,
  );
});

const checkSilentSessions = Effect.fn("bot.eventSync.checkSilentSessions")(function* (
  deps: BotHomeDeps,
) {
  const homes = yield* deps.store.getHomesByBot();
  const projectIds = [...homes.values()].map((home) => home.projectId);
  if (projectIds.length === 0) return;
  const now = yield* DateTime.now;
  const requestedAt = DateTime.toEpochMillis(now);
  for (const stop of yield* pendingSilenceStops(deps)) {
    yield* Effect.gen(function* () {
      const latest = yield* deps.orchestration.readRunResult(stop.threadId, stop.runId);
      const session = yield* resolveBotSession(deps, stop.threadId);
      if (
        latest?.isLatestRun &&
        !latest.blockedByBan &&
        session &&
        !(yield* alreadyHandled(deps, stop.threadId, stop.runId))
      ) {
        const stopped = latest.status === "interrupted" || latest.status === "failed";
        if (!stopped && latest.status === "running" && requestedAt - stop.requestedAt < 5 * 60_000)
          return;
        if (stopped || latest.status === "running") {
          yield* handleStoppedSession(deps, session, latest, "silent", stop.lastStep, stopped);
        }
      }
      yield* clearSilenceStop(deps, stop.runId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("bot silent session recovery failed", {
          threadId: stop.threadId,
          runId: stop.runId,
          cause,
        }),
      ),
    );
  }
  const inactiveBefore = DateTime.formatIso(
    DateTime.subtract(now, { milliseconds: SESSION_SILENCE_MS }),
  );
  const runs = yield* deps.orchestration.findSilentRuns({ projectIds, inactiveBefore });
  for (const { threadId, runId, lastStep } of runs) {
    yield* Effect.gen(function* () {
      if (yield* alreadyHandled(deps, threadId, runId)) return;
      const session = yield* resolveBotSession(deps, threadId);
      if (
        !session ||
        session.thread.title.startsWith(DREAM_TITLE_PREFIX) ||
        session.thread.title.startsWith(SKILL_REVIEW_TITLE_PREFIX)
      )
        return;
      const latest = yield* deps.orchestration.readRunResult(threadId, runId);
      if (
        !latest?.isLatestRun ||
        latest.status !== "running" ||
        latest.createdBy !== "agent" ||
        latest.scheduledTaskId !== undefined ||
        latest.output !== null
      )
        return;
      const pending = yield* pendingSilenceStops(deps);
      if (pending.some((stop) => stop.runId === runId)) return;
      yield* deps.store.memory.setSetting(
        pendingStopsKey,
        yield* encodeStops([...pending, { threadId, runId, lastStep, requestedAt }]),
      );
      yield* deps.orchestration
        .interruptRun({ threadId, runId, clientRequestId: `bot:silence-stop:${runId}` })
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

/** A scoped fiber, so disabling or reloading the bot module stops it. */
export function startBotEventSyncWorker(
  deps: BotHomeDeps,
  review?: SkillReviewService,
  dream?: DreamService,
) {
  return deps.orchestration.subscribeThreadEvents().pipe(
    Stream.merge(Stream.tick("5 minutes").pipe(Stream.map(() => "check-silence" as const)), {
      haltStrategy: "left",
    }),
    Stream.runForEach((event) =>
      event === "check-silence"
        ? checkSilentSessions(deps).pipe(
            Effect.catchCause((cause) => Effect.logWarning("bot silence check failed", { cause })),
          )
        : applyThreadLifecycleEvent(deps, event, review, dream).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("bot session receipt failed", { threadId: event.threadId, cause }),
            ),
          ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
}
