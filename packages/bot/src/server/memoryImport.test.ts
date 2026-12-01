import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { importLegacyMemory } from "./memoryImport.ts";

const layer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const NOW = "2026-12-01T00:00:00.000Z";

describe("legacy memory import", () => {
  it.effect("keeps long lines and respects deletions after an earlier consolidation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(root, "bots.sqlite"));
      const main = path.join(root, "main");
      yield* fs.makeDirectory(path.join(main, "memory", "legacy"), { recursive: true });
      yield* fs.writeFileString(path.join(main, "memory", "legacy", "complete"), "");
      const text = "长".repeat(450);
      yield* fs.writeFileString(path.join(main, "MEMORY.md"), text);
      yield* fs.writeFileString(path.join(main, "LESSONS.md"), "An obsolete lesson.");
      yield* importLegacyMemory(root, store);
      expect((yield* store.memory.list("note", ["active"], NOW)).map((row) => row.text)).toEqual([
        text,
      ]);
      expect(yield* fs.exists(path.join(main, "LESSONS.md"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("imports the old files once as user notes and retires them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const botsDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(botsDir, "bots.sqlite"));
      const main = path.join(botsDir, "main");
      const shared = path.join(botsDir, "_shared", "memory");
      yield* fs.makeDirectory(path.join(main, "memory", "daily"), { recursive: true });
      yield* fs.makeDirectory(shared, { recursive: true });
      yield* fs.writeFileString(
        path.join(main, "MEMORY.md"),
        '# Memory: Bot\n\nOne fact or preference per line, starting with "- ". The bot server updates it after sessions; edit it in Settings.\n- 周报 never names the reviewer.\n- password: hunter2\n',
      );
      yield* fs.writeFileString(path.join(main, "memory", "daily", "one.md"), "daily fact\n");
      yield* fs.writeFileString(
        path.join(shared, "USER.md"),
        "- The user prefers Chinese.\n- 周报 never names the reviewer.\n",
      );
      yield* fs.writeFileString(path.join(main, "INSTRUCTIONS.md"), "Be brief.\n");

      yield* importLegacyMemory(botsDir, store);

      const notes = yield* store.memory.list("note", ["active"], NOW);
      expect(notes.map((note) => [note.text, note.source, note.status])).toEqual(
        expect.arrayContaining([
          ["The user prefers Chinese.", "user", "active"],
          ["周报 never names the reviewer.", "user", "active"],
          ["daily fact", "user", "active"],
        ]),
      );
      expect(notes).toHaveLength(3);
      expect(yield* fs.exists(path.join(main, "MEMORY.md"))).toBe(false);
      expect(yield* fs.exists(path.join(shared, "USER.md"))).toBe(false);
      expect(yield* fs.exists(path.join(main, "memory", "legacy", "MEMORY.md"))).toBe(true);
      expect(yield* fs.exists(path.join(shared, "legacy", "USER.md"))).toBe(true);
      expect(yield* fs.readFileString(path.join(main, "INSTRUCTIONS.md"))).toBe("Be brief.\n");

      yield* fs.writeFileString(path.join(main, "MEMORY.md"), "- written after the upgrade\n");
      yield* importLegacyMemory(botsDir, store);
      expect(yield* store.memory.list("note", ["active"], NOW)).toHaveLength(3);
      expect(yield* fs.exists(path.join(main, "MEMORY.md"))).toBe(false);
      expect(
        yield* fs.readFileString(path.join(main, "memory", "legacy", "MEMORY.md.1")),
      ).toContain("written after");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
