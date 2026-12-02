// @effect-diagnostics globalTimers:off - React store outside an Effect runtime; its retry timer ends with the last subscriber.
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { HttpClientError } from "effect/http";

import {
  MAIN_BOT_ID,
  isBotBackgroundThreadTitle,
  type BotSessionReceiptView,
  type BotSummary,
} from "../contracts.ts";
import { fetchBotList, fetchBotReceipts, subscribeBotsServerStateChanged } from "./apiClient.ts";

const EMPTY_BOTS: ReadonlyArray<BotSummary> = [];

interface BotListEntry {
  /** Null until the first answer, so callers can tell "no bots" from "not loaded yet". */
  bots: ReadonlyArray<BotSummary> | null;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  generation: number;
}

// One list per server so every bot surface shares a single request and refresh.
const entries = new Map<string, BotListEntry>();

const EMPTY_RECEIPTS: ReadonlyMap<string, BotSessionReceiptView> = new Map();
interface TicketSnapshot {
  receipts: ReadonlyMap<string, BotSessionReceiptView>;
  projects: ReadonlyMap<string, string> | null;
}
const emptySnapshot: TicketSnapshot = { receipts: EMPTY_RECEIPTS, projects: null };
const receiptEntries = new Map<
  string,
  {
    snapshot: TicketSnapshot;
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
      snapshot: emptySnapshot,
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
        const result = await fetchBotReceipts(httpBaseUrl, controller.signal);
        const receipts = "tickets" in result ? result.receipts : result;
        const tickets = "tickets" in result ? result.tickets : null;
        if (controller.signal.aborted) return;
        if (
          (tickets !== null &&
            (tickets.length !== current.snapshot.projects?.size ||
              tickets.some(
                (ticket) => current.snapshot.projects?.get(ticket.threadId) !== ticket.projectId,
              ))) ||
          receipts.length !== current.snapshot.receipts.size ||
          receipts.some(
            (receipt) =>
              current.snapshot.receipts.get(receipt.threadId)?.updatedAt !== receipt.updatedAt,
          )
        ) {
          current.snapshot = {
            receipts: new Map(receipts.map((receipt) => [receipt.threadId, receipt])),
            projects:
              tickets && new Map(tickets.map((ticket) => [ticket.threadId, ticket.projectId])),
          };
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

export function useBotTickets(httpBaseUrl: string | null | undefined, enabled: boolean) {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribeReceipts(httpBaseUrl, listener) : () => {}),
    [httpBaseUrl, enabled],
  );
  return useSyncExternalStore(subscribe, () =>
    enabled ? (receiptEntries.get(httpBaseUrl ?? "")?.snapshot ?? emptySnapshot) : emptySnapshot,
  );
}

export function useBotReceipts(httpBaseUrl: string | null | undefined, enabled: boolean) {
  return useBotTickets(httpBaseUrl, enabled).receipts;
}

function subscribeBotList(httpBaseUrl: string | null | undefined, listener: () => void) {
  const key = httpBaseUrl ?? "";
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = { bots: null, listeners: new Set(), stop: null, generation: 0 };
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
    const unsubscribe = subscribeBotsServerStateChanged(load);
    current.stop = () => {
      clearTimeout(retryTimer);
      unsubscribe();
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
  const bots = useBotListSnapshot(httpBaseUrl);
  return useMemo(() => bots?.filter((bot) => bot.id === MAIN_BOT_ID) ?? EMPTY_BOTS, [bots]);
}

/** While bot projects are unknown, upkeep threads are held back by title so they never flash. */
export function isThreadOutsideBotProjects(
  projectIds: ReadonlySet<string> | null,
  thread: { readonly title: string; readonly projectId: string },
): boolean {
  return projectIds === null
    ? !isBotBackgroundThreadTitle(thread.title)
    : !projectIds.has(thread.projectId);
}

/**
 * Project ids that belong to bots; their threads are bot sessions, reached from the Bots section.
 * Null until the bot list first loads.
 */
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
