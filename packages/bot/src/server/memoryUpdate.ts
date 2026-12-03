import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { BotMemoryChange, BotMemoryUpdate } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { findQuote, toTempItem } from "./handback.ts";
import type { BotHostOrchestrationShape } from "./host.ts";
import { lastMemoryBanOrder } from "./memoryBans.ts";
import { exportMemory } from "./memoryExport.ts";
import { isPendingRule } from "./memoryRender.ts";
import {
  banLiftMessageKey,
  formatShortId,
  parseShortId,
  type MemoryItem,
  type MemoryQuoteRange,
} from "./memoryStore.ts";

export interface MemoryUpdateDeps {
  readonly stateDir: string;
  readonly store: BotStoreShape;
  readonly orchestration: BotHostOrchestrationShape;
}

const asItem = (change: BotMemoryChange) => ({ ...change, source: "user" as const });

export const applyMemoryUpdate = Effect.fn("bot.memory.applyUpdate")(function* (
  deps: MemoryUpdateDeps,
  homeThreadId: string,
  update: BotMemoryUpdate,
  runId: string,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const messages = (yield* deps.orchestration.readThreadMessages(homeThreadId)) ?? [];
  const userMessages = messages.filter(
    (message) => message.role === "user" && message.createdBy === "user",
  );
  const applied = yield* deps.store.memory.applyHomeChangesOnce(
    runId,
    Effect.gen(function* () {
      const domains = new Set<string>();
      let top = false;
      const affects = (row: MemoryItem | null) => {
        if (row === null) return;
        if (isPendingRule(row)) top = true;
        if (row.status !== "active") return;
        if (row.domains.length === 0) top = true;
        for (const domain of row.domains) domains.add(domain);
      };
      const preferHomeQuote = Effect.fn("bot.memory.preferHomeQuote")(function* (
        quote: MemoryQuoteRange,
      ) {
        for (const voided of yield* deps.store.memory.preferHomeQuote(quote, now)) affects(voided);
      });
      const report: Array<string> = [];

      for (const change of update.changes) {
        const quoted = findQuote(userMessages, change.quote);
        if (quoted === null) {
          report.push(`${change.id || "memory"} not changed (no matching user quote)`);
          continue;
        }
        const { messageId } = quoted;
        const quote = { ...quoted, threadId: homeThreadId };
        if (change.op === "remember") {
          const item = toTempItem(asItem(change), homeThreadId, messageId);
          if (item !== null) yield* preferHomeQuote(quote);
          const [stored] = item === null ? [] : yield* deps.store.memory.insert([item], now);
          if (!stored && item) {
            const existing = yield* deps.store.memory.matchingInference(item);
            if (existing) {
              const confirmed = yield* deps.store.memory.update(
                existing.kind,
                existing.id,
                {
                  source: "user",
                  threadId: homeThreadId,
                  messageId,
                  pinned: item.pinned || existing.pinned,
                },
                now,
              );
              affects(existing);
              affects(confirmed);
              report.push(`confirmed ${formatShortId({ table: existing.kind, id: existing.id })}`);
              continue;
            }
          }
          if (stored !== undefined) affects(stored);
          report.push(
            stored === undefined
              ? `not remembered (empty, secret, too long, or already known): ${change.text}`
              : `remembered ${formatShortId({ table: stored.kind, id: stored.id })} for now; it is confirmed tonight`,
          );
          continue;
        }
        const ref = parseShortId(change.id);
        if (change.op === "void" && ref?.table === "ban") {
          const ban = (yield* deps.store.memory.listBans()).find((b) => b.id === ref.id);
          if (!ban) {
            report.push(`${change.id} not found`);
            continue;
          }
          if (ban.status === "void") {
            report.push(`${change.id} already cancelled`);
            continue;
          }
          if (ban.action === "open_url") {
            report.push(
              `${change.id} is active; send an explicit website unban or “cancel ${change.id}” in Home`,
            );
            continue;
          }
          const index = userMessages.findIndex((m) => m.id === messageId);
          const message = userMessages[index]!;
          const sourceIndex =
            ban.threadId === homeThreadId
              ? userMessages.findIndex((m) => m.id === ban.messageId)
              : -1;
          if (
            sourceIndex > index ||
            (ban.threadId !== homeThreadId &&
              message.createdAt &&
              message.createdAt < ban.createdAt) ||
            userMessages
              .slice(index + 1)
              .some((later) => lastMemoryBanOrder(ban, later.text)?.intent === "ban") ||
            lastMemoryBanOrder(ban, message.text, change.quote)?.intent !== "lift"
          ) {
            report.push(`${change.id} needs an explicit request to lift this ban`);
            continue;
          }
          yield* deps.store.memory.voidBan(ban.id);
          yield* deps.store.memory.setSetting(banLiftMessageKey(homeThreadId, ban.id), message.id);
          top = true;
          report.push(`${change.id} cancelled`);
          continue;
        }
        const old =
          ref?.table === "fact" || ref?.table === "note"
            ? yield* deps.store.memory.get(ref.table, ref.id)
            : null;
        if (old === null || old.status === "void") {
          report.push(`${change.id || "(no id)"} not found`);
          continue;
        }
        const id = formatShortId({ table: old.kind, id: old.id });
        switch (change.op) {
          case "edit": {
            const draft = toTempItem(
              {
                ...asItem(change),
                type: old.kind,
                entity: old.kind === "fact" ? change.entity.trim() || old.entity : "",
                domains: old.domains,
                pinned: old.pinned,
              },
              homeThreadId,
              messageId,
            );
            const next =
              draft === null
                ? null
                : yield* deps.store.memory.supersede(
                    old.kind,
                    old.id,
                    { ...draft, status: old.status === "temp" ? "temp" : "active" },
                    now,
                  );
            report.push(
              next === null
                ? `${id} not changed (empty, secret, or too long)`
                : `${id} replaced by ${formatShortId({ table: next.kind, id: next.id })}`,
            );
            if (next !== null) {
              affects(old);
              affects(next);
              yield* preferHomeQuote(quote);
            }
            break;
          }
          case "void":
            yield* deps.store.memory.void(old.kind, old.id, now);
            report.push(`${id} cancelled`);
            affects(old);
            break;
          case "pin":
          case "unpin":
            affects(old);
            affects(
              change.op === "pin" && old.source === "inferred"
                ? yield* deps.store.memory.update(
                    old.kind,
                    old.id,
                    { pinned: true, source: "user", threadId: homeThreadId, messageId },
                    now,
                  )
                : yield* deps.store.memory.setPinned(old.kind, old.id, change.op === "pin", now),
            );
            report.push(
              `${id} ${change.op === "pin" ? "now holds from now on" : "no longer pinned"}`,
            );
            break;
        }
      }
      return { top, domains: [...domains], report };
    }),
  );
  if (applied.top || applied.domains.length > 0) yield* exportMemory(deps, applied);
  return applied.report;
});
