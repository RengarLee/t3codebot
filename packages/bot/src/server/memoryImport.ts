import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MAIN_BOT_ID } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { isSensitive } from "./handback.ts";
import { BotCreateIoError } from "./registry.ts";

/** The lines of an old memory file worth keeping: bullets and prose, never headings or secrets. */
export function legacyMemoryLines(content: string): ReadonlyArray<string> {
  return content.split(/\r?\n/).flatMap((raw) => {
    const line = raw
      .trim()
      .replace(/^[-*]\s+/, "")
      .trim();
    if (
      line.length === 0 ||
      line.startsWith("#") ||
      line.startsWith("One fact or preference per line") ||
      isSensitive(line)
    ) {
      return [];
    }
    return [line];
  });
}

/**
 * Moves the old file memory into `bots.sqlite` once, as active notes the user wrote, then moves
 * the files into `memory/legacy/` so nothing reads them again. Safe to run on every startup.
 */
export const importLegacyMemory = Effect.fn("bot.memory.importLegacy")(function* (
  botsDir: string,
  store: BotStoreShape,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asIoError = Effect.mapError((cause) => new BotCreateIoError({ detail: String(cause) }));
  const main = path.join(botsDir, MAIN_BOT_ID);
  const shared = path.join(botsDir, "_shared", "memory");
  const daily = path.join(main, "memory", "daily");
  const days = (yield* fs.exists(daily).pipe(asIoError))
    ? yield* fs.readDirectory(daily).pipe(asIoError)
    : [];
  const sources = [
    { root: shared, file: "USER.md", archive: path.join(shared, "legacy") },
    ...[
      "MEMORY.md",
      "LESSONS.md",
      path.join("memory", "long-term.md"),
      ...days
        .filter((day) => day.endsWith(".md"))
        .sort()
        .map((day) => path.join("memory", "daily", day)),
    ].map((file) => ({ root: main, file, archive: path.join(main, "memory", "legacy") })),
  ];
  const present = yield* Effect.filter(sources, (source) =>
    fs.exists(path.join(source.root, source.file)).pipe(asIoError),
  );
  const consolidated = yield* fs
    .exists(path.join(main, "memory", "legacy", "complete"))
    .pipe(asIoError);
  const lines = new Set<string>();
  for (const source of present) {
    if (consolidated && source.root === main && source.file !== "MEMORY.md") continue;
    const content = yield* fs.readFileString(path.join(source.root, source.file)).pipe(asIoError);
    for (const line of legacyMemoryLines(content)) lines.add(line);
  }
  yield* store.memory.importNotes([...lines], DateTime.formatIso(yield* DateTime.now));
  for (const source of present) {
    const target = path.join(source.archive, source.file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(asIoError);
    let archive = target;
    for (let suffix = 1; yield* fs.exists(archive).pipe(asIoError); suffix += 1) {
      archive = `${target}.${suffix}`;
    }
    yield* fs.rename(path.join(source.root, source.file), archive).pipe(asIoError);
  }
});
