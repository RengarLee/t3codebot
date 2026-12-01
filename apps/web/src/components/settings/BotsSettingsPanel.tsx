import { configureBotHttpFetch } from "@t3tools/bot/web/apiClient";
import { BotsSettingsView } from "@t3tools/bot/web/BotsSettingsView";
import { createBotTranslator } from "@t3tools/bot/web/i18n";
import { updateBotClientPreferences, useBotClientPreferences } from "@t3tools/bot/web/preferences";
import { ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";

import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { getI18nSnapshot, subscribeI18n } from "../../i18n/runtime";
import { readLocalApi } from "../../localApi";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { BotAddFolderDialog } from "../bots/BotAddFolderDialog";
import { fetchBotHttp } from "../bots/botHttpAuthorization";
import { Switch } from "../ui/switch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow } from "./settingsLayout";

// Both bot entry points load with the app, so the first bot request already carries a credential.
configureBotHttpFetch(fetchBotHttp);

export function BotsSettingsPanel() {
  const { locale } = useSyncExternalStore(subscribeI18n, getI18nSnapshot);
  const t = createBotTranslator(locale);
  const enabled = useBotClientPreferences((preferences) => preferences.botsBarEnabled);
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const navigate = useNavigate();

  if (environment === null || environmentId === null || !httpBaseUrl) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{t("bots.settings.connectEnvironment")}</p>
      </SettingsPageContainer>
    );
  }

  const canPickLocalFolder =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target));
  const pickFolder = canPickLocalFolder
    ? async () => (await readLocalApi()?.dialogs.pickFolder()) ?? null
    : undefined;

  const openThread = (threadId: string) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: ThreadId.make(threadId) },
    });
  };

  const title = t("bots.settings.showBar.title");
  return (
    <SettingsPageContainer className="gap-6">
      <BotsSettingsView
        key={environmentId}
        locale={locale}
        httpBaseUrl={httpBaseUrl}
        onOpenThread={openThread}
        sidebarToggleSlot={
          <SettingsRow
            id="bots-bar"
            title={title}
            devicePreference
            description={t("bots.settings.showBar.description")}
            control={
              <Switch
                checked={enabled}
                onCheckedChange={(checked) =>
                  updateBotClientPreferences({ botsBarEnabled: checked })
                }
                aria-label={title}
              />
            }
          />
        }
        renderAddFolderDialog={(dialogProps) => (
          <BotAddFolderDialog
            {...dialogProps}
            locale={locale}
            environmentId={environmentId}
            onPickFolder={pickFolder}
          />
        )}
      />
    </SettingsPageContainer>
  );
}
