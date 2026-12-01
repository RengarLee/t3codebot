import { expect, it } from "vite-plus/test";

import { isThreadOutsideBotProjects } from "./botList.ts";

it("keeps upkeep out of the sidebar while bot projects load, then uses project ownership", () => {
  const projects = new Set(["bot-project"]);
  const review = { title: "Skill review: report", projectId: "bot-project" };
  expect(isThreadOutsideBotProjects(null, review)).toBe(false);
  expect(isThreadOutsideBotProjects(projects, review)).toBe(false);
  expect(isThreadOutsideBotProjects(projects, { ...review, projectId: "regular-project" })).toBe(
    true,
  );
  const session = { title: "Weekly report", projectId: "bot-project" };
  expect(isThreadOutsideBotProjects(null, session)).toBe(true);
  expect(isThreadOutsideBotProjects(projects, session)).toBe(false);
});
