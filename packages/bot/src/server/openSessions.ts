import * as Effect from "effect/Effect";

import { SKILL_REVIEW_TITLE_PREFIX } from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";

export const readOpenBotSessions = Effect.fn("bot.readOpenSessions")(function* (deps: BotHomeDeps) {
  const homes = yield* deps.store.getHomesByBot();
  const projectIds = [...homes.values()].flatMap((home) => home.projectId ?? []);
  const homeIds = new Set([...homes.values()].map((home) => home.homeThreadId));
  return (yield* deps.orchestration.readOpenSessions(projectIds)).filter(
    (thread) =>
      !homeIds.has(thread.threadId) && !thread.title.startsWith(SKILL_REVIEW_TITLE_PREFIX),
  );
});

export const readOpenBotReceipts = Effect.fn("bot.readOpenReceipts")(function* (deps: BotHomeDeps) {
  const threads = yield* readOpenBotSessions(deps);
  if (threads.length === 0) return [];
  const ids = threads.map((thread) => thread.threadId);
  const homes = yield* deps.store.getHomesByBot();
  const receipts = yield* Effect.forEach([...homes.keys()], (botId) =>
    deps.store.listSessionReceipts(botId, ids),
  );
  return receipts.flat();
});
