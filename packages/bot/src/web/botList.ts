// @effect-diagnostics globalTimers:off - React store outside an Effect runtime; its retry timer ends with the last subscriber.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { BotSessionReceiptView, BotSummary } from "../contracts.ts";
import { fetchBotList, fetchBotReceipts, subscribeBotsServerStateChanged } from "./apiClient.ts";

const EMPTY_BOTS: ReadonlyArray<BotSummary> = [];

interface BotListEntry {
  bots: ReadonlyArray<BotSummary>;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  reload: (() => void) | null;
  generation: number;
}

// One list per server so every bot surface shares a single request and refresh.
const entries = new Map<string, BotListEntry>();

const EMPTY_RECEIPTS: ReadonlyMap<string, BotSessionReceiptView> = new Map();
const receiptEntries = new Map<
  string,
  {
    receipts: ReadonlyMap<string, BotSessionReceiptView>;
    listeners: Set<() => void>;
    stop: () => void;
  }
>();

function subscribeReceipts(httpBaseUrl: string | null | undefined, listener: () => void) {
  const key = httpBaseUrl ?? "";
  let entry = receiptEntries.get(key);
  if (entry === undefined) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = {
      receipts: EMPTY_RECEIPTS,
      listeners: new Set<() => void>(),
      stop: () => {
        controller.abort();
        clearTimeout(timer);
      },
    };
    entry = current;
    receiptEntries.set(key, current);
    const load = async () => {
      try {
        const receipts = await fetchBotReceipts(httpBaseUrl, controller.signal);
        if (controller.signal.aborted) return;
        if (
          receipts.length !== current.receipts.size ||
          receipts.some(
            (receipt) => current.receipts.get(receipt.threadId)?.updatedAt !== receipt.updatedAt,
          )
        ) {
          current.receipts = new Map(receipts.map((receipt) => [receipt.threadId, receipt]));
          for (const notify of current.listeners) notify();
        }
      } catch {
        // A disconnected environment is retried on the same cadence.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, 5_000);
      }
    };
    void load();
  }
  const current = entry;
  current.listeners.add(listener);
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    current.stop();
    receiptEntries.delete(key);
  };
}

export function useBotReceipts(httpBaseUrl: string | null | undefined, enabled: boolean) {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribeReceipts(httpBaseUrl, listener) : () => {}),
    [httpBaseUrl, enabled],
  );
  return useSyncExternalStore(subscribe, () =>
    enabled ? (receiptEntries.get(httpBaseUrl ?? "")?.receipts ?? EMPTY_RECEIPTS) : EMPTY_RECEIPTS,
  );
}

function subscribeBotList(httpBaseUrl: string | null | undefined, listener: () => void) {
  const key = httpBaseUrl ?? "";
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = { bots: EMPTY_BOTS, listeners: new Set(), stop: null, reload: null, generation: 0 };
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
        () => {
          // A server restart or reconnect drops the request; the sidebar filter needs the list back.
          if (generation === current.generation) retryTimer = setTimeout(load, 5_000);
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

export function useBotList(httpBaseUrl: string | null | undefined): ReadonlyArray<BotSummary> {
  const subscribe = useCallback(
    (listener: () => void) => subscribeBotList(httpBaseUrl, listener),
    [httpBaseUrl],
  );
  return useSyncExternalStore(subscribe, () => entries.get(httpBaseUrl ?? "")?.bots ?? EMPTY_BOTS);
}

/** Project ids that belong to bots; their threads are bot sessions, reached from the Bots section. */
export function useBotProjectIds(httpBaseUrl: string | null | undefined): ReadonlySet<string> {
  const bots = useBotList(httpBaseUrl);
  return useMemo(
    () => new Set(bots.flatMap((bot) => (bot.projectId === null ? [] : [bot.projectId]))),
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
