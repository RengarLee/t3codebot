import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { MAIN_BOT_ID } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { writeAllMemoryFiles } from "./memoryFiles.ts";
import { SENSITIVE_MEMORY_PATTERN } from "./memoryOperations.ts";
import { writeSkillIndex } from "./skillDream.ts";
import { readStandingNotes } from "./standingNotes.ts";

/** The bullet lines of a memory file, without the "- " marker. */
export function memoryFileLines(content: string): ReadonlyArray<string> {
  return content
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim() ?? "")
    .filter((line) => line.length > 0 && !SENSITIVE_MEMORY_PATTERN.test(line));
}

/**
 * Brings the main bot's old MEMORY.md and the shared USER.md into the memory store once, as formal
 * memories the user wrote, so nothing the user taught it is lost when the top layer takes over.
 */
export const importLegacyStandingMemory = Effect.fn("bot.memory.importLegacy")(function* (
  store: BotStoreShape,
  mainFolder: string,
) {
  if ((yield* store.memory.countMemories()) > 0) return 0;
  const notes = yield* readStandingNotes(mainFolder);
  const lines = [...new Set([...memoryFileLines(notes.user), ...memoryFileLines(notes.memory)])];
  for (const text of lines) {
    yield* store.memory.insertMemory({
      text,
      kind: "fact",
      source: "user",
      status: "formal",
      domains: [],
      threadId: null,
      unsure: false,
    });
  }
  return lines.length;
});

/** On startup: import once, then make sure every file sessions read exists and is current. */
export const prepareMainBotMemory = Effect.fn("bot.memory.prepareMain")(function* (
  store: BotStoreShape,
  botsDir: string,
  titleOf: (threadId: string) => Effect.Effect<string | null>,
) {
  const path = yield* Path.Path;
  const folder = path.join(botsDir, MAIN_BOT_ID);
  yield* importLegacyStandingMemory(store, folder);
  yield* writeAllMemoryFiles({
    store,
    folder,
    botId: MAIN_BOT_ID,
    titleOf,
  });
  yield* writeSkillIndex(store, folder);
});
