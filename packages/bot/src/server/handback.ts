import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { MAIN_BOT_ID, type BotSessionReceipt } from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";
import { writeDaytimeMemoryFiles } from "./memoryFiles.ts";
import { SENSITIVE_MEMORY_PATTERN } from "./memoryOperations.ts";
import { resolveBotStoragePaths } from "./storage.ts";

/** A temporary memory is one sentence; anything longer is a report, not a memory. */
const MAX_MEMORY_CHARS = 300;
const MAX_ITEMS_PER_HANDBACK = 12;

const sameText = (a: string, b: string) =>
  a.replaceAll(/\s+/g, "").toLowerCase() === b.replaceAll(/\s+/g, "").toLowerCase();

/**
 * Takes in what a session handed back (交回): counts the memories it used and keeps its temporary
 * memories and skills. Nothing here becomes formal; that is the dream's job alone.
 */
export const ingestHandback = Effect.fn("bot.handback.ingest")(function* (
  deps: BotHomeDeps,
  threadId: string,
  receipt: BotSessionReceipt,
) {
  const { memory } = deps.store;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* memory.recordUses(receipt.memoriesUsed ?? [], now);

  const known = [
    ...(yield* memory.listMemories("temp")),
    ...(yield* memory.listMemories("formal")),
  ];
  let written = 0;
  for (const item of (receipt.memories ?? []).slice(0, MAX_ITEMS_PER_HANDBACK)) {
    const text = item.text.replaceAll(/\s+/g, " ").trim();
    if (text.length === 0 || text.length > MAX_MEMORY_CHARS) continue;
    if (SENSITIVE_MEMORY_PATTERN.test(text)) continue;
    if (known.some((existing) => sameText(existing.text, text))) continue;
    const inserted = yield* memory.insertMemory({ ...item, text, status: "temp", threadId });
    known.push(inserted);
    written += 1;
  }
  for (const skill of (receipt.skills ?? []).slice(0, MAX_ITEMS_PER_HANDBACK)) {
    if (skill.note.trim().length === 0 || SENSITIVE_MEMORY_PATTERN.test(skill.note)) continue;
    yield* memory.insertTempSkill({ ...skill, threadId });
  }
  return { used: new Set(receipt.memoriesUsed ?? []).size, written };
});

/** The temporary memory file and the work log, rewritten after each handback. */
export const refreshDaytimeFiles = Effect.fn("bot.handback.refreshFiles")(function* (
  deps: BotHomeDeps,
) {
  const path = yield* Path.Path;
  const { directory } = yield* resolveBotStoragePaths(deps.stateDir);
  yield* writeDaytimeMemoryFiles({
    store: deps.store,
    folder: path.join(directory, MAIN_BOT_ID),
    botId: MAIN_BOT_ID,
    titleOf: (threadId) =>
      deps.orchestration.getThread(threadId).pipe(
        Effect.map((thread) => thread?.title ?? null),
        Effect.orElseSucceed(() => null),
      ),
  });
});
