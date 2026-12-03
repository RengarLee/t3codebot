import type { BotSummary } from "@t3tools/bot/contracts";
import { useBotTickets } from "@t3tools/bot/web/botList";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { isBotTicketThread } from "./botTicketStatus";

export function useBotTicketThreads(
  environmentId: EnvironmentId,
  bots: readonly BotSummary[],
  mode: "live" | "cached",
) {
  const { projects, receipts } = useBotTickets(
    useEnvironmentHttpBaseUrl(environmentId),
    mode === "live",
  );
  const botProjects = new Set(bots.flatMap((bot) => bot.projectId ?? []));
  const homes = new Set(bots.map((bot) => bot.homeThreadId));
  const projectIds = new Set([...botProjects, ...(projects?.values() ?? [])]);
  const threads = useThreadShellsForProjectRefs(
    [...projectIds].map((id) => ({ environmentId, projectId: ProjectId.make(id) })),
  ).filter((thread) => {
    if (homes.has(thread.id) || thread.archivedAt !== null) return false;
    if (projects?.has(thread.id)) return true;
    return (
      botProjects.has(thread.projectId) &&
      (projects === null || thread.settledOverride === "settled") &&
      isBotTicketThread(thread)
    );
  });
  return { threads, receipts };
}
