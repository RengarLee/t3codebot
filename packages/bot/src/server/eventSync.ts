import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  BotSessionReceiptSchema,
  botReceiptMatchesRun,
  BotMemoryUpdateSchema,
  BotWorkingFoldersUpdateSchema,
  MAIN_BOT_ID,
  DREAM_TITLE_PREFIX,
  isBotBackgroundThreadTitle,
  type BotSessionReceipt,
} from "../contracts.ts";
import { maintenanceKind } from "./activityStore.ts";
import type { DreamService } from "./dream.ts";
import { ingestHandback } from "./handback.ts";
import { applyMemoryUpdate } from "./memoryUpdate.ts";
import type { BanPolicy } from "./banPolicy.ts";
import type { BotHomeDeps } from "./home.ts";
import { sendHomeWake } from "./homeContext.ts";
import { deliverReceipt, type HomeNoticeDelivery } from "./homeNotices.ts";
import type { BotActivityHistoryRow, BotHostThreadLifecycleEvent } from "./host.ts";
import { resolveBotSession, writeOpenSessionLedger } from "./openSessions.ts";
import { writeFileIfChanged } from "./registry.ts";
import {
  SILENCE_CHECK_INTERVAL_MS,
  checkSilentSessions,
  handleStoppedRun,
  resetSessionRecovery,
} from "./sessionRecovery.ts";
import { reconcileScopes } from "./skillReconciler.ts";
import { settleSkillReviewThread, type SkillReviewService } from "./skillReview.ts";
import { resolveBotStoragePaths } from "./storage.ts";
import { renderSessionLog } from "./template.ts";
import { applyBotWorkingFoldersUpdate } from "./workingFolders.ts";

const decodeReceipt = Schema.decodeUnknownOption(BotSessionReceiptSchema);
const decodeWorkingFoldersUpdate = Schema.decodeUnknownOption(BotWorkingFoldersUpdateSchema);
const decodeMemoryUpdate = Schema.decodeUnknownOption(BotMemoryUpdateSchema);

const SESSION_LOG_LIMIT = 30;

function fallbackReceipt(text: string | null): BotSessionReceipt {
  return {
    status: "done",
    outcome: text?.trim().slice(0, 800) || "Completed without a structured summary.",
    artifacts: [],
  };
}

