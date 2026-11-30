import { MAIN_BOT_ID, type BotSummary } from "@t3tools/bot/contracts";
import { useBotList, useBotReceipts } from "@t3tools/bot/web/botList";
import { createBotTranslator } from "@t3tools/bot/web/i18n";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProjectId, type ScopedThreadRef } from "@t3tools/contracts";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  PanelRightOpenIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { getI18nSnapshot, subscribeI18n } from "../../i18n/runtime";
import { cn } from "../../lib/utils";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { sortThreadsForSidebar, useSnoozeWakeClock } from "../Sidebar.logic";
import { ThreadSettleButton } from "./BotSessionSettleControl";
import {
  BOT_TICKET_PRIORITY,
  isBotTicketSnoozed,
  isBotTicketThread,
  resolveBotTicketStatus,
} from "./botTicketStatus";
import { botTicketActions } from "./botTicketActions";

const COLLAPSED_COUNT = 3;

const ACTION_STATUS = {
  failed: { label: "bots.ticket.failed", icon: CircleAlertIcon, tone: "text-error-foreground" },
  limited: { label: "bots.ticket.failed", icon: CircleAlertIcon, tone: "text-error-foreground" },
  blocked: { label: "bots.ticket.blocked", icon: CircleAlertIcon, tone: "text-warning-foreground" },
  needs_decision: {
    label: "bots.ticket.needsDecision",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
  },
  approval: {
    label: "bots.ticket.approve",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
  },
  input: {
    label: "bots.ticket.answer",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
  },
  request: {
    label: "bots.ticket.answer",
    icon: MessageCircleQuestionIcon,
    tone: "text-warning-foreground",
  },
  done: { label: "bots.overview.done", icon: CircleCheckIcon, tone: "text-success-foreground" },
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
  const [expanded, setExpanded] = useState(false);
  const threads = useThreadShellsForProjectRefs(
    bots.flatMap((bot) =>
      bot.projectId === null
        ? []
        : [{ environmentId: home.environmentId, projectId: ProjectId.make(bot.projectId) }],
    ),
  );
  const receipts = useBotReceipts(
    useEnvironmentHttpBaseUrl(home.environmentId),
    threads.length > 1,
  );
  const actions = botTicketActions(home);
  const now = useSnoozeWakeClock(threads);
  const tickets = sortThreadsForSidebar(threads)
    .flatMap((thread) => {
      if (
        thread.id === home.threadId ||
        !isBotTicketThread(thread) ||
        isBotTicketSnoozed(thread, now)
      )
        return [];
      const receipt = receipts.get(thread.id);
      const status = resolveBotTicketStatus(thread, receipt);
      if (
        status === null ||
        status === "settled" ||
        status === "working" ||
        status === "waiting" ||
        status === "preparing"
      )
        return [];
      return [
        {
          thread,
          status,
          summary:
            status === "failed" || status === "limited"
              ? (thread.runtime?.lastError ?? receipt?.outcome)
              : status === "approval" || status === "input"
                ? undefined
                : receipt?.outcome,
        },
      ];
    })
    .sort((a, b) => BOT_TICKET_PRIORITY[a.status] - BOT_TICKET_PRIORITY[b.status]);
  if (tickets.length === 0) return null;
  return (
    <section
      aria-label={t("bots.overview.needsAttention")}
      data-testid="bot-home-tickets"
      className="mb-2 rounded-xl border border-border/70 bg-background/95 p-1 shadow-sm"
    >
      <ul className="max-h-[min(40dvh,16rem)] overflow-y-auto">
        {(expanded ? tickets : tickets.slice(0, COLLAPSED_COUNT)).map(
          ({ thread, status, summary }) => {
            const { label, icon: Icon, tone } = ACTION_STATUS[status];
            const native = status === "approval" || status === "input";
            return (
              <li key={thread.id} className="flex min-h-8 min-w-0 items-center gap-1 px-1">
                <button
                  type="button"
                  onClick={() => actions.select(thread, status)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />
                  <span className={cn("max-w-[42%] shrink-0 truncate font-medium", tone)}>
                    {t(label)}
                  </span>
                  <span className={cn("truncate font-medium", summary ? "max-w-[42%]" : "flex-1")}>
                    {thread.title}
                  </span>
                  {summary ? (
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
                  ) : null}
                </button>
                {!native ? (
                  <button
                    type="button"
                    aria-label={t("bots.ticket.open", { title: thread.title })}
                    onClick={() => actions.open(thread)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <PanelRightOpenIcon aria-hidden className="size-3.5" />
                    <span className="max-sm:sr-only">{t("bots.ticket.view")}</span>
                  </button>
                ) : null}
                {status === "done" ? (
                  <ThreadSettleButton
                    threadRef={scopeThreadRef(thread.environmentId, thread.id)}
                    settled={false}
                    compact
                  />
                ) : null}
              </li>
            );
          },
        )}
      </ul>
      {tickets.length > COLLAPSED_COUNT ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="ml-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {expanded
            ? t("bots.ticket.showLess")
            : t("bots.ticket.showMore", { count: tickets.length - COLLAPSED_COUNT })}
        </button>
      ) : null}
    </section>
  );
}
