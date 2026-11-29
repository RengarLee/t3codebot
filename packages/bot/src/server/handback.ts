import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { MAIN_BOT_ID, type BotSessionReceipt } from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";
import { writeDaytimeMemoryFiles } from "./memoryFiles.ts";
import { SENSITIVE_MEMORY_PATTERN } from "./memoryOperations.ts";
import { resolveBotStoragePaths } from "./storage.ts";

/** A temporary memory is one sentence; anything longer is a report, not a memory. */
const MAX_MEMORY_CHARS = 300;
const MAX_ITEMS_PER_HANDBACK = 12;

const UsedMemoryIds = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeUsed = Schema.decodeUnknownOption(UsedMemoryIds);
const encodeUsed = Schema.encodeSync(UsedMemoryIds);

const sameText = (a: string, b: string) =>
  a.replaceAll(/\s+/g, "").toLowerCase() === b.replaceAll(/\s+/g, "").toLowerCase();

/**
 * Takes in what a session handed back (交回): counts the memories it used and keeps its temporary
 * memories and skills. Nothing here becomes formal; that is the dream's job alone. Returns the
 * matter's totals so far: the memories it used and the temporary ones actually stored.
 */
export const ingestHandback = Effect.fn("bot.handback.ingest")(function* (
  deps: BotHomeDeps,
  threadId: string,
  receipt: BotSessionReceipt,
  reportToHome = receipt.status !== "waiting_user",
) {
  const { memory } = deps.store;
  const now = DateTime.formatIso(yield* DateTime.now);
  const usedIds = yield* memory.recordUses(receipt.memoriesUsed ?? [], now);
  const known = [
    ...(yield* memory.listMemories("temp")),
    ...(yield* memory.listMemories("formal")),
  ];
  for (const item of (receipt.memories ?? []).slice(0, MAX_ITEMS_PER_HANDBACK)) {
    const text = item.text.replaceAll(/\s+/g, " ").trim();
    if (text.length === 0 || text.length > MAX_MEMORY_CHARS) continue;
    if (SENSITIVE_MEMORY_PATTERN.test(text)) continue;
    if (known.some((existing) => sameText(existing.text, text))) continue;
    const inserted = yield* memory.insertMemory({ ...item, text, status: "temp", threadId });
    known.push(inserted);
  }
  for (const skill of (receipt.skills ?? []).slice(0, MAX_ITEMS_PER_HANDBACK)) {
    if (skill.note.trim().length === 0 || SENSITIVE_MEMORY_PATTERN.test(skill.note)) continue;
    yield* memory.insertTempSkill({ ...skill, threadId });
  }
  const key = `session_memories_used:${threadId}`;
  const before = decodeUsed(yield* memory.getSetting(key));
  const used = new Set(before._tag === "Some" ? before.value : []);
  for (const id of usedIds) used.add(id);
  if (usedIds.length > 0) yield* memory.setSetting(key, encodeUsed([...used]));
  const unsureRules: string[] = [];
  if (reportToHome) {
    for (const item of known) {
      if (
        item.unsure &&
        item.source === "user" &&
        item.kind === "rule" &&
        item.threadId !== threadId &&
        used.has(item.id)
      ) {
        unsureRules.push(item.text);
        yield* memory.updateMemory(item.id, { unsure: false });
      }
    }
  }
  return { used: used.size, kept: yield* memory.countMemories(threadId), unsureRules };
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
