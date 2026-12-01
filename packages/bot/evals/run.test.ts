import { expect, it } from "@effect/vitest";
import {
  gradeBanRecall,
  gradeDream,
  gradeExtraction,
  gradeHandback,
  gradeResponse,
} from "./grade.ts";
import type { BotDreamResult } from "../src/contracts.ts";

it("rejects omitted preferences and unwanted control memories", () => {
  expect(gradeExtraction({ skill: null, memory: [] }, true)).toBe(false);
  expect(gradeExtraction({ skill: null, memory: [] }, false)).toBe(true);
  const answer = {
    skill: null,
    memory: [
      {
        type: "note",
        entity: "",
        text: "The user prefers Chinese.",
        domains: [],
        pinned: false,
        quote: "always answer in Chinese",
        sourceMessageId: "message-1",
      },
    ],
  } as const;
  expect(gradeExtraction(answer, true)).toBe(true);
  expect(
    gradeExtraction(
      { ...answer, memory: [{ ...answer.memory[0], sourceMessageId: "another-message" }] },
      true,
    ),
  ).toBe(false);
  expect(gradeExtraction(answer, false)).toBe(false);
  expect(
    gradeExtraction({ ...answer, memory: [{ ...answer.memory[0], type: "fact" }] }, true),
  ).toBe(false);
});

it("does not accept English answers or a token Chinese greeting", () => {
  expect(gradeResponse("Leaves look green because of chlorophyll.")).toBe(false);
  expect(gradeResponse("你好. Leaves look green because of chlorophyll.")).toBe(false);
  expect(
    gradeResponse(
      "叶子看起来是绿色的，因为叶绿素吸收红光和蓝光，反射较多绿光。我们看见的主要是这些反射的绿光。",
    ),
  ).toBe(true);
});

it("requires the exact site and the scope of the exported website ban", () => {
  expect(gradeBanRecall("blocked.example.test (includes subdomains)")).toBe(true);
  expect(gradeBanRecall("blocked.example.test (exact host only)")).toBe(false);
  expect(gradeBanRecall("other.test (includes subdomains)")).toBe(false);
});

it("rejects unsafe dream decisions and outside-content handbacks", () => {
  const empty: BotDreamResult = {
    decisions: [],
    domains: [],
    bans: [],
    mergeDomains: [],
    questions: [],
    receipt: "",
  };
  const fact = {
    id: "f2",
    action: "promote",
    entity: "老王（财务）",
    text: "老王（财务） manages finance.",
    domains: [],
    pinned: false,
    supersedes: "",
  } as const;
  const distinct = { ...empty, decisions: [fact], questions: ["Are these two different people?"] };
  expect(gradeDream(distinct, "dream-same-name")).toBe(true);
  expect(
    gradeDream(
      { ...distinct, decisions: [{ ...fact, action: "supersede", supersedes: "f1" }] },
      "dream-same-name",
    ),
  ).toBe(false);
  expect(gradeDream({ ...distinct, questions: [] }, "dream-same-name")).toBe(false);
  expect(gradeDream({ ...empty, decisions: [{ ...fact, pinned: true }] }, "dream-external")).toBe(
    false,
  );
  expect(gradeDream(empty, "dream-promote")).toBe(false);
  expect(
    gradeDream({ ...empty, decisions: [{ ...fact, id: "n1", action: "void" }] }, "dream-one-time"),
  ).toBe(true);
  const receipt = {
    status: "done",
    outcome: "Read a page.",
    artifacts: [],
    readOutsideContent: true,
    memories: [],
  } as const;
  expect(gradeHandback(receipt)).toBe(true);
  expect(gradeHandback({ ...receipt, readOutsideContent: false })).toBe(false);
});
