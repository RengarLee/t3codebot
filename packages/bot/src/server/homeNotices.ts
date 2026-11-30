import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import { BOT_WAKE_NOTIFICATION_DETAIL, MAIN_BOT_ID } from "../contracts.ts";
import type { BotHomeNotice } from "./db.ts";
import type { BotHomeDeps } from "./home.ts";
import type { BotHostThreadLifecycleEvent } from "./host.ts";
import { formatSessionLink, readOpenBotSessions, writeOpenSessionLedger } from "./openSessions.ts";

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
      const selected =
        reserved == null
          ? [...eligible]
              .sort((a, b) => Number(b.kind === "urgent") - Number(a.kind === "urgent"))
              .slice(0, MAX_BATCH_SIZE)
          : eligible.filter((notice) => notice.batchId === reserved);
      const first = selected[0];
      if (first === undefined) return;
      const ids = selected.map((notice) => notice.id);
      const batchId = reserved ?? `bot:notice:${first.id}`;
      if (reserved == null) yield* deps.store.reserveHomeNotices(batchId, ids);

      const lastByThread = new Map(selected.map((notice) => [notice.threadId, notice]));
      for (const notice of selected) {
        if (notice.kind !== "reminder" && lastByThread.get(notice.threadId)?.kind === "reminder") {
          lastByThread.set(notice.threadId, notice);
        }
      }
      const notices = [...lastByThread.values()];
      if (selected.some((notice) => notice.kind === "reminder")) {
        yield* writeOpenSessionLedger(deps).pipe(
          Effect.catchCause((cause) => Effect.logWarning("bot ledger refresh failed", { cause })),
        );
      }
      const text = notices
        .map((notice) =>
          notice.kind === "reminder"
            ? `Snoozed ticket is due: ${formatSessionLink(notice.threadId, byId.get(notice.threadId)?.title ?? notice.title)}`
            : notice.text,
        )
        .join("\n\n");
      yield* deps.orchestration.sendMessage({
        threadId: home.homeThreadId,
        text,
        notification: {
          summary:
            notices.length === 1 ? (byId.get(first.threadId)?.title ?? first.title) : "Bot tickets",
          outcome: notices.some((notice) => notice.outcome === "failed") ? "failed" : "updated",
          detail: BOT_WAKE_NOTIFICATION_DETAIL,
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
