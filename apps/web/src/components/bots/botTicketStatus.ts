import {
  botReceiptMatchesRun,
  isBotBackgroundThreadTitle,
  type BotSessionReceiptView,
} from "@t3tools/bot/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
  type SidebarThreadStatus,
} from "../Sidebar.logic";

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

const SIDEBAR_TICKET_STATUS: Partial<Record<BotTicketStatus, SidebarThreadStatus>> = {
  blocked: "waiting",
  needs_decision: "input",
  failed: "failed",
  settled: "ready",
};

export function resolveBotSessionRowStatus(
  thread: EnvironmentThreadShell,
  status: BotTicketStatus | null,
  visits: Readonly<Record<string, string>>,
) {
  if (status !== "done") return status === null ? undefined : SIDEBAR_TICKET_STATUS[status];
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    visits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
  );
  return lastVisitedAt === undefined || hasUnseenCompletion({ ...thread, lastVisitedAt })
    ? "done"
    : "ready";
}

export function isBotTicketThread(thread: Pick<EnvironmentThreadShell, "archivedAt" | "title">) {
  return thread.archivedAt === null && !isBotBackgroundThreadTitle(thread.title);
}

export function isBotTicketSnoozed(
  thread: Pick<EnvironmentThreadShell, "snoozedUntil">,
  now: number,
) {
  return thread.snoozedUntil != null && Date.parse(thread.snoozedUntil) > now;
}

type TicketThread = Parameters<typeof resolveSidebarThreadStatus>[0] &
  Pick<EnvironmentThreadShell, "settledOverride" | "latestRun">;
type TicketReceipt = Pick<BotSessionReceiptView, "status" | "runId" | "updatedAt" | "outcome">;

export function resolveBotTicket(thread: TicketThread, lastReceipt: TicketReceipt | undefined) {
  const active = threadRuntimeIsActive(thread.runtime);
  const activeRunId = thread.runtime?.activeRunId;
  const run = thread.latestRun;
  const receipt =
    lastReceipt &&
    (!active ||
      (run?.completedAt === null && (activeRunId == null || activeRunId === run.runId))) &&
    botReceiptMatchesRun(run, lastReceipt.runId, lastReceipt.updatedAt)
      ? lastReceipt
      : undefined;
  return { status: ticketStatus(thread, receipt, active), outcome: receipt?.outcome };
}

function ticketStatus(
  thread: TicketThread,
  receipt: TicketReceipt | undefined,
  active: boolean,
): BotTicketStatus | null {
  if (thread.settledOverride === "settled") return "settled";
  const nativeStatus = resolveSidebarThreadStatus(thread);
  if (
    nativeStatus === "limited" ||
    nativeStatus === "approval" ||
    nativeStatus === "input" ||
    nativeStatus === "request"
  ) {
    return nativeStatus;
  }
  if (receipt?.status === "needs_decision" && (!active || receipt.runId != null))
    return receipt.status;
  if (active || nativeStatus === "failed") return nativeStatus === "ready" ? null : nativeStatus;
  if (thread.latestRun?.status === "failed") return "failed";
  if (receipt?.status === "waiting_user") return "waiting";
  if (receipt !== undefined) return receipt.status;
  if (thread.latestRun?.status === "completed") return "done";
  return nativeStatus === "waiting" ? nativeStatus : null;
}
