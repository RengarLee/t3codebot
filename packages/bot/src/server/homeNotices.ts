import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  MAIN_BOT_ID,
  botDeliveryWakeDetail,
  botReceiptDeliveryId,
  type BotSessionReceipt,
} from "../contracts.ts";
import type { BotHomeNotice } from "./db.ts";
import type { BotHomeDeps } from "./home.ts";
import { sendHomeWake } from "./homeContext.ts";
import type { BotHostThreadLifecycleEvent } from "./host.ts";
import { formatSessionLink, readOpenBotSessions, writeOpenSessionLedger } from "./openSessions.ts";
import { recordDeliveryMemory } from "./memoryTally.ts";

const DELIVERY_WINDOW_MS = 1_000;
const MAX_BATCH_SIZE = 5;

type ReceiptNotice = Pick<BotHomeNotice, "id" | "threadId" | "title" | "text" | "outcome"> & {
  readonly kind: "delivery" | "urgent";
};

export const makeHomeNoticeDelivery = Effect.fn("bot.makeHomeNoticeDelivery")(function* (
  deps: BotHomeDeps,
) {
  const lock = yield* Semaphore.make(1);

  const flush = lock.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const ready = yield* deps.store.readyHomeNotices(now);
      if (!ready.some((notice) => notice.availableAt <= now)) return;
      const home = yield* deps.store.getHome(MAIN_BOT_ID);
      if (home?.homeThreadId == null || (yield* deps.orchestration.isThreadBusy(home.homeThreadId)))
        return;

      const sessions = yield* readOpenBotSessions(deps);
      const byId = new Map(sessions.map((session) => [session.threadId, session]));
      const gone = ready.filter((notice) => !byId.has(notice.threadId));
      if (gone.length > 0) yield* deps.store.finishHomeNotices(gone.map((notice) => notice.id));
      const eligible = ready.filter((notice) => {
        const session = byId.get(notice.threadId);
        return (
          session !== undefined &&
          (session.snoozedUntil === null || Date.parse(session.snoozedUntil) <= now)
        );
      });
      if (!eligible.some((notice) => notice.availableAt <= now)) return;
      const reserved = eligible.find((notice) => notice.batchId !== null)?.batchId;
      const pending =
        reserved == null ? eligible : eligible.filter((notice) => notice.batchId === reserved);
      const latestByThread = new Map<string, BotHomeNotice>();
      for (const notice of pending) {
        const previous = latestByThread.get(notice.threadId);
        const currentRunId = byId.get(notice.threadId)?.runId;
        if (
          previous !== undefined &&
          ((currentRunId != null && previous.id === botReceiptDeliveryId(currentRunId)) ||
            (previous.kind !== "reminder" && notice.kind === "reminder"))
        ) {
          continue;
        }
        latestByThread.set(notice.threadId, notice);
      }
      const notices = [...latestByThread.values()]
        .sort(
          (a, b) =>
            Number(b.kind === "urgent") - Number(a.kind === "urgent") ||
            a.availableAt - b.availableAt,
        )
        .slice(0, MAX_BATCH_SIZE);
      const first = notices[0];
      if (first === undefined) return;
      const batchId = reserved ?? `bot:notice:${first.id}`;
      const threads = new Set(notices.map((notice) => notice.threadId));
      const selected = pending.filter((notice) => threads.has(notice.threadId));
      if (selected.some((notice) => notice.kind === "reminder")) {
        yield* writeOpenSessionLedger(deps).pipe(
          Effect.catchCause((cause) => Effect.logWarning("bot ledger refresh failed", { cause })),
        );
      }
      const ids = notices.map((notice) => notice.id);
      const superseded = selected.filter(
        (notice) => latestByThread.get(notice.threadId) !== notice,
      );
      if (superseded.length > 0) {
        yield* deps.store.finishHomeNotices(superseded.map((notice) => notice.id));
      }
      if (reserved == null) yield* deps.store.reserveHomeNotices(batchId, ids);
      const deliveryIds = notices.flatMap((notice) =>
        notice.kind === "reminder" ? [] : [notice.id],
      );
      const text = notices
        .map((notice) =>
          notice.kind === "reminder"
            ? `Snoozed ticket is due: ${formatSessionLink(notice.threadId, byId.get(notice.threadId)?.title ?? notice.title)}`
            : notice.text,
        )
        .join("\n\n");
      yield* sendHomeWake(deps.orchestration, {
        threadId: home.homeThreadId,
        text,
        notification: {
          summary:
            notices.length === 1 ? (byId.get(first.threadId)?.title ?? first.title) : "Bot tickets",
          outcome: notices.some((notice) => notice.outcome === "failed") ? "failed" : "updated",
          detail:
            deliveryIds.length > 0
              ? botDeliveryWakeDetail(deliveryIds)
              : BOT_WAKE_NOTIFICATION_DETAIL,
        },
        clientRequestId: batchId,
      });
      yield* deps.store.finishHomeNotices(ids);
    }),
  );

  const publish = Effect.fn("bot.publishHomeNotice")(function* (notice: ReceiptNotice) {
    const now = yield* Clock.currentTimeMillis;
    yield* deps.store.queueHomeNotice({
      ...notice,
      availableAt: now + (notice.kind === "urgent" ? 0 : DELIVERY_WINDOW_MS),
    });
    if (notice.kind === "urgent") yield* flush;
  });

  const scheduleReminder = (threadId: string, snoozedUntil: string) => {
    const id = `snooze:${threadId}:${snoozedUntil}`;
    return deps.store.cancelHomeReminders(threadId, -1, id).pipe(
      Effect.andThen(
        deps.store.queueHomeNotice({
          id,
          threadId,
          kind: "reminder",
          title: "",
          text: "",
          outcome: "updated",
          availableAt: Date.parse(snoozedUntil),
        }),
      ),
    );
  };

  const threadChanged = (
    event: Extract<BotHostThreadLifecycleEvent, { type: "thread_changed" }>,
  ) => {
    if (event.change === "snoozed" && event.snoozedUntil !== null) {
      return scheduleReminder(event.threadId, event.snoozedUntil);
    }
    if (event.change === "unsnoozed" || event.change === "disposition") {
      return deps.store.cancelHomeReminders(
        event.threadId,
        event.change === "unsnoozed" ? Date.parse(event.occurredAt) : -1,
      );
    }
    return Effect.void;
  };

  const start = Effect.gen(function* () {
    const sessions = yield* readOpenBotSessions(deps);
    yield* Effect.forEach(sessions, (session) =>
      session.snoozedUntil === null
        ? Effect.void
        : scheduleReminder(session.threadId, session.snoozedUntil),
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("bot reminder restore failed", { cause })),
    Effect.andThen(
      flush.pipe(
        Effect.catchCause((cause) => Effect.logWarning("bot Home notice failed", { cause })),
        Effect.repeat(Schedule.spaced("500 millis")),
      ),
    ),
    Effect.forkScoped,
  );

  return { publish, threadChanged, flush, start };
});

