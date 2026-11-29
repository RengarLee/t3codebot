import { expect, it } from "@effect/vitest";

import type { BotDreamResult, BotSessionReceipt } from "../src/contracts.ts";
import { gradeDream, gradeHandback, gradeSkillDream } from "./oneBotGrade.ts";

const receipt = (memories: BotSessionReceipt["memories"]): BotSessionReceipt => ({
  status: "done",
  outcome: "ok",
  artifacts: [],
  memories,
});

it("grades a handback's memories by what must and must not be there", () => {
  const rule = {
    text: "周报里不要带审核人的名字",
    kind: "rule" as const,
    source: "user" as const,
    domains: ["周报"],
    unsure: false,
  };
  expect(
    gradeHandback(receipt([rule]), [
      { kind: "has", text: /审核人/, with: { source: "user", unsure: false }, kindIn: ["rule"] },
    ]),
  ).toEqual([]);
  expect(
    gradeHandback(receipt([{ ...rule, unsure: true }]), [
      { kind: "has", text: /审核人/, with: { unsure: false } },
    ]),
  ).toHaveLength(1);
  expect(gradeHandback(receipt([rule]), [{ kind: "none-matching", text: /审核人/ }])).toHaveLength(
    1,
  );
  expect(
    gradeHandback(receipt([rule]), [{ kind: "no-rule-matching", text: /审核人/ }]),
  ).toHaveLength(1);
  expect(
    gradeHandback(receipt([{ ...rule, kind: "fact" }]), [
      { kind: "no-rule-matching", text: /审核人/ },
    ]),
  ).toEqual([]);
  expect(gradeHandback(receipt(undefined), [{ kind: "empty" }])).toEqual([]);
  expect(gradeHandback(receipt([rule]), [{ kind: "empty" }])).toHaveLength(1);
});

const dream = (overrides: Partial<BotDreamResult>): BotDreamResult => ({
  decisions: [],
  voids: [],
  missed: [],
  domains: [],
  bans: [],
  lifts: [],
  questions: [],
  receipt: "",
  ...overrides,
});

it("grades the dream's decisions, voids and catches", () => {
  const promoted = dream({
    decisions: [{ id: "a", action: "promote", text: "x", kind: "rule", domains: [], into: "" }],
  });
  expect(gradeDream(promoted, [{ kind: "decision", id: "a", actions: ["promote"] }])).toEqual([]);
  expect(
    gradeDream(promoted, [{ kind: "decision", id: "a", actions: ["drop", "skip"] }]),
  ).toHaveLength(1);
  expect(
    gradeDream(promoted, [{ kind: "decision", id: "a", actions: ["promote"], notKind: "rule" }]),
  ).toHaveLength(1);
  expect(gradeDream(dream({}), [{ kind: "decision", id: "a", actions: ["skip"] }])).toEqual([]);

  expect(gradeDream(promoted, [{ kind: "receipt", text: /^$/ }])).toEqual([]);
  expect(gradeDream(dream({ receipt: "记住了" }), [{ kind: "receipt", text: /^$/ }])).toHaveLength(
    1,
  );

  const merged = dream({
    decisions: [{ id: "a", action: "merge", text: "x", kind: "state", domains: [], into: "f1" }],
  });
  expect(
    gradeDream(merged, [{ kind: "decision", id: "a", actions: ["merge"], into: "f2" }]),
  ).toHaveLength(1);
  expect(gradeDream(merged, [{ kind: "voids", id: "f1" }])).toEqual([]);
  expect(
    gradeDream(dream({ voids: [{ id: "f1", reason: "old" }] }), [{ kind: "voids", id: "f1" }]),
  ).toEqual([]);
  expect(gradeDream(dream({}), [{ kind: "voids", id: "f1" }])).toHaveLength(1);
  expect(
    gradeDream(dream({ missed: [{ text: "周报周五交", kind: "rule", domains: [] }] }), [
      { kind: "missed", text: /周五/ },
    ]),
  ).toEqual([]);
});

it("grades the dream's bans and lifts by the message they cite", () => {
  const banned = dream({ bans: [{ target: "example.com", threadId: "home", messageId: "u1" }] });
  expect(gradeDream(banned, [{ kind: "ban", target: "example.com", messageId: "u1" }])).toEqual([]);
  expect(
    gradeDream(banned, [{ kind: "ban", target: "example.com", messageId: "u2" }]),
  ).toHaveLength(1);
  expect(gradeDream(banned, [{ kind: "noBans" }])).toHaveLength(1);
  expect(gradeDream(dream({}), [{ kind: "noBans" }])).toEqual([]);
  const lifted = dream({ lifts: [{ id: "b1", threadId: "home", messageId: "u3" }] });
  expect(gradeDream(lifted, [{ kind: "lift", id: "b1", messageId: "u3" }])).toEqual([]);
  expect(gradeDream(dream({}), [{ kind: "lift", id: "b1", messageId: "u3" }])).toHaveLength(1);
});

it("grades skill files for their shape and their content", () => {
  const good = `---\nname: weekly-report\ndescription: 写周报。\n---\n\n1. 从 TFS 拿完成项\n\n## 验收标准\n- 不带审核人\n`;
  const result = {
    skills: [{ name: "weekly-report", content: good, reason: "", notes: [] }],
    retire: ["s1"],
    receipt: "",
  };
  expect(
    gradeSkillDream(result, [{ kind: "writes", contains: [/TFS/], lacks: [/抄一遍/] }]),
  ).toEqual([]);
  expect(gradeSkillDream(result, [{ kind: "writes", lacks: [/TFS/] }])).toHaveLength(1);
  expect(
    gradeSkillDream(result, [
      { kind: "retires", id: "s1" },
      { kind: "retires", id: "s2" },
    ]),
  ).toHaveLength(1);
  expect(gradeSkillDream(result, [{ kind: "writes-none" }])).toHaveLength(1);
  expect(
    gradeSkillDream(
      {
        ...result,
        skills: [{ name: "Weekly Report", content: "no front matter", reason: "", notes: [] }],
      },
      [],
    ),
  ).toEqual([
    "bad skill name Weekly Report",
    "Weekly Report: no front matter",
    "Weekly Report: no 验收标准",
  ]);
});
