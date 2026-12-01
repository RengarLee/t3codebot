import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  BotSessionReceiptSchema,
  BotMemoryUpdateSchema,
  BotWorkingFoldersUpdateSchema,
  MAIN_BOT_ID,
  DREAM_TITLE_PREFIX,
  isBackgroundThreadTitle,
  type BotSessionReceipt,
} from "../contracts.ts";
import type { DreamService } from "./dream.ts";
import { ingestHandback } from "./handback.ts";
import { applyMemoryUpdate } from "./memoryUpdate.ts";
import type { BotHomeDeps } from "./home.ts";
import type { HomeNoticeDelivery } from "./homeNotices.ts";
import type { BotHostThreadLifecycleEvent } from "./host.ts";
import { formatSessionLink, writeOpenSessionLedger } from "./openSessions.ts";
import { writeFileIfChanged } from "./registry.ts";
import { reconcileScopes } from "./skillReconciler.ts";
import { settleSkillReviewThread, type SkillReviewService } from "./skillReview.ts";
import { resolveBotStoragePaths } from "./storage.ts";
import { renderSessionLog } from "./template.ts";
import { applyBotWorkingFoldersUpdate } from "./workingFolders.ts";

const decodeReceipt = Schema.decodeUnknownOption(BotSessionReceiptSchema);
const decodeWorkingFoldersUpdate = Schema.decodeUnknownOption(BotWorkingFoldersUpdateSchema);
const decodeMemoryUpdate = Schema.decodeUnknownOption(BotMemoryUpdateSchema);

const MAX_HOME_RECEIPT_ARTIFACTS = 3;

