import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { MAIN_BOT_ID, botReceiptMatchesRun } from "../contracts.ts";
import { maintenanceKind } from "./activityStore.ts";
import type { BotHomeDeps } from "./home.ts";
import { writeFileIfChanged } from "./registry.ts";
import { resolveBotStoragePaths } from "./storage.ts";

export const isLiveSessionStatus = (status: string | null | undefined) =>
  ["preparing", "queued", "starting", "running", "waiting"].includes(status ?? "idle");

export const readOpenBotSessions = Effect.fn("bot.readOpenSessions")(function* (deps: BotHomeDeps) {
  const homes = yield* deps.store.getHomesByBot();
  const projectIds = [...homes.values()].flatMap((home) => home.projectId ?? []);
  const homeIds = new Set([...homes.values()].map((home) => home.homeThreadId));
  const crossIds = yield* deps.store.activity.crossThreadIds();
  const crossSet = new Set(crossIds);
  const threads = yield* deps.orchestration.readOpenSessions(projectIds, crossIds);
  const hidden = yield* deps.store.activity.hiddenTickets(threads.map((thread) => thread.threadId));
  return threads.filter(
    (thread) =>
      !homeIds.has(thread.threadId) &&
      !hidden.has(thread.threadId) &&
      (crossSet.has(thread.threadId) || !maintenanceKind(thread.title)),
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

export const readOpenSnapshot = Effect.fn("bot.readOpenSnapshot")(function* (deps: BotHomeDeps) {
  const threads = yield* readOpenBotSessions(deps);
  if (threads.length === 0) return { threads, receipts: [] };
  const byId = new Map(threads.map((thread) => [thread.threadId, thread]));
  const ids = [...byId.keys()];
  const homes = yield* deps.store.getHomesByBot();
  const receipts = yield* Effect.forEach([...homes.keys()], (botId) =>
    deps.store.listSessionReceipts(botId, ids),
  );
  return {
    threads,
    receipts: receipts
      .flat()
      .filter((receipt) =>
        botReceiptMatchesRun(byId.get(receipt.threadId) ?? null, receipt.runId, receipt.receivedAt),
      ),
  };
});

export function formatSessionLink(threadId: string, title: string) {
  const safeTitle = title.replaceAll(/\r?\n/g, " ").replaceAll("[", "(").replaceAll("]", ")");
  return `[${safeTitle}](t3-thread://v1/${threadId})`;
}

export const writeOpenSessionLedger = Effect.fn("bot.writeOpenSessionLedger")(function* (
  deps: BotHomeDeps,
) {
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
