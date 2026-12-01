import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import { MAIN_BOT_ID } from "../contracts.ts";
import { readBanOrders, type BanOrder } from "./banEvidence.ts";
import type { BotToolGuardInput } from "./banGuard.ts";
import { banStateMessage, formatBanStop } from "./banMessages.ts";
import { banHost, checkBannedAction, isEnforceableBan } from "./bans.ts";
import type { BotBan, BotStoreShape } from "./db.ts";
import type { HomeBanEvidence, BotServerHostShape } from "./host.ts";

export interface BanPolicyDeps {
  readonly lock: Semaphore.Semaphore;
  readonly store: Pick<BotStoreShape, "getHome" | "listActiveBans" | "addBan" | "voidBans">;
  readonly readEvidence: BotServerHostShape["readHomeBanEvidence"];
  readonly postNotice: BotServerHostShape["postNotice"];
  /** Rewrites the main bot's AGENTS.md, serialized with its other writers. */
  readonly refreshInstructions: Effect.Effect<void>;
}

export function makeBanPolicy(deps: BanPolicyDeps) {
  let checkpoint: { threadId: string; cursor: number } | undefined;
  let needsRefresh = true;

  const applyOrders = Effect.fn("bot.bans.applyOrders")(function* (
    threadId: string,
    messages: HomeBanEvidence["messages"],
  ) {
    const orders = new Map<string, { order: BanOrder; messageId: string }>();
    for (const message of messages) {
      for (const order of readBanOrders(message.text)) {
        orders.set(order.host, { order, messageId: message.id });
      }
    }

    if (orders.size === 0) return;
    const active = yield* deps.store.listActiveBans();
    const changes: Array<{ readonly ban: BotBan; readonly state: "active" | "lifted" }> = [];
    for (const { order, messageId } of orders.values()) {
      const matching = active.filter(
        (ban) => ban.action === "open_url" && banHost(ban.target) === order.host,
      );
      if (order.intent === "ban") {
        if (matching.length > 0) continue;
        needsRefresh = true;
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
        needsRefresh = true;
        if ((yield* deps.store.voidBans([ban.id])) > 0) {
          changes.push({ ban: { ...ban, rule: order.words }, state: "lifted" });
        }
      }
    }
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
  });

  const reconcile = Effect.fn("bot.bans.reconcile")(function* (
    threadId: string,
    previous: typeof checkpoint,
    batch?: HomeBanEvidence,
  ) {
    const after = checkpoint?.threadId === threadId ? checkpoint.cursor : null;
    const evidence =
      batch !== undefined && previous === checkpoint
        ? batch
        : yield* deps.readEvidence(threadId, after);
    yield* applyOrders(threadId, evidence.messages);
    checkpoint = { threadId, cursor: evidence.cursor };
    if (needsRefresh) {
      yield* deps.refreshInstructions;
      needsRefresh = false;
    }
  });

  const sync = Effect.fn("bot.bans.sync")(function* (threadId: string) {
    const previous = checkpoint;
    if (previous?.threadId === threadId && !needsRefresh) {
      const batch = yield* deps.readEvidence(threadId, previous.cursor);
      if (batch.cursor === previous.cursor && checkpoint === previous && !needsRefresh) return;
      yield* deps.lock.withPermit(reconcile(threadId, previous, batch));
      return;
    }
    yield* deps.lock.withPermit(reconcile(threadId, previous));
  });

  const syncHomeBans = Effect.fn("bot.bans.syncHome")(function* (threadId: string) {
    const home = yield* deps.store.getHome(MAIN_BOT_ID);
    if (home?.homeThreadId === threadId) yield* sync(threadId);
  });

  const checkBotPermission = Effect.fn("bot.bans.checkPermission")(function* (
    input: BotToolGuardInput,
  ) {
    const main = yield* deps.store.getHome(MAIN_BOT_ID);
    if (!main || main.projectId !== input.projectId) return null;
    if (main.homeThreadId !== null) yield* sync(main.homeThreadId);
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
  return { syncHomeBans, checkBotPermission };
}

export type BanPolicy = ReturnType<typeof makeBanPolicy>;
