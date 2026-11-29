import { useState } from "react";

import {
  MAIN_BOT_ID,
  BOT_INSTRUCTIONS_FILE,
  BOT_MEMORY_FILE,
  BOT_USER_MEMORY_FILE,
} from "../contracts.ts";
import { fetchBotMemories } from "./apiClient.ts";
import { BotFileEditor } from "./BotFileEditor.tsx";
import type { BotMessageKey, BotTranslator } from "./i18n.ts";
import { SKILL_BUTTON_CLASS, SKILL_CARD_CLASS } from "./skillUi.tsx";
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
    <p className="px-3 pt-3 text-xs leading-normal text-muted-foreground sm:px-4">{children}</p>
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

type MemoryTab = "bot" | "user";

const MEMORY_TABS: ReadonlyArray<{
  readonly id: MemoryTab;
  readonly label: BotMessageKey;
  readonly description: BotMessageKey;
}> = [
  {
    id: "bot",
    label: "bots.memory.tab.bot",
    description: "bots.memory.bot.description",
  },
  {
    id: "user",
    label: "bots.memory.tab.user",
    description: "bots.memory.user.description",
  },
];

export function BotMemorySection(props: BotFileSectionProps) {
  return props.botId === MAIN_BOT_ID ? (
    <MainBotMemorySection {...props} />
  ) : (
    <SubBotMemorySection {...props} />
  );
}

function SubBotMemorySection({ botId, httpBaseUrl, t }: BotFileSectionProps) {
  const [tab, setTab] = useState<MemoryTab>("bot");

  return (
    <section className="space-y-2.5" data-testid={`bot-memory-${botId}`}>
      <SectionHeading title={t("bots.memory.title")} />
      <div className={SKILL_CARD_CLASS}>
        <div className="space-y-2.5 px-3 py-3 sm:px-4">
          <p className="text-xs leading-normal text-muted-foreground">
            {t("bots.memory.description")}
          </p>
          <div
            role="tablist"
            aria-label={t("bots.memory.title")}
            className="inline-flex rounded-lg border border-border bg-background p-0.5"
          >
            {MEMORY_TABS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={entry.id === tab}
                data-testid={`bot-memory-tab-${entry.id}`}
                onClick={() => setTab(entry.id)}
                className={
                  entry.id === tab
                    ? "h-6 cursor-pointer rounded-md bg-accent px-2.5 text-xs font-medium text-foreground"
                    : "h-6 cursor-pointer rounded-md px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                }
              >
                {t(entry.label)}
              </button>
            ))}
          </div>
        </div>
        {MEMORY_TABS.map((entry) => (
          <div key={entry.id} role="tabpanel" hidden={entry.id !== tab}>
            <SectionNote>{t(entry.description)}</SectionNote>
            <BotFileEditor
              botId={botId}
              path={entry.id === "bot" ? BOT_MEMORY_FILE : BOT_USER_MEMORY_FILE}
              label={t(entry.label)}
              httpBaseUrl={httpBaseUrl}
              t={t}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function MemoryList({ items }: { readonly items: ReadonlyArray<string> }) {
  return (
    <ul className="list-disc space-y-1.5 ps-8 pe-3 pb-3 text-sm text-foreground sm:ps-9 sm:pe-4">
      {items.map((text) => (
        <li key={text} className="break-words">
          {text}
        </li>
      ))}
    </ul>
  );
}

function MainBotMemorySection({ httpBaseUrl, t }: BotFileSectionProps) {
  const resource = useSkillResource(`memories:${httpBaseUrl ?? ""}`, () =>
    fetchBotMemories({ httpBaseUrl }),
  );
  const memories = resource.data;

  return (
    <section className="space-y-2.5" data-testid="bot-memory-main">
      <SectionHeading title={t("bots.memory.title")} />
      <div className={SKILL_CARD_CLASS}>
        <p className="px-3 py-3 text-xs leading-normal text-muted-foreground sm:px-4">
          {t("bots.memory.main.description")}
        </p>
        {memories === null ? (
          resource.error === null ? (
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
              {t("bots.file.loading")}
            </p>
          ) : (
            <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
              <p role="alert" className="text-xs text-destructive">
                {t("bots.memory.main.loadFailed")}
              </p>
              <button type="button" className={SKILL_BUTTON_CLASS} onClick={resource.reload}>
                {t("bots.file.retry")}
              </button>
            </div>
          )
        ) : memories.formal.length === 0 && memories.temp.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            {t("bots.memory.main.empty")}
          </p>
        ) : (
          <>
            {memories.formal.length > 0 ? (
              <div className="pt-3">
                <MemoryList items={memories.formal} />
              </div>
            ) : null}
            {memories.temp.length > 0 ? (
              <div>
                <p className="px-3 pt-3 pb-1.5 text-xs font-medium text-muted-foreground sm:px-4">
                  {t("bots.memory.main.unchecked")}
                </p>
                <MemoryList items={memories.temp} />
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
