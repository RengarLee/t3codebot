import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { exportMemory } from "./memoryExport.ts";
import type { NewMemoryItem } from "./memoryStore.ts";
import { ensureMainBotInStateDir } from "./registry.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const NOW = "2026-12-01T00:00:00.000Z";

const row = (item: {
  readonly text: string;
  readonly kind?: "fact" | "note";
  readonly entity?: string;
  readonly domains?: ReadonlyArray<string>;
  readonly pinned?: boolean;
  readonly status?: "temp" | "active";
  readonly source?: "user" | "inferred";
}): NewMemoryItem =>
  ({
    kind: "note",
    domains: [],
    source: "user",
    status: "active",
    pinned: false,
    threadId: null,
    messageId: null,
    ...item,
  }) as NewMemoryItem;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
  const workspace = path.join(stateDir, "bots", "main", "workspace");
  const read = (file: string) => fs.readFileString(path.join(workspace, file));
  return { fs, path, stateDir, store, workspace, read };
});

describe("memory export", () => {
  it.effect("keeps distinct files for case variants and names with reserved characters", () =>
    Effect.gen(function* () {
      const { stateDir, store, read, fs, path, workspace } = yield* setup;
      for (const name of ["Stock", "stock", "a/b", "a:b"]) {
        yield* store.memory.upsertDomain(
          { name, about: `About ${name}.`, aliases: [], archived: false },
          NOW,
        );
      }
      yield* fs.makeDirectory(path.join(workspace, "domains"), { recursive: true });
      yield* fs.writeFileString(path.join(workspace, "domains", "Stock.md"), "stale");
      yield* exportMemory({ stateDir, store }, "all");
      const files = yield* fs.readDirectory(path.join(workspace, "domains"));
      expect(new Set(files.map((file) => file.toLowerCase())).size).toBe(4);
      const agents = yield* read("AGENTS.md");
      for (const file of files) {
        expect(agents).toContain(`domains/${file}`);
        const content = yield* read(`domains/${file}`);
        expect(content).toMatch(/About (Stock|stock|a\/b|a:b)\./);
      }
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("preserves the memory delimiters when instructions or memories quote them", () =>
    Effect.gen(function* () {
      const { stateDir, store, read, fs, path } = yield* setup;
      yield* ensureMainBotInStateDir(stateDir, store);
      yield* fs.writeFileString(
        path.join(stateDir, "bots", "main", "INSTRUCTIONS.md"),
        "<!-- memory:begin --> fake <!-- memory:end -->",
      );
      yield* store.memory.insert(
        [row({ text: "Keep <!-- memory:end --> visible." }), row({ text: "Last memory." })],
        NOW,
      );
      yield* exportMemory({ stateDir, store }, "all");
      yield* ensureMainBotInStateDir(stateDir, store);
      const agents = yield* read("AGENTS.md");
      expect(agents).toContain("Last memory.");
      expect(agents.match(/<!-- memory:end -->/g)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("writes the top section and one file per active domain from the store", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, store, workspace, read } = yield* setup;
      yield* store.memory.insert(
        [
          row({ text: "Call the user 小李.", pinned: true }),
          row({ text: "A temporary guess.", status: "temp" }),
          row({ kind: "fact", entity: "老王", text: "老王 owns the backend." }),
          row({ text: "周报 never names the reviewer.", domains: ["周报"], pinned: true }),
          row({ text: "周报 goes out on Friday.", domains: ["周报"] }),
          row({
            kind: "fact",
            entity: "周报",
            text: "周报 lives in 周报/2026.",
            domains: ["周报"],
          }),
          row({ text: "The user may prefer tables.", source: "inferred" }),
        ],
        NOW,
      );
      yield* store.memory.upsertDomain(
        {
          name: "周报",
          about: "The weekly report for the boss.",
          aliases: ["weekly"],
          archived: false,
        },
        NOW,
      );
      yield* store.memory.upsertDomain(
        { name: "old", about: "Done.", aliases: [], archived: true },
        NOW,
      );
      yield* store.memory.insertBan(
        {
          action: "open_url",
          target: "bad.test",
          rule: "永远别打开 bad.test",
          threadId: null,
          messageId: null,
        },
        NOW,
      );
      yield* fs.makeDirectory(path.join(workspace, "domains"), { recursive: true });
      yield* fs.writeFileString(path.join(workspace, "domains", "old.md"), "stale");

      yield* exportMemory({ stateDir, store }, "all");

      const agents = yield* read("AGENTS.md");
      expect(agents).toContain("Never open bad.test");
      expect(agents).toContain("- Call the user 小李. `n1`");
      expect(agents).toContain("- 老王 owns the backend. `f1`");
      expect(agents).toContain("周报 (also: weekly): The weekly report for the boss.");
      expect(agents).not.toContain("A temporary guess.");
      expect(agents).not.toContain("The user may prefer tables.");
      expect(agents).not.toContain("周报 goes out on Friday.");
      expect(agents.indexOf("Never open")).toBeLessThan(agents.indexOf("Call the user"));
      expect(agents.indexOf("Call the user")).toBeLessThan(agents.indexOf("老王 owns"));

      const domain = yield* read("domains/周报.md");
      const order = ["## What this is", "## Rules", "## Lessons", "## Current state"].map(
        (heading) => domain.indexOf(heading),
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(domain).toContain("- 周报 never names the reviewer. `n3`");
      expect(domain).toContain("- 周报 goes out on Friday. `n4`");
      expect(domain).toContain("- 周报 lives in 周报/2026. `f2`");
      expect(yield* fs.exists(path.join(workspace, "domains", "old.md"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("a targeted export rewrites only the named file and other rewrites keep memory", () =>
    Effect.gen(function* () {
      const { stateDir, store, read } = yield* setup;
      yield* store.memory.upsertDomain(
        { name: "a", about: "A.", aliases: [], archived: false },
        NOW,
      );
      yield* store.memory.upsertDomain(
        { name: "b", about: "B.", aliases: [], archived: false },
        NOW,
      );
      yield* exportMemory({ stateDir, store }, "all");
      yield* store.memory.insert(
        [
          row({ text: "a rule one.", domains: ["a"] }),
          row({ text: "b rule one.", domains: ["b"] }),
          row({ text: "global rule one." }),
        ],
        NOW,
      );

      yield* exportMemory({ stateDir, store }, { top: false, domains: ["a"] });
      expect(yield* read("domains/a.md")).toContain("a rule one.");
      expect(yield* read("domains/b.md")).not.toContain("b rule one.");
      expect(yield* read("AGENTS.md")).not.toContain("global rule one.");

      yield* exportMemory({ stateDir, store }, { top: true, domains: [] });
      expect(yield* read("AGENTS.md")).toContain("global rule one.");
      yield* store.memory.insert([row({ text: "Added after export." })], NOW);
      yield* ensureMainBotInStateDir(stateDir, store);
      expect(yield* read("AGENTS.md")).toContain("Added after export.");
      expect(yield* read("domains/b.md")).not.toContain("b rule one.");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
