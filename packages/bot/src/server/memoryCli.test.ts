// @effect-diagnostics nodeBuiltinImport:off -- Runs the generated script the way an agent does.
import * as NodeChildProcess from "node:child_process";

import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { MEMORY_CLI_PATH, writeMemoryCli } from "./memoryCli.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const NOW = "2026-12-01T00:00:00.000Z";

describe("workspace memory CLI", () => {
  it.effect("prints the same hits as the server search and counts their use", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      const workspace = path.join(stateDir, "bots", "main", "workspace");
      yield* writeMemoryCli(workspace);
      yield* store.memory.insert(
        [
          {
            kind: "fact",
            entity: "老王",
            text: "老王 owns the stock 数据库.",
            domains: ["stock"],
            source: "user",
            status: "active",
            pinned: false,
            threadId: "t1",
            messageId: "m1",
          },
          {
            kind: "note",
            text: 'Stock reports use the "B" 数据库, never A.',
            domains: [],
            source: "inferred",
            status: "temp",
            pinned: false,
            threadId: null,
            messageId: null,
          },
          {
            kind: "note",
            text: "Stock charts are landscape.",
            domains: ["stock"],
            source: "user",
            status: "active",
            pinned: true,
            threadId: null,
            messageId: null,
          },
        ],
        NOW,
      );
      yield* store.upsertSessionReceipt("main", "thread:weekly", {
        status: "done",
        outcome: "Stock weekly report sent.",
        artifacts: [],
      });

      const run = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync(
          process.execPath,
          ["--no-warnings", path.join(workspace, MEMORY_CLI_PATH), ...args],
          { encoding: "utf8" },
        );

      for (const query of ["stock 数据库", "老王", '"B"', "nothing-here"]) {
        const server = yield* store.memory.search(query, { touch: false, now: NOW });
        const cli = run("search", ...query.split(" "))
          .trimEnd()
          .split("\n");
        expect(cli).toEqual(server.length === 0 ? ["No matches."] : server.map((hit) => hit.line));
      }
      expect((yield* store.memory.get("fact", 1))?.uses).toBe(2);
      expect((yield* store.memory.get("note", 2))?.uses).toBe(1);

      const shown = run("show", "f1", "r1", "n9").trimEnd().split("\n");
      expect(shown[0]).toMatch(/^f1 \{.*"source":"user".*"thread_id":"t1","message_id":"m1"/);
      expect(shown[1]).toMatch(/^r1 \{.*"thread_id":"thread:weekly"/);
      expect(shown[2]).toBe("n9 not found");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
