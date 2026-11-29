import type { BotMemoryTally } from "../contracts.ts";
import { translateBotMessage } from "./i18n.ts";

export function BotMemoryTallyLine({
  tally,
  locale,
}: {
  readonly tally: BotMemoryTally;
  readonly locale: string;
}) {
  return (
    <p className="mt-1 text-xs text-muted-foreground tabular-nums">
      {translateBotMessage(locale, "bots.report.memoryTally", {
        used: tally.used,
        kept: tally.kept,
      })}
    </p>
  );
}
