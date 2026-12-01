import { BOT_INSTRUCTIONS_FILE } from "../contracts.ts";
import { BotFileEditor } from "./BotFileEditor.tsx";
import type { BotTranslator } from "./i18n.ts";
import { SKILL_CARD_CLASS } from "./skillUi.tsx";

interface BotInstructionsSectionProps {
  readonly botId: string;
  readonly httpBaseUrl?: string | null | undefined;
  readonly t: BotTranslator;
}

export function BotInstructionsSection({ botId, httpBaseUrl, t }: BotInstructionsSectionProps) {
  return (
    <section className="space-y-2.5" data-testid={`bot-instructions-${botId}`}>
      <div className="flex min-h-7 items-center px-3 sm:px-4">
        <h2 className="text-base font-semibold text-foreground">{t("bots.instructions.title")}</h2>
      </div>
      <div className={SKILL_CARD_CLASS}>
        <div>
          <p className="px-3 pt-3 text-xs leading-normal text-muted-foreground sm:px-4">
            {t("bots.instructions.description")}
          </p>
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
