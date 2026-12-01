import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { BotFileResponseSchema } from "../contracts.ts";
import { runBotFileCommand } from "./botFiles.ts";
import { createBotInStateDir } from "./registry.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const decodeFile = Schema.decodeUnknownSync(BotFileResponseSchema);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const bot = yield* createBotInStateDir(stateDir, { name: "Writer", summary: "Writes." });
  return { stateDir, bot };
});

describe("bot file commands", () => {
  it.effect("reads and saves instructions and memory files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, bot } = yield* setup;

      const { file: initialInstructions } = decodeFile(
        yield* runBotFileCommand(stateDir, "read", { botId: bot.id, path: "INSTRUCTIONS.md" }),
      );
      expect(initialInstructions).toEqual({
        path: "INSTRUCTIONS.md",
        content: "",
        version: null,
      });
      const { file: savedInstructions } = decodeFile(
        yield* runBotFileCommand(stateDir, "save", {
          botId: bot.id,
          path: "INSTRUCTIONS.md",
          content: "Be concise.\n",
          expectedVersion: null,
        }),
      );
      expect(savedInstructions.version).not.toBeNull();
      expect(yield* fs.readFileString(path.join(bot.path, "INSTRUCTIONS.md"))).toBe(
        "Be concise.\n",
      );

      const { file: loadedMemory } = decodeFile(
        yield* runBotFileCommand(stateDir, "read", { botId: bot.id, path: "MEMORY.md" }),
      );
      expect(loadedMemory.version).not.toBeNull();
      const { file: savedMemory } = decodeFile(
        yield* runBotFileCommand(stateDir, "save", {
          botId: bot.id,
          path: "MEMORY.md",
          content: "# MEMORY.md\n新内容\n",
          expectedVersion: loadedMemory.version,
        }),
      );
      expect(savedMemory.version).not.toBe(loadedMemory.version);
      expect(yield* fs.readFileString(path.join(bot.path, "MEMORY.md"))).toBe(
        "# MEMORY.md\n新内容\n",
      );
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("refuses a save when the bot changed the file after it was loaded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, bot } = yield* setup;
      const { file } = decodeFile(
        yield* runBotFileCommand(stateDir, "read", { botId: bot.id, path: "MEMORY.md" }),
      );
      const target = path.join(bot.path, "MEMORY.md");
      yield* fs.writeFileString(target, "written by the bot");

      const error = yield* runBotFileCommand(stateDir, "save", {
        botId: bot.id,
        path: "MEMORY.md",
        content: "from the editor",
        expectedVersion: file.version,
      }).pipe(Effect.flip);
      expect(error._tag).toBe("BotFileConflictError");
      expect(yield* fs.readFileString(target)).toBe("written by the bot");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("rejects paths outside the editable files and unknown bots", () =>
    Effect.gen(function* () {
      const { stateDir, bot } = yield* setup;
      for (const bad of [
        "SOUL.md",
        "POLICY.md",
        "bot.yaml",
        "LESSONS.md",
        "../other/INSTRUCTIONS.md",
        "memory/daily/../../x.md",
      ]) {
        const error = yield* runBotFileCommand(stateDir, "read", {
          botId: bot.id,
          path: bad,
        }).pipe(Effect.flip);
        expect(error._tag).toBe("BotFileValidationError");
      }
      const missing = yield* runBotFileCommand(stateDir, "read", {
        botId: "nope",
        path: "INSTRUCTIONS.md",
      }).pipe(Effect.flip);
      expect(missing._tag).toBe("BotNotFoundError");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
