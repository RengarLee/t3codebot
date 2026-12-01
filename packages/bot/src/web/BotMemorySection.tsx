import { useState, type FormEvent } from "react";
import { BOT_INSTRUCTIONS_FILE, type BotMemoryRow } from "../contracts.ts";
import { listBotMemory, readBotMemorySource, searchBotMemory, startBotDream } from "./apiClient.ts";
import { BotFileEditor } from "./BotFileEditor.tsx";
import type { BotTranslator } from "./i18n.ts";
import {
  SKILL_BADGE_CLASS,
  SKILL_BUTTON_CLASS,
  SKILL_CARD_CLASS,
  SKILL_PRIMARY_BUTTON_CLASS,
} from "./skillUi.tsx";
import { useSkillResource } from "./useSkillResource.ts";

interface BotFileSectionProps {
  readonly botId: string;
  readonly httpBaseUrl?: string | null | undefined;
  readonly t: BotTranslator;
}

function SectionHeading({ title }: { readonly title: string }) {
  return (
    <div className="flex min-h-7 items-center px-3 sm:px-4">
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
    </div>
  );
}

function SectionNote({ children }: { readonly children: string }) {
  return (
    <p className="px-3 py-3 text-xs leading-normal text-muted-foreground sm:px-4">{children}</p>
  );
}

export function BotInstructionsSection({ botId, httpBaseUrl, t }: BotFileSectionProps) {
  return (
    <section className="space-y-2.5" data-testid={`bot-instructions-${botId}`}>
      <SectionHeading title={t("bots.instructions.title")} />
      <div className={SKILL_CARD_CLASS}>
        <div>
          <SectionNote>{t("bots.instructions.description")}</SectionNote>
          <BotFileEditor
            botId={botId}
            path={BOT_INSTRUCTIONS_FILE}
            label={t("bots.instructions.title")}
            placeholder={t("bots.instructions.placeholder")}
            httpBaseUrl={httpBaseUrl}
            t={t}
          />
        </div>
      </div>
    </section>
  );
}

function OriginalTurn({
  row,
  httpBaseUrl,
  t,
}: {
  readonly row: { readonly threadId: string; readonly messageId: string };
  readonly httpBaseUrl: string | null | undefined;
  readonly t: BotTranslator;
}) {
  const source = useSkillResource(`${httpBaseUrl ?? ""}:${row.threadId}:${row.messageId}`, () =>
    readBotMemorySource(row.threadId, row.messageId, { httpBaseUrl }),
  );
  const messages =
    source.data === null
      ? []
      : [source.data.message, source.data.neighbor].filter((message) => message !== null);
  if (messages[0]?.role === "assistant") messages.reverse();
  return (
    <div className="space-y-3 rounded-lg bg-muted/40 p-3 text-xs">
      {source.loading && <p role="status">{t("bots.file.loading")}</p>}
      {source.error !== null && <p role="alert">{t("bots.memory.failed")}</p>}
      {!source.loading && source.error === null && messages.length === 0 && (
        <p>{t("bots.memory.noSource")}</p>
      )}
      {messages.map((message) => (
        <div key={message.id}>
          <p className="mb-1 font-medium text-muted-foreground">
            {t(
              message.role === "assistant"
                ? "bots.memory.assistant"
                : message.createdBy === "user"
                  ? "bots.memory.user"
                  : "bots.memory.dispatch",
            )}
          </p>
          <p className="whitespace-pre-wrap break-words leading-relaxed">{message.text}</p>
        </div>
      ))}
    </div>
  );
}

function MemoryRow({
  row,
  httpBaseUrl,
  t,
}: {
  readonly row: BotMemoryRow;
  readonly httpBaseUrl: string | null | undefined;
  readonly t: BotTranslator;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="space-y-2 px-3 py-3 sm:px-4">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 break-words text-sm leading-relaxed">{row.text}</p>
        <code className="pt-1 text-xs text-muted-foreground">{row.id}</code>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className={SKILL_BADGE_CLASS}>{t(`bots.memory.${row.status}`)}</span>
        <span>{t(`bots.memory.${row.source}`)}</span>
        {row.domains.map((domain) => (
          <span key={domain} className={SKILL_BADGE_CLASS}>
            {domain}
          </span>
        ))}
        <span>
          {row.pinned
            ? t("bots.memory.pinned")
            : t("bots.memory.usage", { uses: row.uses, heat: (row.heat ?? 0).toFixed(2) })}
        </span>
        {row.threadId !== null && row.messageId !== null && (
          <button
            type="button"
            className={SKILL_BUTTON_CLASS}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? "bots.memory.hideSource" : "bots.memory.source")}
          </button>
        )}
      </div>
      {expanded && row.threadId !== null && row.messageId !== null && (
        <OriginalTurn
          row={{ threadId: row.threadId, messageId: row.messageId }}
          httpBaseUrl={httpBaseUrl}
          t={t}
        />
      )}
    </li>
  );
}

const TABS = ["facts", "notes", "domains", "bans"] as const;

