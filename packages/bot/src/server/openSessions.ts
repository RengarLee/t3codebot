import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ThreadId } from "@t3tools/contracts";

import { MAIN_BOT_ID, botReceiptMatchesRun, type BotTicketsSnapshot } from "../contracts.ts";
import { maintenanceKind } from "./activityStore.ts";
import type { BotHomeDeps } from "./home.ts";
import { writeFileIfChanged } from "./registry.ts";
import { resolveBotStoragePaths } from "./storage.ts";

export const isLiveSessionStatus = (status: string | null | undefined) =>
  ["preparing", "queued", "starting", "running", "waiting"].includes(status ?? "idle");

const isWorkTicket = (
  thread: { readonly threadId: string; readonly title: string },
  crossProject: boolean,
  hidden: ReadonlySet<string>,
) => !hidden.has(thread.threadId) && (crossProject || !maintenanceKind(thread.title));

export const readOpenBotSessions = Effect.fn("bot.readOpenSessions")(function* (deps: BotHomeDeps) {
  const home = yield* deps.store.getHome(MAIN_BOT_ID);
  if (home?.projectId == null) return [];
  const crossIds = yield* deps.store.activity.crossThreadIds(MAIN_BOT_ID);
  const crossSet = new Set(crossIds);
  const threads = yield* deps.orchestration.readOpenSessions([home.projectId], crossIds);
  const hidden = yield* deps.store.activity.hiddenTickets(threads.map((thread) => thread.threadId));
  return threads.filter(
    (thread) =>
      thread.threadId !== home.homeThreadId &&
      isWorkTicket(thread, crossSet.has(thread.threadId), hidden),
  );
});

/** A thread in some bot's project other than Home, with the bot that owns it and Home's thread. */
export const resolveBotSession = Effect.fn("bot.resolveBotSession")(function* (
  deps: BotHomeDeps,
  threadId: string,
) {
  const thread = yield* deps.orchestration.getThread(threadId);
  if (thread === null) return null;
  const homes = yield* deps.store.getHomesByBot();
  const dispatchOwner = yield* deps.store.activity.dispatchOwner(threadId);
  const ownerId =
    dispatchOwner ?? [...homes].find(([, home]) => home.projectId === thread.projectId)?.[0];
  const homeThreadId =
    (dispatchOwner && homes.get(dispatchOwner)?.homeThreadId) ||
    homes.get(MAIN_BOT_ID)?.homeThreadId;
  if (
    !ownerId ||
    !homeThreadId ||
    [...homes.values()].some((home) => home.homeThreadId === threadId)
  ) {
    return null;
  }
  return {
    ownerId,
    crossProject: dispatchOwner !== undefined,
    homeThreadId,
    thread,
  };
});

export type BotSession = NonNullable<Effect.Success<ReturnType<typeof resolveBotSession>>>;

export const canControlHomeTicket = Effect.fn("bot.canControlHomeTicket")(function* (
  deps: BotHomeDeps,
  threadId: string,
  action: "stop" | "settle",
) {
  const session = yield* resolveBotSession(deps, threadId);
  if (session?.ownerId !== MAIN_BOT_ID) return false;
  if (session.thread.settledAt != null) {
    return (
      action === "settle" &&
      isWorkTicket(
        session.thread,
        session.crossProject,
        yield* deps.store.activity.hiddenTickets([threadId]),
      )
    );
  }
  return (yield* readOpenBotSessions(deps)).some((ticket) => ticket.threadId === threadId);
});

export const readOpenSnapshot = Effect.fn("bot.readOpenSnapshot")(function* (deps: BotHomeDeps) {
  const threads = yield* readOpenBotSessions(deps);
  if (threads.length === 0) return { threads, receipts: [] };
  const byId = new Map(threads.map((thread) => [thread.threadId, thread]));
  const ids = [...byId.keys()];
  const receipts = yield* deps.store.listSessionReceipts(MAIN_BOT_ID, ids);
  return {
    threads,
    receipts: receipts.filter((receipt) =>
      botReceiptMatchesRun(byId.get(receipt.threadId) ?? null, receipt.runId, receipt.receivedAt),
    ),
  };
});

export const readTicketsSnapshot = Effect.fn("bot.readTicketsSnapshot")(function* (
  deps: BotHomeDeps,
) {
  const { threads, receipts } = yield* readOpenSnapshot(deps);
  const recentlySettled = yield* deps.store.activity.recentSettledDispatches(MAIN_BOT_ID);
  const tickets = new Map(recentlySettled.map((thread) => [thread.threadId, thread.projectId]));
  for (const { threadId, projectId } of threads) {
    if (projectId) tickets.set(threadId, projectId);
  }
  return {
    receipts: receipts.map(({ receivedAt, ...receipt }) => ({
      ...receipt,
      threadId: ThreadId.make(receipt.threadId),
      updatedAt: receivedAt,
    })),
    tickets: [...tickets].map(([threadId, projectId]) => ({
      threadId: ThreadId.make(threadId),
      projectId,
    })),
  } satisfies BotTicketsSnapshot;
});

export function formatSessionLink(threadId: string, title: string) {
  const safeTitle = title.replaceAll(/\r?\n/g, " ").replaceAll("[", "(").replaceAll("]", ")");
  return `[${safeTitle}](t3-thread://v1/${threadId})`;
}

const writeLedger = Effect.fn("bot.writeOpenSessionLedger")(function* (deps: BotHomeDeps) {
  const path = yield* Path.Path;
  const { directory } = yield* resolveBotStoragePaths(deps.stateDir);
  const { threads, receipts } = yield* readOpenSnapshot(deps);
  const now = yield* Clock.currentTimeMillis;
  const byThread = new Map(receipts.map((receipt) => [receipt.threadId, receipt]));
  const rows = [...threads]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((thread) => {
      const receipt = byThread.get(thread.threadId);
      const runStatus = thread.runStatus ?? "idle";
      const isLive = isLiveSessionStatus(runStatus);
      const status =
        receipt?.status === "needs_decision" && (!isLive || receipt.runId != null)
          ? receipt.status
          : isLive || runStatus === "failed"
            ? runStatus
            : (receipt?.status ?? runStatus);
      const details = receipt?.outcome.trim().replaceAll(/\s+/g, " ").slice(0, 800);
      return [
        `- ${formatSessionLink(thread.threadId, thread.title)}`,
        status,
        `updated ${thread.updatedAt}`,
        ...(thread.snoozedUntil !== null && Date.parse(thread.snoozedUntil) > now
          ? [`snoozed until ${thread.snoozedUntil}`]
          : []),
        ...(details ? [details] : []),
      ].join(" · ");
    });
  yield* writeFileIfChanged(
    path.join(directory, MAIN_BOT_ID, "workspace", "OPEN_SESSIONS.md"),
    ["# Open sessions", "", ...(rows.length === 0 ? ["None."] : rows), ""].join("\n"),
  );
});

export const writeOpenSessionLedger = (deps: BotHomeDeps) =>
  writeLedger(deps).pipe(Effect.ensuring(deps.publishTicketsChanged ?? Effect.void));
