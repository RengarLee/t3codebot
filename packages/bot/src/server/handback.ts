import * as Effect from "effect/Effect";

import type { BotHandbackMemory, BotSessionReceipt } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import type { BotHostOrchestrationShape, BotHostThreadMessage } from "./host.ts";
import { parseShortId, type MemoryKind, type NewMemoryItem } from "./memoryStore.ts";

export const MEMORY_TEXT_MAX_LENGTH = 300;

const SENSITIVE =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|(?:password|passwd|token|api[_ -]?key|secret|密码|口令|验证码)\s*[:=：]\s*\S+)/i;

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(text);
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/** The newest message whose text holds the quote; null when the quote is empty or not found. */
export function findQuotedMessage(
  messages: ReadonlyArray<BotHostThreadMessage>,
  quote: string,
): string | null {
  const wanted = normalize(quote);
  if (wanted.length === 0) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && normalize(message.text).includes(wanted)) return message.id;
  }
  return null;
}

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

/** Stores what a session or a chat review handed back as temporary rows tied to their message. */
export const ingestMemoryItems = Effect.fn("bot.memory.ingestItems")(function* (
  deps: MemoryIngestDeps,
  threadId: string,
  items: ReadonlyArray<BotHandbackMemory>,
  now: string,
) {
  if (items.length === 0) return [];
  const messages = (yield* deps.orchestration.readThreadMessages(threadId)) ?? [];
  const rows = items.flatMap((item) => {
    const candidates =
      item.source === "user"
        ? messages.filter((message) => message.role === "user" && message.createdBy === "user")
        : messages;
    const messageId = findQuotedMessage(candidates, item.quote);
    if (item.source === "user" && messageId === null) return [];
    return toTempItem(item, threadId, messageId) ?? [];
  });
  return yield* deps.store.memory.insert(rows, now);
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
) {
  const used = memoryRefs(receipt.used ?? []);
  if (used.length > 0) yield* deps.store.memory.touch(used, now);
  if (receipt.readOutsideContent === true) return [];
  return yield* ingestMemoryItems(deps, threadId, receipt.memories ?? [], now);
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