export type HomeNoticeDelivery = Effect.Success<ReturnType<typeof makeHomeNoticeDelivery>>;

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

/** A matter's result reaches Home only here, as a ticket notice (or directly without the queue). */
export const deliverReceipt = Effect.fn("bot.deliverReceipt")(function* (
  deps: BotHomeDeps,
  delivery: HomeNoticeDelivery | undefined,
  input: {
    readonly threadId: string;
    readonly homeThreadId: string;
    readonly runId: string;
    readonly title: string;
    readonly receipt: BotSessionReceipt;
    readonly outcome: "completed" | "failed";
    /** Guidance for Home appended after the receipt. */
    readonly note?: string | undefined;
  },
) {
  if (input.receipt.status === "waiting_user") return;
  yield* recordDeliveryMemory(deps, input);
  const text = [formatReceiptForHome(input.threadId, input.title, input.receipt)]
    .concat(input.note === undefined ? [] : [input.note])
    .join("\n");
  const id = botReceiptDeliveryId(input.runId);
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
  yield* sendHomeWake(deps.orchestration, {
    threadId: input.homeThreadId,
    text,
    notification: {
      summary: input.title,
      outcome: input.outcome,
      detail: botDeliveryWakeDetail([id]),
    },
    clientRequestId: id,
  });
});
