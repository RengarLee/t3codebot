import { BotActivityPanel, type BotSessionControlProps } from "@t3tools/bot/web/BotSessionsPanel";
import { useBotList, useBotTickets } from "@t3tools/bot/web/botList";
import { useAtomValue } from "@effect/atom-react";
import { createBotTranslator } from "@t3tools/bot/web/i18n";
import { MAIN_BOT_ID } from "@t3tools/bot/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import {
  ProjectId,
  ThreadId,
  type EnvironmentId,
  type ScopedThreadRef,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { ArrowLeftIcon, ArrowRightIcon, MinusIcon, PlusIcon, MaximizeIcon } from "lucide-react";
import { useSyncExternalStore } from "react";
import { environmentCatalog } from "../../connection/catalog";
import { getI18nSnapshot, subscribeI18n } from "../../i18n/runtime";
import { cn } from "../../lib/utils";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useThreadShellsForProjectRefs } from "../../state/entities";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  useRetainedValue,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import SideThreadPane from "../chat/SideThreadPane";

interface SidebarProps {
  readonly threadRef: ScopedThreadRef;
  readonly parentPanel: SideChatParentPanel;
}

export function BotDetailsSidebar(props: SidebarProps) {
  const { environmentId } = props.threadRef;
  const httpBaseUrl = useRetainedValue(environmentId, useEnvironmentHttpBaseUrl(environmentId));
  return httpBaseUrl === null ? null : <ConnectedBotSidebar {...props} httpBaseUrl={httpBaseUrl} />;
}

function ConnectedBotSidebar({
  threadRef,
  parentPanel,
  httpBaseUrl,
}: SidebarProps & { httpBaseUrl: string }) {
  const { mainBot, liveById, sessionProps } = useBotSessionView(
    threadRef.environmentId,
    httpBaseUrl,
  );
  if (!mainBot?.homeThreadId) return null;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="bot-details-sidebar">
      <BotActivityPanel
        key={threadRef.environmentId + ":" + mainBot.homeThreadId}
        {...sessionProps}
        homeThreadId={ThreadId.make(mainBot.homeThreadId)}
        resolveThread={(thread) => liveById.get(thread.id)?.source ?? thread}
        renderConversation={(thread, onClose) => (
          <SideThreadPane
            parentRef={threadRef}
            parentPanel={parentPanel}
            surface={{ id: `thread:${thread.id}`, kind: "thread", threadId: thread.id }}
            onClose={onClose}
          />
        )}
      />
    </div>
  );
}

function useBotSessionView(environmentId: EnvironmentId, httpBaseUrl: string) {
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  const bots = useBotList(httpBaseUrl);
  const { projects, receipts } = useBotTickets(httpBaseUrl);
  const generation = useAtomValue(environmentCatalog.sessionGenerationAtom(environmentId));
  const mainBot = bots.find((candidate) => candidate.id === MAIN_BOT_ID);
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const botProjects = new Set(bots.flatMap((candidate) => candidate.projectId ?? []));
  const projectIds = new Set([...botProjects, ...(projects?.values() ?? [])]);
  const live = useThreadShellsForProjectRefs(
    [...projectIds].map((id) => ({ environmentId, projectId: ProjectId.make(id) })),
  ).filter((thread) => botProjects.has(thread.projectId) || projects?.has(thread.id));
  const liveById = new Map(live.map((thread) => [thread.id, thread]));
  const revision = live
    .map((thread) => `${thread.id}:${thread.title}`)
    .sort()
    .join("|");
  const dayRevision = JSON.stringify([
    generation,
    live.map(({ id, title, source }) => [
      id,
      title,
      source.latestRunId,
      source.activeRunId,
      source.status,
      source.activityRunStatus,
      source.pendingRuntimeRequest?.id,
    ]),
    [...receipts.values()].map(({ threadId, updatedAt }) => [threadId, updatedAt]),
  ]);
  const t = createBotTranslator(locale);
  const renderStatus = (source: OrchestrationV2ThreadShell) => {
    const thread = liveById.get(source.id) ?? scopeThreadShell(environmentId, source);
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      visits[scopedThreadKey(scopeThreadRef(environmentId, thread.id))],
    );
    const status = resolveSidebarRowStatus({ ...thread, lastVisitedAt });
    const color =
      status === "failed"
        ? "text-destructive"
        : status === "approval" ||
            status === "input" ||
            status === "limited" ||
            status === "request"
          ? "text-warning-foreground"
          : status === "working" || status === "preparing"
            ? "text-info-foreground"
            : "text-muted-foreground";
    return (
      <span className={cn("shrink-0 whitespace-nowrap text-xs", color)}>
        {t(`bots.sessions.status.${status}`)}
      </span>
    );
  };
  return {
    mainBot,
    liveById,
    sessionProps: {
      httpBaseUrl,
      locale,
      revision,
      dayRevision,
      botName: (thread: OrchestrationV2ThreadShell) =>
        bots.find((candidate) => candidate.projectId === thread.projectId)?.name ?? "",
      renderStatus,
      Control: BotSessionControl,
    },
  };
}

function BotSessionControl({ kind, label, onClick, disabled }: BotSessionControlProps) {
  const Icon =
    kind === "open"
      ? ArrowRightIcon
      : kind === "back"
        ? ArrowLeftIcon
        : kind === "in"
          ? PlusIcon
          : kind === "out"
            ? MinusIcon
            : kind === "fit"
              ? MaximizeIcon
              : null;
  return (
    <Button
      variant="ghost"
      size={kind === "more" || kind === "back" ? "compact" : "icon-sm"}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {Icon === null ? null : <Icon aria-hidden />}
      {kind === "more" || kind === "back" ? label : null}
    </Button>
  );
}
