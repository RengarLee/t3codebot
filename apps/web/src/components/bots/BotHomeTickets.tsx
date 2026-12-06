import { MAIN_BOT_ID, type BotSummary } from "@t3tools/bot/contracts";
import { useBotList } from "@t3tools/bot/web/botList";
import { createBotTranslator } from "@t3tools/bot/web/i18n";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { getI18nSnapshot, subscribeI18n } from "../../i18n/runtime";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ComposerBanner, type ComposerBannerVariant } from "../chat/ComposerBanner";
import { sortThreadsForSidebar, useSnoozeWakeClock } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { botTicketActions } from "./botTicketActions";
import { BOT_TICKET_PRIORITY, isBotTicketSnoozed, resolveBotTicket } from "./botTicketStatus";
import { useBotTicketThreads } from "./useBotTicketThreads";

const COLLAPSED_COUNT = 3;

const ACTION_STATUS = {
  failed: {
    label: "bots.ticket.failed",
    icon: CircleAlertIcon,
    tone: "text-destructive-foreground",
    badgeVariant: "error",
  },
  limited: {
    label: "bots.ticket.failed",
    icon: CircleAlertIcon,
    tone: "text-destructive-foreground",
    badgeVariant: "error",
  },
  blocked: {
    label: "bots.ticket.blocked",
    icon: CircleAlertIcon,
    tone: "text-warning-foreground",
    badgeVariant: "warning",
  },
  needs_decision: {
    label: "bots.ticket.needsDecision",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
    badgeVariant: "warning",
  },
  approval: {
    label: "bots.ticket.approve",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
    badgeVariant: "warning",
  },
  input: {
    label: "bots.ticket.answer",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
    badgeVariant: "warning",
  },
  request: {
    label: "bots.ticket.answer",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
    badgeVariant: "warning",
  },
  done: {
    label: "bots.overview.done",
    icon: CircleCheckIcon,
    tone: "text-success-foreground",
    badgeVariant: null,
  },
} as const;

