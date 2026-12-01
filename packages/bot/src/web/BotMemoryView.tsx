// @effect-diagnostics globalDate:off - display-only relative times in a React view, outside any Effect runtime.
import { type ReactNode } from "react";

import type { BotMemoryBan, BotMemoryFact, BotMemoryNote } from "../contracts.ts";
import { fetchBotMemory } from "./apiClient.ts";
import type { BotMessageKey, BotTranslator } from "./i18n.ts";
import { formatSkillTime } from "./skillsLogic.ts";
import {
  ArrowLeftGlyph,
  SKILL_BADGE_CLASS,
  SKILL_BUTTON_CLASS,
  SKILL_CARD_CLASS,
  SkillErrorLine,
} from "./skillUi.tsx";
import { useSkillResource } from "./useSkillResource.ts";

export interface BotMemoryViewProps {
  readonly locale: string | undefined;
  readonly httpBaseUrl?: string | null | undefined;
  readonly t: BotTranslator;
  readonly onBack: () => void;
  readonly onOpenHome: () => void;
  readonly openingHome: boolean;
  readonly homeFailed: boolean;
  readonly onOpenThread: (threadId: string) => void;
}

const BAN_ACTION_LABELS = new Map<string, BotMessageKey>([
  ["open_url", "bots.memory.action.open_url"],
  ["delete", "bots.memory.action.delete"],
  ["send", "bots.memory.action.send"],
  ["pay", "bots.memory.action.pay"],
]);

const ROW_CLASS = "min-w-0 space-y-1 px-3 py-2.5 sm:px-4";
const DIVIDED_CLASS = "*:not-first:border-t *:not-first:border-border/50";
const META_CLASS =
  "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground";

function Badge({ children }: { readonly children: ReactNode }) {
  return <span className={SKILL_BADGE_CLASS}>{children}</span>;
}

function CountChip({ count }: { readonly count: number }) {
  return (
    <span className="rounded-md border border-border/70 px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
      {count}
    </span>
  );
}

function EmptyLine({ children }: { readonly children: string }) {
  return <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">{children}</p>;
}

function MemorySection({
  title,
  count,
  testId,
  empty,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly testId: string;
  readonly empty: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="space-y-2.5" data-testid={testId}>
      <div className="flex min-h-7 items-center gap-2 px-3 sm:px-4">
        <h3 className="text-base font-semibold text-foreground">{title}</h3>
        <CountChip count={count} />
      </div>
      <div className={SKILL_CARD_CLASS}>
        {count === 0 ? <EmptyLine>{empty}</EmptyLine> : children}
      </div>
    </section>
  );
}

function SourceChat({
  threadId,
  t,
  onOpenThread,
}: {
  readonly threadId: string | null;
  readonly t: BotTranslator;
  readonly onOpenThread: (threadId: string) => void;
}) {
  if (threadId === null) return null;
  return (
    <button
      type="button"
      onClick={() => onOpenThread(threadId)}
      className="cursor-pointer font-medium text-foreground underline-offset-2 hover:underline"
    >
      {t("bots.memory.sourceChat")}
    </button>
  );
}