/** Rewrites the main bot's `SESSIONS.md` from its receipts, with titles read live from T3. */
const writeSessionLog = Effect.fn("bot.eventSync.writeSessionLog")(function* (deps: BotHomeDeps) {
  const path = yield* Path.Path;
  const receipts = (yield* deps.store.listSessionReceipts(MAIN_BOT_ID)).slice(0, SESSION_LOG_LIMIT);
  const entries = yield* Effect.forEach(receipts, (receipt) =>
    deps.orchestration
      .getThread(receipt.threadId)
      .pipe(Effect.map((thread) => ({ ...receipt, title: thread?.title ?? "(deleted)" }))),
  );
  const { directory } = yield* resolveBotStoragePaths(deps.stateDir);
  yield* writeFileIfChanged(
    path.join(directory, MAIN_BOT_ID, "workspace", "SESSIONS.md"),
    renderSessionLog(entries),
  );
});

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
  delivery?: HomeNoticeDelivery,
  dream?: DreamService,
  bans?: BanPolicy,
) {
  if (event.type === "user_message") {
    if (bans !== undefined) yield* bans.syncHomeBans(event.threadId);
    return false;
  }
  if (event.type === "thread_changed") {
    const homes = yield* deps.store.getHomesByBot();
    if (
      [...homes.values()].some((home) => home.projectId === event.projectId) ||
      (yield* deps.store.activity.dispatchOwner(event.threadId))
    ) {
      if (event.deleted) yield* deps.store.activity.markDeleted(event.threadId);
      else {
        const session = yield* resolveBotSession(deps, event.threadId);
        if (session)
          yield* deps.store.activity.observeThread(
            session.ownerId,
            session.thread,
            session.crossProject ? null : maintenanceKind(session.thread.title),
          );
      }
      if (delivery !== undefined) yield* delivery.threadChanged(event);
      yield* writeOpenSessionLedger(deps);
    }
    return false;
  }

  const session = yield* resolveBotSession(deps, event.threadId);
  const run =
    session &&
    (event.type === "run_status" || event.type === "run_output" || event.type === "run_usage")
      ? yield* deps.orchestration.readRunResult(event.threadId, event.runId)
      : null;
  if (session && run) {
    const decoded = decodeReceipt(event.type === "run_output" ? event.output : run.output);
    const receipt = decoded._tag === "Some" ? decoded.value : null;
    yield* deps.store.activity.observeThread(
      session.ownerId,
      session.thread,
      session.crossProject ? null : maintenanceKind(session.thread.title),
    );
    yield* deps.store.activity.observeRun(run, receipt, receipt !== null);
  }

  if (event.type === "run_usage") return false;

  // A background thread (a review, the dream) sits in the bot's project but is nobody's session:
  // it never reaches the receipt logic below, so it cannot wake Home or be settled as a task.
  if (isReviewRelevant(event)) {
    const thread = session?.thread;
    if (thread && !session?.crossProject && isBotBackgroundThreadTitle(thread.title)) {
      const isDream = thread.title.startsWith(DREAM_TITLE_PREFIX);
      if (isDream) {
        if (dream !== undefined) yield* dream.handleThreadEvent(event);
      } else if (review !== undefined) {
        yield* review.handleThreadEvent(event);
      }
      if (event.type === "run_status" && thread.createdByServer === true) {
        if (run?.isLatestRun && (!isDream || run.createdBy === "agent")) {
          yield* settleSkillReviewThread(deps.orchestration, event.threadId);
        }
      }
      return false;
    }
  }

  if (event.type === "run_output") {
    const receipt = decodeReceipt(event.output);
    const workingFoldersUpdate =
      receipt._tag === "None" ? decodeWorkingFoldersUpdate(event.output) : undefined;
    const memoryUpdate = receipt._tag === "None" ? decodeMemoryUpdate(event.output) : undefined;
    if (
      receipt._tag === "None" &&
      workingFoldersUpdate?._tag !== "Some" &&
      memoryUpdate?._tag !== "Some"
    )
      return false;

    if (
      session === null ||
      run === null ||
      (run.createdBy !== "agent" && run.scheduledTaskId === undefined)
    )
      return false;

    if (receipt._tag === "Some") {
      if (run.isLatestRun) {
        yield* deps.store.upsertSessionReceipt(
          session.ownerId,
          event.threadId,
          receipt.value,
          event.runId,
          true,
        );
        yield* resetSessionRecovery(deps, event.threadId);
      } else if (receipt.value.readOutsideContent) {
        yield* deps.store.memory.markReadOutsideContent(event.threadId);
      }
      if (session.ownerId === MAIN_BOT_ID) {
        yield* ingestHandback(
          deps,
          event.threadId,
          receipt.value,
          DateTime.formatIso(yield* DateTime.now),
          session.homeThreadId,
          event.runId,
          run.isLatestRun,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot session memories skipped", { threadId: event.threadId, cause }),
          ),
        );
        if (run.isLatestRun) yield* writeSessionLog(deps);
      }
      if (run.isLatestRun) yield* writeOpenSessionLedger(deps);
      yield* deliverReceipt(deps, delivery, {
        threadId: event.threadId,
        homeThreadId: session.homeThreadId,
        runId: event.runId,
        title: session.thread.title,
        receipt: receipt.value,
        outcome: "completed",
      });
      return true;
    }

    if (session.crossProject || session.ownerId !== MAIN_BOT_ID || !run.isLatestRun) return false;

    if (memoryUpdate?._tag === "Some") {
      if (bans !== undefined) yield* bans.syncHomeBans(session.homeThreadId);
      const applied = yield* applyMemoryUpdate(
        deps,
        session.homeThreadId,
        memoryUpdate.value,
        event.runId,
      ).pipe(
        Effect.map((report) => ({
          ok: true,
          text: ["Memory updated:", ...report.map((line) => `- ${line}`)].join("\n"),
        })),
        Effect.catchCause((cause) =>
          Effect.logWarning("bot memory update failed", { threadId: event.threadId, cause }).pipe(
            Effect.as({
              ok: false,
              text: "Memory was not updated: the bot server could not apply it.",
            }),
          ),
        ),
      );
      yield* sendHomeWake(deps.orchestration, {
        threadId: session.homeThreadId,
        text: applied.text,
        notification: {
          summary: session.thread.title,
          outcome: applied.ok ? "completed" : "failed",
          detail: BOT_WAKE_NOTIFICATION_DETAIL,
        },
        clientRequestId: `bot:memory-update:${event.runId}`,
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
        const projectNote = bot.projectId ? ` (projectId ${bot.projectId})` : "";
        return {
          ok: true as const,
          text: `Working folders updated${projectNote}. ${folderSummary}`,
        };
      }),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          text: `Working folders were not updated: ${error.message}`,
        }),
      ),
    );
    yield* sendHomeWake(deps.orchestration, {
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
    if (session && event.type === "run_status" && run?.isLatestRun)
      yield* writeOpenSessionLedger(deps);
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
        .noteRunCompleted(owner, event.threadId, event.runId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot skill review count failed", { threadId: event.threadId, cause }),
          ),
        );
    }
  }

  if (session === null) return false;

  const latest = run;
  if (latest === null || latest.status !== event.status) return false;
  if (event.status === "completed" && latest.isLatestRun) {
    yield* resetSessionRecovery(deps, event.threadId);
  }
  if (latest.createdBy !== "agent" && latest.scheduledTaskId === undefined) {
    if (session.crossProject && latest.isLatestRun && event.status === "completed") {
      const decoded = decodeReceipt(latest.output);
      const receipt =
        decoded._tag === "Some" ? decoded.value : fallbackReceipt(latest.assistantText);
      yield* deps.store.activity.observeRun(latest, receipt, decoded._tag === "Some");
      yield* deps.store.upsertSessionReceipt(
        session.ownerId,
        event.threadId,
        receipt,
        event.runId,
        decoded._tag === "Some",
      );
      yield* writeOpenSessionLedger(deps);
    }
    return false;
  }

  const receipt = decodeReceipt(latest.output);
  if (receipt._tag === "Some") {
    yield* writeOpenSessionLedger(deps);
    return false;
  }

  const appliedByServer =
    decodeWorkingFoldersUpdate(latest.output)._tag === "Some" ||
    decodeMemoryUpdate(latest.output)._tag === "Some";
  if (appliedByServer && !session.crossProject && session.ownerId === MAIN_BOT_ID) {
    if (latest.isLatestRun && event.status === "completed") {
      yield* trySettleThread(deps, event.threadId, event.runId);
      return true;
    }
    return false;
  }

  const assistantDetail = latest.assistantText?.trim() ?? "";
  if (event.status === "completed") {
    if (latest.scheduledTaskId !== undefined && assistantDetail === "NO_ACTION") {
      if (latest.isLatestRun) yield* trySettleThread(deps, event.threadId, event.runId);
      return true;
    }
    const fallback = fallbackReceipt(assistantDetail);
    yield* deps.store.activity.observeRun(latest, fallback, false);
    if (latest.isLatestRun) {
      yield* deps.store.upsertSessionReceipt(
        session.ownerId,
        event.threadId,
        fallback,
        event.runId,
      );
      yield* writeOpenSessionLedger(deps);
    }
    yield* deliverReceipt(deps, delivery, {
      threadId: event.threadId,
      homeThreadId: session.homeThreadId,
      runId: event.runId,
      title: session.thread.title,
      receipt: fallback,
      outcome: "completed",
    });
    return true;
  }

  if (!latest.isLatestRun) return false;
  const recovered = yield* handleStoppedRun(deps, delivery, session, latest, event.status);
  if (recovered !== null) return recovered;

  const fallback = {
    status: "blocked",
    outcome: assistantDetail
      ? `Session ${event.status}: ${assistantDetail}`
      : `Session ended (${event.status}).`,
    artifacts: [],
  } satisfies BotSessionReceipt;
  yield* deps.store.upsertSessionReceipt(session.ownerId, event.threadId, fallback, event.runId);
  yield* writeOpenSessionLedger(deps);
  yield* deliverReceipt(deps, delivery, {
    threadId: event.threadId,
    homeThreadId: session.homeThreadId,
    runId: event.runId,
    title: session.thread.title,
    receipt: fallback,
    outcome: "failed",
  });
  return true;
});

