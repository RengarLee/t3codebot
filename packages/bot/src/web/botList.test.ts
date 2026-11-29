import { expect, it } from "vite-plus/test";

import { isThreadOutsideBotProjects } from "./botList.ts";

it("keeps upkeep out of the sidebar while bot projects load, then uses project ownership", () => {
  const projects = new Set(["bot-project"]);
  for (const title of ["Dream: memory", "Skill review: report"]) {
    const thread = { title, projectId: "bot-project" };
    expect(isThreadOutsideBotProjects(null, thread)).toBe(false);
    expect(isThreadOutsideBotProjects(projects, thread)).toBe(false);
    expect(isThreadOutsideBotProjects(projects, { ...thread, projectId: "regular-project" })).toBe(
      true,
    );
  }
  expect(
    isThreadOutsideBotProjects(null, {
      title: "Remember: weekly reports",
      projectId: "bot-project",
    }),
  ).toBe(true);
});
