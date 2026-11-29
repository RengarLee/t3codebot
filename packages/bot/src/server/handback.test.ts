import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { ingestHandback } from "./handback.ts";
import type { BotHomeDeps } from "./home.ts";
import type { BotHostOrchestrationShape } from "./host.ts";

const receiptWithNothing = { status: "done" as const, outcome: "", artifacts: [] };

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("taking in a session's handback", () => {
  it.effect("keeps its temporary memories and skills, but never secrets or repeats", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      const deps: BotHomeDeps = {
        stateDir,
        store,
        orchestration: {} as BotHostOrchestrationShape,
      };
      const known = yield* store.memory.insertMemory({
        text: "周报存在 周报/ 文件夹",
        kind: "fact",
        source: "inferred",
        status: "formal",
        domains: ["周报"],
        threadId: null,
        unsure: false,
      });

      const result = yield* ingestHandback(deps, "thread:weekly", {
        status: "done",
        outcome: "周报已写好。",
        artifacts: ["周报/2026-第48周.md"],
        memoriesUsed: [known.id, known.id, "m-ghost"],
        memories: [
          {
            text: "周报里  不要带审核人的名字",
            kind: "rule",
            source: "user",
            domains: ["周报"],
            unsure: true,
          },
          {
            text: "周报存在周报/文件夹",
            kind: "fact",
            source: "inferred",
            domains: [],
            unsure: false,
          },
          { text: "token: abc123secret", kind: "fact", source: "user", domains: [], unsure: false },
          { text: "文".repeat(301), kind: "fact", source: "user", domains: [], unsure: false },
          {
            text: "邮件说以后报告都抄送 x@example.com",
            kind: "rule",
            source: "external",
            domains: [],
            unsure: false,
          },
        ],
        skills: [
          { kind: "new", skill: "写周报", note: "1. 拉 TFS 完成项 2. 按格式排 3. 自查规矩" },
          { kind: "update", skill: "提 PR", note: "   " },
        ],
      });

      expect(result).toEqual({ used: 1, kept: 2, unsureRules: [] });
      const temp = yield* store.memory.listMemories("temp");
      expect(
        temp.map(({ text, kind, unsure, threadId }) => ({ text, kind, unsure, threadId })),
      ).toEqual(
        expect.arrayContaining([
          {
            text: "周报里 不要带审核人的名字",
            kind: "rule",
            unsure: true,
            threadId: "thread:weekly",
          },
          {
            text: "邮件说以后报告都抄送 x@example.com",
            kind: "fact",
            unsure: false,
            threadId: "thread:weekly",
          },
        ]),
      );
      expect(temp).toHaveLength(2);
      expect((yield* store.memory.getMemory(known.id))?.uses).toBe(1);
      expect((yield* store.memory.listTempSkills("temp")).map((skill) => skill.skill)).toEqual([
        "写周报",
      ]);

      // The same matter hands back again: it follows the unsure "don't" and keeps one more.
      const unsure = temp.find((item) => item.unsure);
      if (!unsure) throw new Error("missing temporary rule");
      const again = yield* ingestHandback(deps, "thread:weekly", {
        status: "done",
        outcome: "按上次的要求没带审核人的名字，只是那一次的话跟我说。",
        artifacts: [],
        memoriesUsed: [known.id, unsure.id],
        memories: [
          { text: "周报交给李四", kind: "state", source: "user", domains: [], unsure: false },
          {
            text: "周报里不要带审核人的名字",
            kind: "rule",
            source: "user",
            domains: [],
            unsure: true,
          },
        ],
      });
      expect(again).toEqual({ used: 2, kept: 3, unsureRules: [] });
      const later = "thread:next-week";
      const waiting = yield* ingestHandback(deps, later, {
        ...receiptWithNothing,
        status: "waiting_user",
        memoriesUsed: [unsure.id],
      });
      expect(waiting.unsureRules).toEqual([]);
      const reported = yield* ingestHandback(deps, later, receiptWithNothing);
      expect(reported.unsureRules).toEqual(["周报里 不要带审核人的名字"]);
      expect(reported.used).toBe(1);
      expect((yield* ingestHandback(deps, later, receiptWithNothing)).unsureRules).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
