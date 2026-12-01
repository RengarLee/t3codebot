import { BOT_INSTRUCTIONS_FILE } from "../contracts.ts";
import { BotFileEditor } from "./BotFileEditor.tsx";
import type { BotTranslator } from "./i18n.ts";
import { SKILL_CARD_CLASS } from "./skillUi.tsx";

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

export function BotMemorySection({ botId, t }: BotFileSectionProps) {
  return (
    <section className="space-y-2.5" data-testid={`bot-memory-${botId}`}>
      <SectionHeading title={t("bots.memory.title")} />
      <div className={SKILL_CARD_CLASS}>
        <SectionNote>{t("bots.memory.description")}</SectionNote>
      </div>
    </section>
  );
}
