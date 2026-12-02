import type { OrchestrationV2ShellSnapshot, ProjectId } from "@t3tools/contracts";

export function makeVisibleProjectFilter(ids: ReadonlyArray<ProjectId>) {
  const hidden = new Set(ids);
  // Shell deltas replace only the affected array. Preserve the other lists for their subscribers.
  function byProject<T>(id: (row: T) => ProjectId) {
    let previous: ReadonlyArray<T> | undefined;
    let visible: ReadonlyArray<T> = [];
    return (rows: ReadonlyArray<T>) => {
      if (previous !== rows) {
        previous = rows;
        visible = rows.some((row) => hidden.has(id(row)))
          ? rows.filter((row) => !hidden.has(id(row)))
          : rows;
      }
      return visible;
    };
  }
  type Snapshot = OrchestrationV2ShellSnapshot;
  const projects = byProject<Snapshot["projects"][number]>((row) => row.id);
  const threads = byProject<Snapshot["threads"][number]>((row) => row.projectId);
  const archived = byProject<Snapshot["archivedThreads"][number]>((row) => row.projectId);
  const counts = byProject<NonNullable<Snapshot["olderSettled"]>["counts"][number]>(
    (row) => row.projectId,
  );
  return (snapshot: Snapshot): Snapshot => ({
    ...snapshot,
    projects: projects(snapshot.projects),
    threads: threads(snapshot.threads),
    archivedThreads: archived(snapshot.archivedThreads),
    ...(snapshot.olderSettled && {
      olderSettled: { ...snapshot.olderSettled, counts: counts(snapshot.olderSettled.counts) },
    }),
  });
}