function EntryRow({
  entry,
  nowMs,
  locale,
  t,
  onOpenThread,
}: {
  readonly entry: BotMemoryFact | BotMemoryNote;
  readonly nowMs: number;
  readonly locale: string | undefined;
  readonly t: BotTranslator;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const used =
    entry.uses > 0 ? t("bots.memory.used", { count: entry.uses }) : t("bots.memory.unused");
  return (
    <div className={ROW_CLASS}>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <p className="min-w-0 flex-1 text-sm break-words text-foreground">{entry.text}</p>
        {entry.pinned ? <Badge>{t("bots.memory.badge.pinned")}</Badge> : null}
        {entry.status === "temp" ? <Badge>{t("bots.memory.badge.temp")}</Badge> : null}
        {entry.status === "archived" ? <Badge>{t("bots.memory.badge.archived")}</Badge> : null}
      </div>
      <div className={META_CLASS}>
        <span className="min-w-0 break-words">
          {[
            t(`bots.memory.source.${entry.source}`),
            used,
            entry.lastUsedAt && formatSkillTime(entry.lastUsedAt, nowMs, locale),
            entry.domains.join(", "),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <SourceChat threadId={entry.threadId} t={t} onOpenThread={onOpenThread} />
      </div>
    </div>
  );
}

function BanRow({
  ban,
  t,
  onOpenThread,
}: {
  readonly ban: BotMemoryBan;
  readonly t: BotTranslator;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const actionKey = BAN_ACTION_LABELS.get(ban.action);
  const lifted = ban.status === "void";
  return (
    <div className={lifted ? `${ROW_CLASS} opacity-64` : ROW_CLASS}>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <p
          className={`min-w-0 flex-1 text-sm break-words ${lifted ? "text-muted-foreground" : "text-foreground"}`}
        >
          {ban.rule}
        </p>
        <Badge>{t(lifted ? "bots.memory.badge.lifted" : "bots.memory.badge.active")}</Badge>
      </div>
      <div className={META_CLASS}>
        <span>
          {actionKey === undefined ? ban.action : t(actionKey)} ·{" "}
          <span className="font-mono break-all">{ban.target}</span>
        </span>
        <SourceChat threadId={ban.threadId} t={t} onOpenThread={onOpenThread} />
      </div>
    </div>
  );
}

/** Read-only: the bot's memory engine owns these rows; people change them by talking to Home. */
export function BotMemoryView({
  locale,
  httpBaseUrl,
  t,
  onBack,
  onOpenHome,
  openingHome,
  homeFailed,
  onOpenThread,
}: BotMemoryViewProps) {
  const memory = useSkillResource(`memory:${httpBaseUrl ?? ""}`, async () => ({
    view: await fetchBotMemory({ httpBaseUrl }),
    nowMs: Date.now(),
  }));
  const view = memory.data?.view ?? null;
  const nowMs = memory.data?.nowMs ?? 0;

  const factGroups = new Map<string, BotMemoryFact[]>();
  for (const fact of view?.facts ?? []) {
    const group = factGroups.get(fact.entity);
    if (group) group.push(fact);
    else factGroups.set(fact.entity, [fact]);
  }
  const entities = [...factGroups.keys()].sort((left, right) => left.localeCompare(right));

  const renderBody = () => {
    if (view === null) {
      return memory.error !== null ? (
        <div className={SKILL_CARD_CLASS}>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-3 sm:pr-4">
            <SkillErrorLine>{t("bots.memory.loadFailed")}</SkillErrorLine>
            <button type="button" className={SKILL_BUTTON_CLASS} onClick={memory.reload}>
              {t("bots.memory.retry")}
            </button>
          </div>
        </div>
      ) : (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">{t("bots.memory.loading")}</p>
      );
    }
    if (view.facts.length + view.notes.length + view.bans.length + view.domains.length === 0) {
      return (
        <div className={SKILL_CARD_CLASS}>
          <p
            className="px-3 py-6 text-center text-sm text-muted-foreground sm:px-4"
            data-testid="bot-memory-empty"
          >
            {t("bots.memory.empty")}
          </p>
        </div>
      );
    }
    return (
      <>
        <MemorySection
          title={t("bots.memory.facts.title")}
          count={view.facts.length}
          testId="bot-memory-facts"
          empty={t("bots.memory.facts.empty")}
        >
          {entities.map((entity) => {
            const facts = factGroups.get(entity) ?? [];
            return (
              <div key={entity} data-testid={`bot-memory-entity-${entity}`}>
                <div className="flex min-w-0 items-center gap-2 px-3 pt-2.5 sm:px-4">
                  <h4 className="min-w-0 text-xs font-medium break-words text-muted-foreground">
                    {entity}
                  </h4>
                  <CountChip count={facts.length} />
                </div>
                <div className={DIVIDED_CLASS}>
                  {facts.map((fact) => (
                    <EntryRow
                      key={fact.id}
                      entry={fact}
                      nowMs={nowMs}
                      locale={locale}
                      t={t}
                      onOpenThread={onOpenThread}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </MemorySection>

        <MemorySection
          title={t("bots.memory.notes.title")}
          count={view.notes.length}
          testId="bot-memory-notes"
          empty={t("bots.memory.notes.empty")}
        >
          {view.notes.map((note) => (
            <EntryRow
              key={note.id}
              entry={note}
              nowMs={nowMs}
              locale={locale}
              t={t}
              onOpenThread={onOpenThread}
            />
          ))}
        </MemorySection>

        <MemorySection
          title={t("bots.memory.bans.title")}
          count={view.bans.length}
          testId="bot-memory-bans"
          empty={t("bots.memory.bans.empty")}
        >
          {view.bans.map((ban) => (
            <BanRow key={ban.id} ban={ban} t={t} onOpenThread={onOpenThread} />
          ))}
        </MemorySection>

        <details className="space-y-2.5" data-testid="bot-memory-domains">
          <summary className="cursor-pointer space-y-0.5 px-3 sm:px-4">
            <span className="text-base font-semibold text-foreground">
              {t("bots.memory.domains.title", { count: view.domains.length })}
            </span>
            <span className="block text-xs leading-normal text-muted-foreground">
              {t("bots.memory.domains.note")}
            </span>
          </summary>
          <div className={SKILL_CARD_CLASS}>
            {view.domains.length === 0 ? (
              <EmptyLine>{t("bots.memory.domains.empty")}</EmptyLine>
            ) : (
              view.domains.map((domain) => (
                <div key={domain.name} className={ROW_CLASS}>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 text-sm font-medium break-words text-foreground">
                      {domain.name}
                    </span>
                    {domain.archived ? <Badge>{t("bots.memory.badge.archived")}</Badge> : null}
                  </div>
                  {domain.about ? (
                    <p className="min-w-0 text-xs break-words text-foreground">{domain.about}</p>
                  ) : null}
                  {domain.aliases.length > 0 ? (
                    <p className="min-w-0 text-xs break-words text-muted-foreground">
                      {domain.aliases.join(", ")}
                    </p>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </details>
      </>
    );
  };

  return (
    <div className="space-y-6" data-testid="bot-memory-view">
      <div className="flex flex-wrap items-center gap-2.5 px-1 sm:px-2">
        <button
          type="button"
          data-testid="bot-memory-back"
          onClick={onBack}
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2.5 text-xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
        >
          <ArrowLeftGlyph />
          <span>{t("bots.memory.back")}</span>
        </button>
        <h2 className="min-w-0 truncate text-base font-semibold text-foreground">
          {t("bots.memory.open.title")}
        </h2>
      </div>

      <div className={SKILL_CARD_CLASS}>
        <div className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
          <p className="min-w-0 flex-1 text-xs leading-normal text-muted-foreground">
            {t("bots.memory.note")}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {homeFailed ? (
              <span role="alert" className="text-xs text-destructive">
                {t("bots.home.openFailed")}
              </span>
            ) : null}
            <button
              type="button"
              className={SKILL_BUTTON_CLASS}
              disabled={openingHome}
              onClick={onOpenHome}
            >
              {t("bots.memory.openHome")}
            </button>
            <button
              type="button"
              className={SKILL_BUTTON_CLASS}
              disabled={memory.loading}
              onClick={memory.reload}
            >
              {t("bots.memory.refresh")}
            </button>
          </div>
        </div>
      </div>

      {renderBody()}
    </div>
  );
}
