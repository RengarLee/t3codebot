// @effect-diagnostics globalTimers:off - React store outside an Effect runtime; its retry timer ends with the last subscriber.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { HttpClientError } from "effect/http";
import { isBotBackgroundThreadTitle, type BotSummary } from "../contracts.ts";
import { fetchBotList, subscribeBotsServerStateChanged } from "./apiClient.ts";

const EMPTY_BOTS: ReadonlyArray<BotSummary> = [];

interface BotListEntry {
  bots: ReadonlyArray<BotSummary> | null;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  reload: (() => void) | null;
  generation: number;
}

// One list per server so every bot surface shares a single request and refresh.
const entries = new Map<string, BotListEntry>();

function subscribeBotList(httpBaseUrl: string | null | undefined, listener: () => void) {
  const key = httpBaseUrl ?? "";
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = { bots: null, listeners: new Set(), stop: null, reload: null, generation: 0 };
    entries.set(key, entry);
  }
  const current = entry;
  current.listeners.add(listener);
  if (current.stop === null) {
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(retryTimer);
      const generation = ++current.generation;
      fetchBotList({ httpBaseUrl }).then(
        (result) => {
          if (generation !== current.generation) return;
          current.bots = result.bots;
          for (const notify of current.listeners) notify();
        },
        (error: unknown) => {
          if (generation !== current.generation) return;
          if (HttpClientError.isHttpClientError(error) && error.response?.status === 404) {
            current.bots = EMPTY_BOTS;
            for (const notify of current.listeners) notify();
            return;
          }
          // A server restart or reconnect drops the request; the sidebar filter needs the list back.
          retryTimer = setTimeout(load, 5_000);
        },
      );
    };
    load();
    current.reload = load;
    const unsubscribe = subscribeBotsServerStateChanged(load);
    current.stop = () => {
      clearTimeout(retryTimer);
      unsubscribe();
      current.reload = null;
    };
  }
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    current.stop?.();
    current.stop = null;
    current.generation++;
  };
}

function useBotListSnapshot(httpBaseUrl: string | null | undefined) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotList(httpBaseUrl, listener),
    [httpBaseUrl],
  );
  return useSyncExternalStore(subscribe, () => entries.get(httpBaseUrl ?? "")?.bots ?? null);
}

export function useBotList(httpBaseUrl: string | null | undefined): ReadonlyArray<BotSummary> {
  return useBotListSnapshot(httpBaseUrl) ?? EMPTY_BOTS;
}

export function isThreadOutsideBotProjects(
  projectIds: ReadonlySet<string> | null,
  thread: { readonly title: string; readonly projectId: string },
): boolean {
  return projectIds === null
    ? !isBotBackgroundThreadTitle(thread.title)
    : !projectIds.has(thread.projectId);
}

/** Project ids that belong to bots; their threads are bot sessions, reached from the Bots section. */
export function useBotProjectIds(httpBaseUrl: string | null | undefined) {
  const bots = useBotListSnapshot(httpBaseUrl);
  return useMemo(
    () =>
      bots === null
        ? null
        : new Set(bots.flatMap((bot) => (bot.projectId === null ? [] : [bot.projectId]))),
    [bots],
  );
}

/**
 * Bot creates sub-bots on the server, which the client is never told about. A thread in a project
 * this client has not seen before is the sign to read the bot list again.
 */
export function useReloadBotListOnNewProjects(
  httpBaseUrl: string | null | undefined,
  projectIds: ReadonlyArray<string>,
): void {
  const seen = useRef<ReadonlySet<string> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sub-bot projects are created server-side; a new project is the only signal this client gets.
  useEffect(() => {
    const previous = seen.current;
    seen.current = new Set(projectIds);
    if (previous !== null && projectIds.some((projectId) => !previous.has(projectId))) {
      entries.get(httpBaseUrl ?? "")?.reload?.();
    }
  }, [httpBaseUrl, projectIds]);
}
