import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { BotMemoryChange, BotMemoryUpdate } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { findQuotedMessage, toTempItem } from "./handback.ts";
import type { BotHostOrchestrationShape } from "./host.ts";
import { exportMemory } from "./memoryExport.ts";
import { formatShortId, parseShortId, type MemoryItem } from "./memoryStore.ts";

export interface MemoryUpdateDeps {
  readonly stateDir: string;
  readonly store: BotStoreShape;
  readonly orchestration: BotHostOrchestrationShape;
}

const asItem = (change: BotMemoryChange) => ({ ...change, source: "user" as const });

/**
 * Applies what the user asked for in Home at once. Only active rows appear in the exported files,
 * so only the files that showed a changed active row are rewritten. Returns one line per change.
 */
export const applyMemoryUpdate = Effect.fn("bot.memory.applyUpdate")(function* (
  deps: MemoryUpdateDeps,
  homeThreadId: string,
  update: BotMemoryUpdate,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const messages = (yield* deps.orchestration.readThreadMessages(homeThreadId)) ?? [];
  const userMessages = messages.filter(
    (message) => message.role === "user" && message.createdBy === "user",
  );
  const domains = new Set<string>();
  let top = false;
  const affects = (row: MemoryItem) => {
    if (row.status !== "active") return;
    if (row.domains.length === 0) top = true;
    for (const domain of row.domains) domains.add(domain);
  };
  const report: Array<string> = [];

  for (const change of update.changes) {
    const messageId = findQuotedMessage(userMessages, change.quote);
    if (messageId === null) {
      report.push(`${change.id || "memory"} not changed (no matching user quote)`);
      continue;
    }
    if (change.op === "remember") {
      const item = toTempItem(asItem(change), homeThreadId, messageId);
      const [stored] = item === null ? [] : yield* deps.store.memory.insert([item], now);
      report.push(
        stored === undefined
          ? `not remembered (empty, secret, too long, or already known): ${change.text}`
          : `remembered ${formatShortId({ table: stored.kind, id: stored.id })} for now; it is confirmed tonight`,
      );
      continue;
    }
    const ref = parseShortId(change.id);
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
            entity: old.kind === "fact" ? old.entity : "",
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
        if (next !== null) affects(old);
        break;
      }
      case "void":
        yield* deps.store.memory.void(old.kind, old.id, now);
        report.push(`${id} cancelled`);
        affects(old);
        break;
      case "pin":
      case "unpin":
        yield* deps.store.memory.setPinned(old.kind, old.id, change.op === "pin", now);
        report.push(`${id} ${change.op === "pin" ? "now holds from now on" : "no longer pinned"}`);
        affects(old);
        break;
    }
  }
  if (top || domains.size > 0) {
    yield* exportMemory(deps, { top, domains: [...domains] });
  }
  return report;
});
