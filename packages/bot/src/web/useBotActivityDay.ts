// @effect-diagnostics globalTimers:off - Unmounting the day cancels its debounce and HTTP request.
import { useCallback, useEffect, useRef, useState } from "react";
import { MAIN_BOT_ID, type BotActivityDayPage } from "../contracts.ts";
import { fetchBotActivityDay } from "./apiClient.ts";

export function useBotActivityDay(
  startAt: string,
  endAt: string,
  httpBaseUrl: string | null | undefined,
  revision: string,
) {
  const [page, setPage] = useState<BotActivityDayPage | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const request = useRef<AbortController | null>(null);
  const failedCursor = useRef<BotActivityDayPage["nextCursor"]>(null);
  const load = useCallback(
    async (cursor: BotActivityDayPage["nextCursor"]) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setStatus("loading");
      try {
        const result = await fetchBotActivityDay(
          { botId: MAIN_BOT_ID, startAt, endAt, ...(cursor ? { cursor } : {}) },
          { httpBaseUrl, signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPage((previous) => {
          if (cursor === null || previous === null) return result;
          const byId = new Map(previous.runs.map((run) => [run.runId, run]));
          for (const run of result.runs) byId.set(run.runId, run);
          return { runs: [...byId.values()], nextCursor: result.nextCursor };
        });
        setStatus("ready");
      } catch {
        if (controller.signal.aborted) return;
        failedCursor.current = cursor;
        setStatus("error");
      }
    },
    [startAt, endAt, httpBaseUrl],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replace the first server page on live activity changes or reconnection
  useEffect(() => {
    const timer = setTimeout(() => void load(null), 150);
    return () => {
      clearTimeout(timer);
      request.current?.abort();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The host revision invalidates the server page even when its date and endpoint stay the same.
  }, [load, revision]);
  return {
    page,
    status,
    loadMore: () => void load(page?.nextCursor ?? null),
    retry: () => void load(failedCursor.current),
  };
}