export function BotHomeActionBar({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const bots = useBotList(useEnvironmentHttpBaseUrl(threadRef.environmentId));
  const main = bots.find((bot) => bot.id === MAIN_BOT_ID);
  return main?.homeThreadId === threadRef.threadId ? (
    <BotHomeTickets key={threadRef.threadId} home={threadRef} bots={bots} />
  ) : null;
}

function BotHomeTickets({
  home,
  bots,
}: {
  readonly home: ScopedThreadRef;
  readonly bots: readonly BotSummary[];
}) {
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  const t = createBotTranslator(locale);
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const canOperate = useEnvironmentScope(home.environmentId, AuthOrchestrationOperateScope);
  const settleThreadMutation = useOrchestrationCommand(threadEnvironment.settle, {
    reportFailure: false,
  });
  const { threads, receipts } = useBotTicketThreads(home.environmentId, bots);
  const projects = useProjects();
  const now = useSnoozeWakeClock(threads);
  const actions = botTicketActions(home);

  const botProjectIds = new Set(bots.flatMap((bot) => bot.projectId ?? []));
  const projectTitles = new Map(
    projects
      .filter((project) => project.environmentId === home.environmentId)
      .map((project) => [project.id, project.title] as const),
  );

  const tickets = sortThreadsForSidebar(threads)
    .flatMap((thread) => {
      if (isBotTicketSnoozed(thread, now)) return [];
      const { status, outcome } = resolveBotTicket(thread, receipts.get(thread.id));
      if (
        status === null ||
        status === "settled" ||
        status === "working" ||
        status === "waiting" ||
        status === "preparing"
      )
        return [];
      const dismissKey = `${thread.id}:${thread.latestRun?.runId ?? ""}:${thread.unsettledAt ?? thread.updatedAt}`;
      if (dismissedKeys.has(dismissKey)) return [];
      return [
        {
          thread,
          status,
          dismissKey,
          summary:
            status === "failed" || status === "limited"
              ? (thread.runtime?.lastError ?? outcome)
              : status === "approval" || status === "input"
                ? undefined
                : outcome,
        },
      ];
    })
    .sort((a, b) => BOT_TICKET_PRIORITY[a.status] - BOT_TICKET_PRIORITY[b.status]);

  if (tickets.length === 0) return null;

  const bannerVariant: ComposerBannerVariant = tickets.some(
    (ticket) => ticket.status === "failed" || ticket.status === "limited",
  )
    ? "error"
    : tickets.some((ticket) => ticket.status !== "done")
      ? "warning"
      : "default";

  const settleTicket = async (thread: EnvironmentThreadShell, dismissKey: string) => {
    if (!canOperate) return;
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(threadRef);
    setDismissedKeys((current) => {
      if (current.has(dismissKey)) return current;
      const next = new Set(current);
      next.add(dismissKey);
      return next;
    });
    ThreadUndo.invalidate("settle", key);
    ThreadUndo.invalidate("pin", key);
    ThreadUndo.invalidate("snooze", key);
    const result = await settleThreadMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      setDismissedKeys((current) => {
        if (!current.has(dismissKey)) return current;
        const next = new Set(current);
        next.delete(dismissKey);
        return next;
      });
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt("Failed to settle thread"),
          description: error instanceof Error ? error.message : gt("An error occurred."),
        });
      }
    }
  };

  const renderRow = ({ thread, status, summary, dismissKey }: (typeof tickets)[number]) => {
    const { label, icon: Icon, tone, badgeVariant } = ACTION_STATUS[status];
    const projectTitle = botProjectIds.has(thread.projectId)
      ? null
      : (projectTitles.get(thread.projectId) ?? null);
    return (
      <ComposerBanner.Row key={thread.id} className="relative rounded-xl hover:bg-foreground/5">
        <ComposerBanner.Icon className={tone}>
          <Icon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="group-not-has-[>[data-slot=composer-banner-actions]]/banner-row:pe-2">
          <button
            type="button"
            onClick={() => actions.attach(thread)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-start outline-none *:data-[slot=composer-banner-separator]:mx-0 before:absolute before:inset-0 before:rounded-xl focus-visible:before:outline-2 focus-visible:before:-outline-offset-2 focus-visible:before:outline-ring"
          >
            {badgeVariant ? (
              <Badge size="sm" variant={badgeVariant}>
                {t(label)}
              </Badge>
            ) : (
              <span className="sr-only">{t(label)}</span>
            )}
            <span
              className={cn(
                "truncate font-medium text-foreground",
                summary ? "max-w-[48%]" : "min-w-0 flex-1",
              )}
            >
              {thread.title}
            </span>
            {projectTitle ? (
              <Badge size="sm" variant="outline">
                <span className="max-w-28 truncate">{projectTitle}</span>
              </Badge>
            ) : null}
            {summary ? (
              <>
                <ComposerBanner.Separator />
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
              </>
            ) : null}
          </button>
        </ComposerBanner.Content>
        {status === "done" && canOperate ? (
          <ComposerBanner.Actions className="relative z-10">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => void settleTicket(thread, dismissKey)}
                  />
                }
              >
                <CheckIcon />
                {t("bots.ticket.doneAction")}
              </TooltipTrigger>
              <TooltipPopup>{t("bots.ticket.confirm")}</TooltipPopup>
            </Tooltip>
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
    );
  };

  const hiddenCount = tickets.length - COLLAPSED_COUNT;
  const visibleTickets = expanded ? tickets : tickets.slice(0, COLLAPSED_COUNT);

  return (
    <ComposerBanner.Root
      detached
      variant={bannerVariant}
      role="region"
      aria-label={t("bots.overview.needsAttention")}
      data-testid="bot-home-tickets"
      className="mb-2"
    >
      {expanded && hiddenCount > 0 ? (
        <ComposerBanner.Scroll className="max-h-[min(16rem,40dvh)]">
          {visibleTickets.map(renderRow)}
        </ComposerBanner.Scroll>
      ) : (
        visibleTickets.map(renderRow)
      )}
      {hiddenCount > 0 ? (
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ComposerBanner.Icon />
          <ComposerBanner.Content className="text-muted-foreground">
            {expanded
              ? t("bots.ticket.showLess")
              : t("bots.ticket.showMore", { count: hiddenCount })}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.Count>{tickets.length}</ComposerBanner.Count>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      ) : null}
    </ComposerBanner.Root>
  );
}