const readHistory = Effect.fn("bot.readActivityHistory")(function* (deps: BotHomeDeps) {
  const { activityHistory, historicalLaunches } = deps.orchestration;
  if (!activityHistory) return Stream.empty;
  const homes = yield* deps.store.getHomesByBot();
  const parents = new Map(
    [...homes].flatMap(([id, h]) =>
      h.homeThreadId ? [[h.homeThreadId, { id, ...h }] as const] : [],
    ),
  );
  if (
    historicalLaunches &&
    parents.size &&
    !(yield* deps.store.getSetting("activity:imported-launches"))
  ) {
    for (const launch of yield* historicalLaunches([...parents.keys()])) {
      const owner = parents.get(launch.senderId);
      if (owner && launch.projectId !== owner.projectId)
        yield* deps.store.activity.registerDispatch(
          launch.threadId,
          owner.id,
          launch.projectId,
          launch.senderId,
        );
    }
    yield* deps.store.setSetting("activity:imported-launches", "1");
  }
  const stream = activityHistory(
    [...homes.values()].map((h) => h.projectId),
    yield* deps.store.activity.crossThreadIds(),
  );
  return stream.pipe(
    Stream.filter((row) => !parents.has(row.threadId)),
    Stream.map((row) => ({ ...row, type: "restore" as const })),
  );
});