export function BotMemorySection({ botId, httpBaseUrl, t }: BotFileSectionProps) {
  const memory = useSkillResource(`${httpBaseUrl ?? ""}:memory`, () =>
    listBotMemory({ httpBaseUrl }),
  );
  const [tab, setTab] = useState<(typeof TABS)[number]>("facts");
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [dreaming, setDreaming] = useState(false);
  const [notice, setNotice] = useState<{
    readonly started: boolean;
    readonly reason: string;
  } | null>(null);
  const [dreamFailed, setDreamFailed] = useState(false);
  const search = useSkillResource(`${httpBaseUrl ?? ""}:search:${submittedQuery}`, () =>
    submittedQuery === ""
      ? Promise.resolve({ hits: [] })
      : searchBotMemory(submittedQuery, { httpBaseUrl }),
  );
  const data = memory.data;
  const rows =
    data === null ? [] : tab === "facts" ? data.facts : tab === "notes" ? data.notes : [];
  const matches = new Map(
    [...(data?.facts ?? []), ...(data?.notes ?? [])].map((row) => [row.id, row]),
  );
  function submit(event: FormEvent) {
    event.preventDefault();
    setSubmittedQuery(query.trim());
    search.reload();
  }
  async function tidy() {
    setDreaming(true);
    setDreamFailed(false);
    const result = await startBotDream({ httpBaseUrl }).catch(() => null);
    setNotice(result);
    setDreamFailed(result === null);
    setDreaming(false);
  }
  return (
    <section className="space-y-2.5" data-testid={`bot-memory-${botId}`}>
      <SectionHeading title={t("bots.memory.title")} />
      <div className={SKILL_CARD_CLASS}>
        <div className="space-y-3 px-3 py-3 sm:px-4">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("bots.memory.readonly")}
          </p>
          <form className="flex flex-wrap gap-2" onSubmit={submit}>
            <input
              className="h-8 min-w-40 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs"
              aria-label={t("bots.memory.search")}
              placeholder={t("bots.memory.search")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <button className={SKILL_BUTTON_CLASS} type="submit" disabled={search.loading}>
              {t("bots.memory.searchButton")}
            </button>
            <button
              className={SKILL_BUTTON_CLASS}
              type="button"
              onClick={() => {
                memory.reload();
                search.reload();
              }}
            >
              {t("bots.memory.refresh")}
            </button>
            <button
              className={SKILL_BUTTON_CLASS}
              type="button"
              disabled={dreaming}
              onClick={() => void tidy()}
            >
              {t("bots.memory.dream")}
            </button>
          </form>
          {notice !== null && (
            <p role="status" className="text-xs text-muted-foreground">
              {notice.started
                ? t("bots.memory.dreamStarted")
                : t("bots.memory.dreamIdle", { reason: notice.reason })}
            </p>
          )}
          {(dreamFailed || memory.error !== null || search.error !== null) && (
            <p role="alert" className="text-xs text-destructive">
              {t("bots.memory.failed")}
            </p>
          )}
        </div>
        {submittedQuery !== "" ? (
          <div>
            <div className="px-3 py-2 sm:px-4">
              <button
                type="button"
                className={SKILL_BUTTON_CLASS}
                onClick={() => {
                  setQuery("");
                  setSubmittedQuery("");
                }}
              >
                {t("bots.memory.clear")}
              </button>
            </div>
            {search.loading ? (
              <SectionNote>{t("bots.file.loading")}</SectionNote>
            ) : search.data?.hits.length === 0 ? (
              <SectionNote>{t("bots.memory.noMatches")}</SectionNote>
            ) : (
              <ul className="divide-y divide-border/50">
                {search.data?.hits.map((hit) => {
                  const row = matches.get(hit.id);
                  return row === undefined ? (
                    <li key={hit.id} className="px-3 py-3 text-sm sm:px-4">
                      {hit.line}
                    </li>
                  ) : (
                    <MemoryRow key={row.id} row={row} httpBaseUrl={httpBaseUrl} t={t} />
                  );
                })}
              </ul>
            )}
          </div>
        ) : (
          <div>
            <div
              className="flex flex-wrap gap-1 px-3 py-2 sm:px-4"
              role="tablist"
              aria-label={t("bots.memory.title")}
            >
              {TABS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={tab === name}
                  className={
                    tab === name ? `${SKILL_PRIMARY_BUTTON_CLASS} gap-1.5` : SKILL_BUTTON_CLASS
                  }
                  onClick={() => {
                    setTab(name);
                    setLimit(50);
                  }}
                >
                  {t(`bots.memory.${name}`)}{" "}
                  <span className="opacity-70">{data?.[name].length ?? 0}</span>
                </button>
              ))}
            </div>
            {memory.loading && <SectionNote>{t("bots.file.loading")}</SectionNote>}
            {data !== null && data[tab].length === 0 && (
              <SectionNote>{t("bots.memory.empty")}</SectionNote>
            )}
            <ul className="divide-y divide-border/50" role="tabpanel">
              {rows.slice(0, limit).map((row) => (
                <MemoryRow key={row.id} row={row} httpBaseUrl={httpBaseUrl} t={t} />
              ))}
              {tab === "domains" &&
                data?.domains.slice(0, limit).map((domain) => (
                  <li key={domain.name} className="space-y-1 px-3 py-3 text-sm sm:px-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{domain.name}</span>
                      <span className={SKILL_BADGE_CLASS}>
                        {t(domain.archived ? "bots.memory.archived" : "bots.memory.active")}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">{domain.about}</p>
                    {domain.aliases.length > 0 && (
                      <p className="text-xs text-muted-foreground">{domain.aliases.join(" · ")}</p>
                    )}
                  </li>
                ))}
              {tab === "bans" &&
                data?.bans.slice(0, limit).map((ban) => (
                  <li key={ban.id} className="space-y-1 px-3 py-3 text-sm sm:px-4">
                    <p>{ban.rule}</p>
                    <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                      <code>{ban.id}</code>
                      <span>{ban.target}</span>
                      <span className={SKILL_BADGE_CLASS}>{t(`bots.memory.${ban.status}`)}</span>
                    </div>
                  </li>
                ))}
            </ul>
            {data !== null && data[tab].length > limit && (
              <div className="p-3">
                <button
                  type="button"
                  className={SKILL_BUTTON_CLASS}
                  onClick={() => setLimit(limit + 50)}
                >
                  {t("bots.memory.more")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
