import { SKILL_REVIEW_TITLE_PREFIX, type BotSessionReceipt } from "@t3tools/bot/contracts";
import type { BotMessageKey } from "@t3tools/bot/web/i18n";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { resolveSidebarThreadStatus } from "../Sidebar.logic";

export const BOT_TICKET_PRIORITY = {
  failed: 0,
  limited: 0,
  approval: 0,
  input: 0,
  request: 0,
  blocked: 0,
  needs_decision: 0,
  done: 1,
  preparing: 2,
  working: 2,
  waiting: 2,
  settled: 3,
} as const;

export type BotTicketStatus = keyof typeof BOT_TICKET_PRIORITY;

export function isBotTicketThread(thread: Pick<EnvironmentThreadShell, "archivedAt" | "title">) {
  return thread.archivedAt === null && !thread.title.startsWith(SKILL_REVIEW_TITLE_PREFIX);
}

export function isBotTicketSnoozed(
  thread: Pick<EnvironmentThreadShell, "snoozedUntil">,
  now: number,
) {
  return thread.snoozedUntil != null && Date.parse(thread.snoozedUntil) > now;
}

export const BOT_TICKET_LABELS = {
  blocked: "bots.ticket.blocked",
  needs_decision: "bots.ticket.needsDecision",
  done: "bots.overview.done",
  settled: "bots.overview.settled",
} satisfies Partial<Record<BotTicketStatus, BotMessageKey>>;

export function resolveBotTicketStatus(
  thread: Parameters<typeof resolveSidebarThreadStatus>[0] &
    Pick<EnvironmentThreadShell, "settledOverride" | "latestRun">,
  receipt: Pick<BotSessionReceipt, "status"> | undefined,
): BotTicketStatus | null {
  if (thread.settledOverride === "settled") return "settled";
  const nativeStatus = resolveSidebarThreadStatus(thread);
  if (nativeStatus !== "ready" && nativeStatus !== "waiting") return nativeStatus;
  if (thread.runtime?.status === "running") return "waiting";
  if (thread.latestRun?.status === "failed") return "failed";
  if (receipt?.status === "waiting_user") return "waiting";
  if (receipt !== undefined) return receipt.status;
  if (thread.latestRun?.status === "completed") return "done";
  return nativeStatus === "waiting" ? nativeStatus : null;
}
