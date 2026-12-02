import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { makeVisibleProjectFilter } from "./projectVisibility.ts";

it("omits hidden project rows, sessions and settled counts without changing the cached snapshot", () => {
  const retired = ProjectId.make("retired");
  const session = { ...v2ThreadShell, projectId: retired };
  const snapshot = {
    ...v2ShellSnapshot,
    projects: [v2Project, { ...v2Project, id: retired }],
    threads: [session, v2ThreadShell],
    archivedThreads: [session],
    olderSettled: {
      before: v2Project.createdAt,
      asOfSequence: 1,
      counts: [
        { projectId: retired, count: 2 },
        { projectId: v2Project.id, count: 1 },
      ],
    },
  };
  const filter = makeVisibleProjectFilter([retired]);
  const visible = filter(snapshot);
  expect(visible.projects).toEqual([v2Project]);
  expect(visible.threads).toEqual([v2ThreadShell]);
  expect(visible.archivedThreads).toEqual([]);
  expect(visible.olderSettled?.counts).toEqual([{ projectId: v2Project.id, count: 1 }]);
  expect(filter({ ...snapshot, threads: [] }).projects).toBe(visible.projects);
  expect(snapshot.projects).toHaveLength(2);
});
