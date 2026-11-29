import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore, type BotSessionReceiptRecord } from "./db.ts";
import type { BotTempSkillRecord } from "./memoryStore.ts";
import { ensureMainBotInStateDir } from "./registry.ts";
import {
  TRUST_RELIED,
  TRUST_SKILLED,
  applySkillDreamResult,
  buildSkillDreamPrompt,
  hasRepeatedWorkWithoutSkill,
  renderSkillIndex,
  skillTrust,
} from "./skillDream.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const use = (index: number, overrides: Partial<BotSessionReceiptRecord> = {}) =>
  ({
    threadId: `t${index}`,
    status: "done",
    outcome: "ok",
    artifacts: [],
    receivedAt: `2026-11-${String(28 - (index % 27)).padStart(2, "0")}T00:00:00.000Z`,
    skillsUsed: ["weekly-report"],
    ...overrides,
  }) satisfies BotSessionReceiptRecord;

const note = (threadId: string, skill = "weekly-report"): BotTempSkillRecord => ({
  id: `s-${threadId}`,
  kind: "update",
  skill,
  note: "第 2 步多余",
  threadId,
  status: "applied",
  createdAt: "2026-11-01T00:00:00.000Z",
});

const SKILL = `---
name: weekly-report
description: 写每周的工作周报。
---

1. 从 TFS 拿本周完成项
2. 按【周报】格式排

## 验收标准
- 不带审核人的名字
`;

describe("how far a skill is trusted", () => {
  it("counts the latest clean uses in a row and stops at the first problem", () => {
    const clean = Array.from({ length: TRUST_SKILLED }, (_, index) => use(index));
    expect(skillTrust("weekly-report", clean, [])).toEqual({
      level: "熟练",
      streak: TRUST_SKILLED,
    });
    expect(skillTrust("weekly-report", clean.slice(1), []).level).toBe("新手");

    const many = Array.from({ length: TRUST_RELIED + 2 }, (_, index) => use(index));
    expect(skillTrust("weekly-report", many, []).level).toBe("放心");
    // The newest use was corrected: trust starts again.
    expect(skillTrust("weekly-report", many, [note("t0")])).toEqual({ level: "新手", streak: 0 });
    // A blocked run in between ends the streak; other skills' runs do not count.
    const mixed = [
      use(0),
      use(1, { skillsUsed: ["other"] }),
      use(2, { status: "blocked" }),
      use(3),
    ];
    expect(skillTrust("weekly-report", mixed, []).streak).toBe(1);
  });

  it("writes each skill with its trust and the behaviour each level asks for", () => {
    const index = renderSkillIndex(
      [{ name: "weekly-report", content: SKILL }],
      Array.from({ length: TRUST_SKILLED }, (_, i) => use(i)),
      [],
    );
    expect(index).toContain("- weekly-report（熟练）：写每周的工作周报。");
    expect(index).toContain("outcome 以「新做法」开头");
  });
});

describe("the skills step", () => {
  it("runs only for notes or for work done again and again without a skill", () => {
    expect(hasRepeatedWorkWithoutSkill([use(0), use(1)])).toBe(false);
    expect(hasRepeatedWorkWithoutSkill([0, 1, 2].map((i) => use(i, { skillsUsed: [] })))).toBe(
      true,
    );
  });

  it("asks for acceptance criteria and forward fixes in its prompt", () => {
    const prompt = buildSkillDreamPrompt({
      notes: [{ ...note("t1"), status: "temp" }],
      skills: [{ name: "weekly-report", content: SKILL }],
      workLog: [],
    });
    expect(prompt).toContain('ends with "## 验收标准"');
    expect(prompt).toContain("never go back to an older version");
    expect(prompt).toContain('"id": "s-t1"');
  });

  it.effect("writes skills into Bot's own folder with history and settles the notes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* openBotStore(path.join(stateDir, "bots", "bots.sqlite"));
      yield* ensureMainBotInStateDir(stateDir);
      const covered = yield* store.memory.insertTempSkill({
        kind: "new",
        skill: "weekly-report",
        note: "拉 TFS、按格式排、自查",
        threadId: "t1",
      });
      const junk = yield* store.memory.insertTempSkill({
        kind: "new",
        skill: "chat",
        note: "聊了几句",
        threadId: "t2",
      });

      const outcome = yield* applySkillDreamResult(
        { stateDir, store },
        {
          skills: [
            { name: "weekly-report", content: SKILL, reason: "周报做了三次", notes: [covered.id] },
            { name: "Bad Name!", content: SKILL, reason: "", notes: [] },
            { name: "skill-improver", content: SKILL, reason: "", notes: [] },
          ],
          retire: [junk.id, "s-unknown"],
          receipt: "写周报的做法定下来了。",
        },
        "dream-2",
      );

      expect(outcome).toEqual({ written: ["weekly-report"], retired: 1 });
      expect(
        yield* fs.readFileString(
          path.join(stateDir, "bots", "main", "skills", "weekly-report", "SKILL.md"),
        ),
      ).toBe(SKILL);
      expect(yield* store.latestSkillRevision("bot:main", "weekly-report")).toMatchObject({
        revision: 1,
        trigger: "suggested",
        reason: "周报做了三次",
        threadId: "dream-2",
      });
      expect(yield* store.memory.listTempSkills("temp")).toEqual([]);
      expect((yield* store.memory.listTempSkills("applied")).map((item) => item.id)).toEqual([
        covered.id,
      ]);

      // The same content again changes nothing; a fix is a new revision, never a rollback.
      yield* applySkillDreamResult(
        { stateDir, store },
        {
          skills: [{ name: "weekly-report", content: SKILL, reason: "same", notes: [] }],
          retire: [],
          receipt: "",
        },
        "dream-3",
      );
      expect((yield* store.latestSkillRevision("bot:main", "weekly-report"))?.revision).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
