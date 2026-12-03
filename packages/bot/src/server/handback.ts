import * as Effect from "effect/Effect";

import type { BotHandbackMemory, BotSessionReceipt } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import type {
  BotDeliveryMemoryContext,
  BotHostOrchestrationShape,
  BotHostThreadMessage,
} from "./host.ts";
import {
  parseShortId,
  type MemoryKind,
  type NewMemoryItem,
  type MemoryQuoteRange,
} from "./memoryStore.ts";

export const MEMORY_TEXT_MAX_LENGTH = 300;

const SENSITIVE =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|(?:password|passwd|token|api[_ -]?key|secret|密码|口令|验证码)\s*[:=：]\s*\S+)/i;

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(text);
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

export function findQuote(
  messages: ReadonlyArray<BotHostThreadMessage>,
  quote: string,
): Omit<MemoryQuoteRange, "threadId"> | null {
  const wanted = normalize(quote);
  if (wanted.length === 0) return null;
  const length = wanted.replace(/[.!?。！？]+$/u, "").length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    const original = normalize(message.text);
    const start = original.indexOf(wanted);
    if (start >= 0 && (original === wanted || [...wanted].length >= 3)) {
      return { messageId: message.id, start, end: start + length };
    }
  }
  return null;
}

export const findQuotedMessage = (
  messages: ReadonlyArray<BotHostThreadMessage>,
  quote: string,
): string | null => findQuote(messages, quote)?.messageId ?? null;

/** A handed-back memory as a temporary row, or null when a rule drops it. */
export function toTempItem(
  item: BotHandbackMemory,
  threadId: string | null,
  messageId: string | null,
): NewMemoryItem | null {
  const text = item.text.trim();
  if (
    text.length === 0 ||
    /[\r\n]/.test(text) ||
    [...text].length > MEMORY_TEXT_MAX_LENGTH ||
    isSensitive(text)
  ) {
    return null;
  }
  const domains = [...new Set(item.domains.map((domain) => domain.trim()))].filter(
    (domain) => domain.length > 0,
  );
  const pinned = item.pinned && item.source === "user";
  const row = { text, domains, pinned, status: "temp", threadId, messageId } as const;
  if (item.type === "fact") {
    const entity = item.entity.trim();
    return entity.length === 0 ? null : { ...row, kind: "fact", entity, source: item.source };
  }
  return item.source === "external" ? null : { ...row, kind: "note", source: item.source };
}

export interface MemoryIngestDeps {
  readonly store: BotStoreShape;
  readonly orchestration: BotHostOrchestrationShape;
}

const resolveMemoryItems = Effect.fn("bot.memory.resolveItems")(function* (
  deps: MemoryIngestDeps,
  threadId: string,
  items: ReadonlyArray<BotHandbackMemory>,
  homeThreadId?: string,
  sources?: BotDeliveryMemoryContext["sources"],
) {
  if (items.length === 0) return [];
  const messages = (yield* deps.orchestration.readThreadMessages(threadId)) ?? [];
  const sourceIds = sources && new Set(sources.map((source) => source.messageId));
  const localMessages = sourceIds
    ? messages.filter((message) => sourceIds.has(message.id))
    : messages;
  const homeMessages =
    homeThreadId && items.some((item) => item.source === "user")
      ? ((yield* deps.orchestration.readThreadMessages(homeThreadId)) ?? []).filter(
          (m) => m.role === "user" && m.createdBy === "user",
        )
      : [];
  const userMessages = localMessages.filter(
    (message) => message.role === "user" && message.createdBy === "user",
  );
  const dispatches = messages.filter((m) => m.role === "user" && m.createdBy === "agent");
  return items.flatMap((item) => {
    const candidates = item.source === "user" ? userMessages : localMessages;
    const messageId = findQuotedMessage(candidates, item.quote);
    if (item.source === "user" && messageId === null) {
      if (!homeThreadId) return [];
      const dispatchIds = new Set(
        dispatches.flatMap((dispatch) => findQuotedMessage([dispatch], item.quote) ?? []),
      );
      if (dispatchIds.size === 0) return [];
      const parentIds =
        sources &&
        new Set(
          sources
            .filter(
              (source) =>
                source.dispatchMessageId != null && dispatchIds.has(source.dispatchMessageId),
            )
            .map((source) => source.messageId),
        );
      const parents = parentIds
        ? homeMessages.filter((message) => parentIds.has(message.id))
        : homeMessages;
      const origin = findQuotedMessage(parents, item.quote);
      return origin ? (toTempItem(item, homeThreadId, origin) ?? []) : [];
    }
    return toTempItem(item, threadId, messageId) ?? [];
  });
});

export const ingestMemoryItems = Effect.fn("bot.memory.ingestItems")(function* (
  deps: MemoryIngestDeps,
  threadId: string,
  items: ReadonlyArray<BotHandbackMemory>,
  now: string,
) {
  return yield* deps.store.memory.insert(yield* resolveMemoryItems(deps, threadId, items), now);
});

/** Short ids of facts and notes; anything else is ignored. */
export function memoryRefs(
  ids: ReadonlyArray<string>,
): ReadonlyArray<{ readonly kind: MemoryKind; readonly id: number }> {
  return ids.flatMap((value) => {
    const ref = parseShortId(value);
    return ref?.table === "fact" || ref?.table === "note" ? [{ kind: ref.table, id: ref.id }] : [];
  });
}

/** A session that read outside content writes no memories; what it used still counts. */
export const ingestHandback = Effect.fn("bot.memory.ingestHandback")(function* (
  deps: MemoryIngestDeps,
  threadId: string,
  receipt: BotSessionReceipt,
  now: string,
  homeThreadId?: string,
  runId?: string,
  isLatestRun = true,
) {
  const used = memoryRefs(receipt.used ?? []);
  const outside =
    receipt.readOutsideContent || (yield* deps.store.memory.readOutsideContent(threadId));
  const items = outside ? [] : (receipt.memories ?? []);
  // The thread already includes later turns by the time a delayed receipt arrives.
  const context =
    !isLatestRun && items.length > 0 && runId && homeThreadId
      ? yield* deps.orchestration.readDeliveryMemoryContext(threadId, runId, homeThreadId, 0)
      : null;
  const rows = yield* resolveMemoryItems(
    deps,
    threadId,
    items,
    homeThreadId,
    isLatestRun ? undefined : (context?.sources ?? []),
  );
  return yield* deps.store.memory.applyHandback(runId, rows, used, now);
});

/** The message a memory points at and the turn next to it: its reply, or the question it answered. */
export const readOriginalTurn = Effect.fn("bot.memory.readOriginalTurn")(function* (
  orchestration: BotHostOrchestrationShape,
  threadId: string,
  messageId: string,
) {
  const messages = (yield* orchestration.readThreadMessages(threadId)) ?? [];
  const index = messages.findIndex((message) => message.id === messageId);
  const message = messages[index];
  if (message === undefined) return null;
  const neighbor =
    message.role === "user"
      ? messages.slice(index + 1).find((other) => other.role === "assistant")
      : messages
          .slice(0, index)
          .reverse()
          .find((other) => other.role === "user");
  return { message, neighbor: neighbor ?? null };
});