const restoreActivityRow = Effect.fn("bot.restoreActivityRow")(function* (
  deps: BotHomeDeps,
  row: BotActivityHistoryRow,
) {
  if (row.deleted) return yield* deps.store.activity.markDeleted(row.threadId);
  const session = yield* resolveBotSession(deps, row.threadId);
  if (!session) return;
  yield* deps.store.activity.observeThread(
    session.ownerId,
    session.thread,
    session.crossProject ? null : maintenanceKind(session.thread.title),
  );
  if (!row.runId || (yield* deps.store.activity.hasRun(row.runId, row.status))) return;
  const run = yield* deps.orchestration.readRunResult(row.threadId, row.runId);
  if (!run) return;
  const output = decodeReceipt(run.output);
  const receipt =
    output._tag === "Some"
      ? output.value
      : run.status === "completed" &&
          !(run.scheduledTaskId && run.assistantText?.trim() === "NO_ACTION") &&
          (session.crossProject || run.scheduledTaskId !== undefined || run.createdBy === "agent")
        ? fallbackReceipt(run.assistantText)
        : null;
  yield* deps.store.activity.observeRun(run, receipt, output._tag === "Some");
  if (
    receipt &&
    run.isLatestRun &&
    (session.crossProject || run.createdBy === "agent") &&
    (session.crossProject || !maintenanceKind(session.thread.title)) &&
    !(run.scheduledTaskId && run.assistantText?.trim() === "NO_ACTION")
  ) {
    const saved = (yield* deps.store.listSessionReceipts(session.ownerId, [row.threadId]))[0];
    if (
      !saved ||
      !botReceiptMatchesRun(
        { runId: run.runId, requestedAt: run.activity?.requestedAt ?? null },
        saved.runId,
        saved.receivedAt,
      ) ||
      (output._tag === "Some" && !saved.hasStructuredReceipt)
    ) {
      yield* deps.store.upsertSessionReceipt(
        session.ownerId,
        row.threadId,
        receipt,
        run.runId,
        output._tag === "Some",
      );
    }
  }
});

/** A scoped fiber, so disabling or reloading the bot module stops it. */
export function startBotEventSyncWorker(
  deps: BotHomeDeps,
  review?: SkillReviewService,
  delivery?: HomeNoticeDelivery,
  dream?: DreamService,
  bans?: BanPolicy,
) {
  const silenceCheck = Stream.tick(SILENCE_CHECK_INTERVAL_MS).pipe(
    Stream.map(() => "check-silence" as const),
  );
  const restore = Stream.unwrap(readHistory(deps)).pipe(
    Stream.concat(Stream.make("history-ready" as const)),
    Stream.catchCause((cause) =>
      Stream.fromEffect(Effect.logWarning("bot activity restore failed", { cause })).pipe(
        Stream.drain,
      ),
    ),
  );
  return deps.orchestration.subscribeThreadEvents().pipe(
    Stream.merge(restore, { haltStrategy: "left" }),
    Stream.merge(silenceCheck, { haltStrategy: "left" }),
    Stream.runForEach((event) => {
      if (event === "history-ready")
        return writeOpenSessionLedger(deps).pipe(
          Effect.catchCause((cause) => Effect.logWarning("bot ledger restore failed", { cause })),
        );
      if (typeof event !== "string" && event.type === "restore")
        return restoreActivityRow(deps, event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot activity row restore failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        );
      return event === "check-silence"
        ? checkSilentSessions(deps, delivery).pipe(
            Effect.catchCause((cause) => Effect.logWarning("bot silence check failed", { cause })),
          )
        : applyThreadLifecycleEvent(deps, event, review, delivery, dream, bans).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("bot session receipt failed", { threadId: event.threadId, cause }),
            ),
          );
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
}
