import { BotMemoryTallyLine } from "@t3tools/bot/web/BotMemoryTallyLine";
import type { EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { getI18nSnapshot, subscribeI18n } from "../../i18n/runtime";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";

export function BotMemoryTally({
  environmentId,
  threadIds,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadIds: ReadonlyArray<string>;
}) {
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  return <BotMemoryTallyLine threadIds={threadIds} httpBaseUrl={httpBaseUrl} locale={locale} />;
}