function compactTextForHome(receipt: BotSessionReceipt): string {
  const text = receipt.outcome.trim();
  const limit = receipt.status === "needs_decision" || receipt.status === "blocked" ? 800 : 300;
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function formatArtifactLabel(rawArtifact: string): string {
  const artifact = rawArtifact.trim();
  const drivePath = /^[A-Za-z]:[\\/]/.test(artifact);
  if (!drivePath && !artifact.startsWith("/")) return artifact;
  const normalized = drivePath ? `/${artifact.replaceAll("\\", "/")}` : artifact;
  const href = `file://${encodeURI(normalized).replaceAll("#", "%23").replaceAll("?", "%3F")}`;
  const label =
    artifact
      .split(/[\\/]+/)
      .at(-1)
      ?.replaceAll("[", "(")
      .replaceAll("]", ")") ?? artifact;
  return `[${label}](<${href}>)`;
}

function formatReceiptForHome(threadId: string, title: string, receipt: BotSessionReceipt): string {
  const link = formatSessionLink(threadId, title);
  const summary = compactTextForHome(receipt);
  const lines = [`Session finished (${receipt.status}): ${link}`];
  if (summary.length > 0) {
    lines.push(summary);
  }
  if (receipt.artifacts.length > 0) {
    const shown = receipt.artifacts.slice(0, MAX_HOME_RECEIPT_ARTIFACTS).map(formatArtifactLabel);
    const extra = receipt.artifacts.length - shown.length;
    lines.push(`Artifacts: ${shown.join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`);
  }
  return lines.join("\n");
}

const deliverReceipt = Effect.fn("bot.eventSync.deliverReceipt")(function* (
  deps: BotHomeDeps,
  delivery: HomeNoticeDelivery | undefined,
  input: {
    readonly threadId: string;
    readonly homeThreadId: string;
    readonly runId: string;
    readonly title: string;
    readonly receipt: BotSessionReceipt;
    readonly outcome: "completed" | "failed";
  },
) {
  if (input.receipt.status === "waiting_user") return;
  const text = formatReceiptForHome(input.threadId, input.title, input.receipt);
  const id = `bot:receipt:${input.runId}`;
  if (delivery !== undefined) {
    yield* delivery.publish({
      id,
      threadId: input.threadId,
      title: input.title,
      text,
      outcome: input.outcome,
      kind: input.receipt.status === "done" ? "delivery" : "urgent",
    });
    return;
  }
  yield* deps.orchestration.sendMessage({
    threadId: input.homeThreadId,
    text,
    notification: {
      summary: input.title,
      outcome: input.outcome,
      detail: BOT_WAKE_NOTIFICATION_DETAIL,
    },
    clientRequestId: id,
  });
});

const SESSION_LOG_LIMIT = 30;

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
  delivery?: HomeNoticeDelivery,
  dream?: DreamService,
) {
  if (event.type === "thread_changed") {
    const homes = yield* deps.store.getHomesByBot();
    if ([...homes.values()].some((home) => home.projectId === event.projectId)) {
      if (delivery !== undefined) yield* delivery.threadChanged(event);
      yield* writeOpenSessionLedger(deps);
    }
    return false;
  }

  // A background thread (a review, the dream) sits in the bot's project but is nobody's session:
  // it never reaches the receipt logic below, so it cannot wake Home or be settled as a task.
  if (isReviewRelevant(event)) {
    const thread = yield* deps.orchestration.getThread(event.threadId);
    if (thread !== null && isBackgroundThreadTitle(thread.title)) {
      if (thread.title.startsWith(DREAM_TITLE_PREFIX)) {
        if (dream !== undefined) yield* dream.handleThreadEvent(event);
        return false;
      }
      if (review !== undefined) yield* review.handleThreadEvent(event);
      if (event.type === "run_status" && thread.createdByServer === true) {
        const run = yield* deps.orchestration.readRunResult(event.threadId, event.runId);
        if (run?.isLatestRun === true) {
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

    const session = yield* resolveBotSession(deps, event.threadId);
    if (session === null) return false;
    const run = yield* deps.orchestration.readRunResult(event.threadId, event.runId);
    if (run === null || (run.createdBy !== "agent" && run.scheduledTaskId === undefined))
      return false;

    if (receipt._tag === "Some") {
      yield* deps.store.upsertSessionReceipt(session.ownerId, event.threadId, receipt.value);
      if (session.ownerId === MAIN_BOT_ID)
        yield* ingestHandback(
          deps,
          event.threadId,
          receipt.value,
          DateTime.formatIso(yield* DateTime.now),
          session.homeThreadId,
          event.runId,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("bot session memories skipped", { threadId: event.threadId, cause }),
          ),
        );
      if (session.ownerId === MAIN_BOT_ID) yield* writeSessionLog(deps);
      yield* writeOpenSessionLedger(deps);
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

    if (session.ownerId !== MAIN_BOT_ID) return false;

    if (memoryUpdate?._tag === "Some") {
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
      yield* deps.orchestration.sendMessage({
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
  if (latest === null) return false;
  if (latest.createdBy !== "agent" && latest.scheduledTaskId === undefined) return false;

  const receipt = decodeReceipt(latest.output);
  if (receipt._tag === "Some") {
    yield* writeOpenSessionLedger(deps);
    return false;
  }

  const appliedByServer =
    decodeWorkingFoldersUpdate(latest.output)._tag === "Some" ||
    decodeMemoryUpdate(latest.output)._tag === "Some";
  if (appliedByServer && session.ownerId === MAIN_BOT_ID) {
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
    const fallback = {
      status: "done",
      outcome: assistantDetail || "Completed without a structured summary.",
      artifacts: [],
    } satisfies BotSessionReceipt;
    if (latest.isLatestRun) {
      yield* deps.store.upsertSessionReceipt(session.ownerId, event.threadId, fallback);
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

  const fallback = {
    status: "blocked",
    outcome: assistantDetail
      ? `Session ${event.status}: ${assistantDetail}`
      : `Session ended (${event.status}).`,
    artifacts: [],
  } satisfies BotSessionReceipt;
  if (latest.isLatestRun) {
    yield* deps.store.upsertSessionReceipt(session.ownerId, event.threadId, fallback);
    yield* writeOpenSessionLedger(deps);
  }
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

/** A scoped fiber, so disabling or reloading the bot module stops it. */
export function startBotEventSyncWorker(
  deps: BotHomeDeps,
  review?: SkillReviewService,
  delivery?: HomeNoticeDelivery,
  dream?: DreamService,
) {
  return deps.orchestration.subscribeThreadEvents().pipe(
    Stream.runForEach((event) =>
      applyThreadLifecycleEvent(deps, event, review, delivery, dream).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot session receipt failed", { threadId: event.threadId, cause }),
        ),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
}
