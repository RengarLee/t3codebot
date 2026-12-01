import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import { MAIN_BOT_ID } from "../contracts.ts";
import { readBanOrders, type BanOrder } from "./banEvidence.ts";
import type { BotToolGuardInput } from "./banGuard.ts";
import { banStateMessage, formatBanStop } from "./banMessages.ts";
import { banHost, checkBannedAction, isEnforceableBan } from "./bans.ts";
import type { BotBan, BotStoreShape } from "./db.ts";
import type { BotHostOrchestrationShape, BotServerHostShape } from "./host.ts";

export interface BanPolicyDeps {
  readonly lock: Semaphore.Semaphore;
  readonly store: Pick<
    BotStoreShape,
    "getHome" | "getHomesByBot" | "listActiveBans" | "addBan" | "voidBans"
  >;
  readonly orchestration: Pick<BotHostOrchestrationShape, "readThreadMessages">;
  readonly postNotice: BotServerHostShape["postNotice"];
  /** Rewrites the main bot's AGENTS.md, serialized with its other writers. */
  readonly refreshInstructions: Effect.Effect<void>;
}

/** Reconciles website bans with the latest verified Home order for each site. */
export const syncHomeBans = Effect.fn("bot.bans.syncHome")(
  function* (deps: BanPolicyDeps, threadId: string) {
    const home = yield* deps.store.getHome(MAIN_BOT_ID);
    if (home?.homeThreadId == null || home.homeThreadId !== threadId) return;
    const messages = yield* deps.orchestration.readThreadMessages(threadId, { userOnly: true });
    if (messages === null) return yield* Effect.die(new Error("Bot Home evidence is unavailable"));
    const orders = new Map<string, { order: BanOrder; messageId: string }>();
    for (const message of messages) {
      if (message.role !== "user" || message.createdBy !== "user") continue;
      for (const order of readBanOrders(message.text)) {
        orders.set(order.host, { order, messageId: message.id });
      }
    }

    const active = yield* deps.store.listActiveBans();
    const changes: Array<{ readonly ban: BotBan; readonly state: "active" | "lifted" }> = [];
    for (const { order, messageId } of orders.values()) {
      const matching = active.filter(
        (ban) => ban.action === "open_url" && banHost(ban.target) === order.host,
      );
      if (order.intent === "ban") {
        if (matching.length > 0) continue;
        const added = yield* deps.store.addBan({
          action: "open_url",
          target: order.host,
          rule: order.words,
          threadId,
          messageId,
        });
        if (added !== null) changes.push({ ban: added, state: "active" });
        continue;
      }
      for (const ban of matching) {
        if ((yield* deps.store.voidBans([ban.id])) > 0) {
          changes.push({ ban: { ...ban, rule: order.words }, state: "lifted" });
        }
      }
    }
    if (changes.length === 0) return;

    yield* deps.refreshInstructions;
    for (const { ban, state } of changes) {
      yield* deps
        .postNotice({
          threadId,
          text: banStateMessage(state, ban.target, ban.rule),
          clientRequestId: `bot:ban:${ban.id}:${state}`,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Bot could not post the ban notice", { banId: ban.id, cause }),
          ),
        );
    }
  },
  (effect, deps) => deps.lock.withPermit(effect),
);

/** The refusal for a tool call or turn in the main bot's project, or null to let it go ahead. */
export const checkBotPermission = Effect.fn("bot.bans.checkPermission")(function* (
  deps: BanPolicyDeps,
  input: BotToolGuardInput,
) {
  const main = (yield* deps.store.getHomesByBot()).get(MAIN_BOT_ID);
  if (main === undefined || main.projectId !== input.projectId) return null;
  if (main.homeThreadId !== null) yield* syncHomeBans(deps, main.homeThreadId);
  const bans = yield* deps.store.listActiveBans();
  const first = bans.find(isEnforceableBan);
  if (first === undefined) return null;
  const decision =
    input.toolName === undefined
      ? { ban: first, reason: "provider" as const }
      : checkBannedAction(
          bans,
          { toolName: input.toolName, input: input.toolInput },
          input.projectId,
        );
  return decision === null
    ? null
    : formatBanStop(decision.reason, decision.ban.rule, input.toolName ?? input.provider);
});
