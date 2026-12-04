import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import { MAIN_BOT_ID } from "../contracts.ts";
import { readBanIdLift, readBanOrders, type BanOrder } from "./banEvidence.ts";
import type { BotToolGuardInput } from "./banGuard.ts";
import type { MemoryBan } from "./memoryStore.ts";
import { banStateMessage, formatBanStop } from "./banMessages.ts";
import { banHost, checkBannedAction, isEnforceableBan } from "./bans.ts";
import type { BotBan, BotStoreShape } from "./db.ts";
import type { HomeBanEvidence, BotServerHostShape } from "./host.ts";

type HomeSiteOrder = BanOrder & {
  readonly messageId: string;
  readonly liftedRow?: MemoryBan;
};

export interface BanPolicyDeps {
  readonly lock: Semaphore.Semaphore;
  readonly store: Pick<
    BotStoreShape,
    "getHome" | "listActiveBans" | "addBan" | "voidBans" | "memory"
  > & { readonly activity?: Pick<BotStoreShape["activity"], "dispatchOwner"> };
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
    const bySite = new Map<string, HomeSiteOrder[]>();
    for (const message of messages) {
      let orders: HomeSiteOrder[];
      const ref = readBanIdLift(message.text);
      if (ref === null) {
        orders = readBanOrders(message.text).map((order) => ({ ...order, messageId: message.id }));
      } else {
        const row = yield* deps.store.memory.getBanByRef(ref);
        const host = row?.action === "open_url" ? banHost(row.target) : null;
        orders =
          row && host
            ? [
                {
                  intent: "lift",
                  host,
                  words: message.text.trim(),
                  messageId: message.id,
                  liftedRow: row,
                },
              ]
            : [];
      }
      for (const order of orders) {
        const existing = bySite.get(order.host);
        if (existing) existing.push(order);
        else bySite.set(order.host, [order]);
      }
    }
    if (bySite.size === 0) return;
    const active = yield* deps.store.listActiveBans();
    const changes: Array<{ readonly ban: BotBan; readonly state: "active" | "lifted" }> = [];
    for (const [host, history] of bySite) {
      const matching = active.filter(
        (ban) => ban.action === "open_url" && banHost(ban.target) === host,
      );
      const key = `home-site-order:${threadId}:${host}`;
      const last = yield* deps.store.memory.getSetting(key);
      // A redelivered event includes every newer Home order. After an upgrade the active row's
      // source is the last order known to have taken effect.
      const start = history.findLastIndex(
        (item) =>
          item.messageId === last ||
          matching.some((ban) => ban.threadId === threadId && ban.messageId === item.messageId),
      );
      if (start === history.length - 1) continue;
      const retiring = new Map<BotBan, string>();
      let pending: HomeSiteOrder | null = null;
      for (const order of history.slice(start + 1)) {
        if (order.intent === "ban") {
          if (matching.length === retiring.size) pending ??= order;
          continue;
        }
        const ref = order.liftedRow;
        if (!ref || (ref.threadId === threadId && pending?.messageId === ref.messageId))
          pending = null;
        for (const ban of matching) {
          if (retiring.has(ban)) continue;
          if (ref && (yield* deps.store.memory.getBanByRef(ban.id))?.id !== ref.id) continue;
          retiring.set(ban, order.words);
        }
      }
      for (const [ban, words] of retiring) {
        needsRefresh = true;
        if ((yield* deps.store.voidBans([ban.id])) > 0 && !pending)
          changes.push({ ban: { ...ban, rule: words }, state: "lifted" });
      }
      if (pending) {
        needsRefresh = true;
        const added = yield* deps.store.addBan({
          action: "open_url",
          target: host,
          rule: pending.words,
          threadId,
          messageId: pending.messageId,
        });
        if (added) changes.push({ ban: added, state: "active" });
      }
      yield* deps.store.memory.setSetting(key, history[history.length - 1]!.messageId);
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
    if (!main) return null;
    if (
      main.projectId !== input.projectId &&
      (!deps.store.activity ||
        (yield* deps.store.activity.dispatchOwner(input.threadId)) !== MAIN_BOT_ID)
    )
      return null;
    if (main.homeThreadId !== null) yield* sync(main.homeThreadId);
    const bans = yield* deps.store.listActiveBans();
    const first = bans.find(isEnforceableBan);
    if (first === undefined) return null;
    const decision =
      input.toolName === undefined
        ? { ban: first, reason: "provider" as const }
        : checkBannedAction(
            bans,
            {
              toolName: input.toolName,
              input: input.toolInput,
              inHome: input.threadId === main.homeThreadId,
            },
            input.projectId,
          );
    return decision === null
      ? null
      : formatBanStop(decision.reason, decision.ban.rule, input.toolName ?? input.provider);
  });
  return { syncHomeBans, checkBotPermission };
}

export type BanPolicy = ReturnType<typeof makeBanPolicy>;
