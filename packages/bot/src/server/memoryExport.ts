import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MAIN_BOT_ID } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import {
  domainFileNames,
  renderDomainFile,
  renderMemorySection,
  type MemoryExportData,
} from "./memoryRender.ts";
import { BotCreateIoError, ensureMainBotInStateDir, writeFileIfChanged } from "./registry.ts";
import { resolveBotStoragePaths } from "./storage.ts";

/** Which exported files to rewrite: everything, or `AGENTS.md` and/or some domain files. */
export type MemoryExportTarget =
  | "all"
  | { readonly top: boolean; readonly domains: ReadonlyArray<string> };

export interface MemoryExportDeps {
  readonly stateDir: string;
  readonly store: BotStoreShape;
}

export const loadMemoryExportData = Effect.fn("bot.memory.loadExportData")(function* (
  store: BotStoreShape,
  now: string,
) {
  return {
    bans: yield* store.memory.listBans(),
    notes: yield* store.memory.list("note", ["active"], now),
    facts: yield* store.memory.list("fact", ["active"], now),
    domains: yield* store.memory.listDomains(),
    receipts: yield* store.memory.listReceiptTags(),
  } satisfies MemoryExportData;
});

/**
 * The one-way export: `bots.sqlite` is the truth, `AGENTS.md`'s memory section and
 * `workspace/domains/<name>.md` are read-only views of it. Only the targeted files are touched.
 */
export const exportMemory = Effect.fn("bot.memory.export")(function* (
  deps: MemoryExportDeps,
  target: MemoryExportTarget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = DateTime.formatIso(yield* DateTime.now);
  const data = yield* loadMemoryExportData(deps.store, now);
  if (target === "all" || target.top) {
    yield* ensureMainBotInStateDir(
      deps.stateDir,
      yield* deps.store.getHomesByBot(),
      renderMemorySection(data),
    );
  }
  const { directory } = yield* resolveBotStoragePaths(deps.stateDir);
  const folder = path.join(directory, MAIN_BOT_ID, "workspace", "domains");
  const filenames = domainFileNames(data.domains);
  const active = new Map(
    data.domains
      .filter((domain) => !domain.archived)
      .map((domain) => [filenames.get(domain.name)!, domain]),
  );
  const asIoError = Effect.mapError((cause) => new BotCreateIoError({ detail: String(cause) }));
  const files =
    target === "all"
      ? [
          ...new Set([
            ...(yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))).filter(
              (file) => file.endsWith(".md") && !active.has(file),
            ),
            ...active.keys(),
          ]),
        ]
      : [...new Set(target.domains.flatMap((name) => filenames.get(name) ?? []))];
  for (const file of files) {
    const domain = active.get(file);
    const filePath = path.join(folder, file);
    if (domain !== undefined) {
      yield* writeFileIfChanged(filePath, renderDomainFile(domain, data));
    } else if (yield* fs.exists(filePath).pipe(asIoError)) {
      yield* fs.remove(filePath).pipe(asIoError);
    }
  }
});
