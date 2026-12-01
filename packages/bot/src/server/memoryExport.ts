import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MAIN_BOT_ID } from "../contracts.ts";
import type { BotStoreShape } from "./db.ts";
import { domainFileNames, readActiveMemory, renderDomainFile } from "./memoryRender.ts";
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
  if (target === "all" || target.top) yield* ensureMainBotInStateDir(deps.stateDir, deps.store);
  if (target !== "all" && target.domains.length === 0) return;
  const data = yield* readActiveMemory(deps.store.memory);
  const receipts = yield* deps.store.memory.listReceiptTags();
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
      yield* writeFileIfChanged(filePath, renderDomainFile(domain, data, receipts));
    } else if (yield* fs.exists(filePath).pipe(asIoError)) {
      yield* fs.remove(filePath).pipe(asIoError);
    }
  }
});
