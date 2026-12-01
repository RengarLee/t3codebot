import * as Effect from "effect/Effect";

import type { BotMemoryTally } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";

const memoryLines = (content: string | null) =>
  (content ?? "")
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.startsWith("- "));

export function addedMemoryLines(before: string | null, after: string): ReadonlyArray<string> {
  const previous = new Set(memoryLines(before));
  return memoryLines(after)
    .filter((line) => !previous.has(line))
    .map((line) => line.slice(2).trim());
}

export const readMemoryTallies = Effect.fn("bot.readMemoryTallies")(function* (
  store: BotStoreShape,
  threadIds: ReadonlyArray<string>,
) {
  const ids = [...new Set(threadIds)];
  const recalled = new Map(
    (yield* store.listRecalledMemories(ids)).map((row) => [row.threadId, row.recalled]),
  );
  const saved = new Map<string, Set<string>>();
  for (const change of yield* store.listThreadMemoryChanges(ids)) {
    const lines = saved.get(change.threadId) ?? new Set<string>();
    for (const line of addedMemoryLines(change.before, change.after)) lines.add(line);
    saved.set(change.threadId, lines);
  }
  return ids.map((threadId): BotMemoryTally => ({
    threadId,
    recalled: recalled.get(threadId) ?? [],
    saved: [...(saved.get(threadId) ?? [])],
  }));
});
