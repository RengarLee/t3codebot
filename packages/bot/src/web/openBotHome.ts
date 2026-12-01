import { useLayoutEffect, useRef, useState } from "react";

import { ensureBotHome, notifyBotsServerStateChanged } from "./apiClient.ts";

/** Opens a bot's Home thread, launching it on the server when it has none yet. */
export function useOpenBotHome(
  httpBaseUrl: string | null | undefined,
  onOpenThread: (threadId: string) => void,
) {
  const [openingBotId, setOpeningBotId] = useState<string | null>(null);
  const [failedBotId, setFailedBotId] = useState<string | null>(null);
  const pending = useRef<{ baseUrl: typeof httpBaseUrl; controller: AbortController } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the Home request when its environment leaves the screen
  useLayoutEffect(
    () => () => {
      const request = pending.current;
      if (request && request.baseUrl === httpBaseUrl) request.controller.abort();
    },
    [httpBaseUrl],
  );

  const openHome = async (botId: string, knownProjectId: string | null) => {
    if (pending.current !== null) return;
    const controller = new AbortController();
    pending.current = { baseUrl: httpBaseUrl, controller };
    setOpeningBotId(botId);
    setFailedBotId(null);
    try {
      const { home } = await ensureBotHome(botId, { httpBaseUrl }, controller.signal);
      if (controller.signal.aborted) return;
      if (home.homeThreadId === null) throw new Error("Home thread missing");
      // The sidebar hides bot sessions by project, so it must learn a newly created one.
      if (home.projectId !== knownProjectId) notifyBotsServerStateChanged();
      onOpenThread(home.homeThreadId);
    } catch {
      if (!controller.signal.aborted) setFailedBotId(botId);
    } finally {
      pending.current = null;
      setOpeningBotId(null);
    }
  };

  return { openHome, openingBotId, failedBotId };
}
