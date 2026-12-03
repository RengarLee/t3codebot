// @effect-diagnostics globalTimers:off - React store outside an Effect runtime; its retry timer ends with the last subscriber.
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { HttpClientError } from "effect/http";

import {
  MAIN_BOT_ID,
  isBotBackgroundThreadTitle,
  type BotSessionReceiptView,
  type BotSummary,
} from "../contracts.ts";
import {
  fetchBotList,
  fetchBotReceipts,
  streamBotTickets,
  subscribeBotsServerStateChanged,
} from "./apiClient.ts";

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
interface TicketEntry {
  snapshot: TicketSnapshot;
  readonly listeners: Set<() => void>;
  live: number;
  stop: (() => void) | null;
}
const ticketEntries = new Map<string, TicketEntry>();

function watchTickets(httpBaseUrl: string | null | undefined, entry: TicketEntry) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const apply = (result: Awaited<ReturnType<typeof fetchBotReceipts>>) => {
    const receipts = "tickets" in result ? result.receipts : result;
    const tickets = "tickets" in result ? result.tickets : null;
    if (controller.signal.aborted) return;
    if (
      (tickets !== null &&
        (tickets.length !== entry.snapshot.projects?.size ||
          tickets.some(
            (ticket) => entry.snapshot.projects?.get(ticket.threadId) !== ticket.projectId,
          ))) ||
      receipts.length !== entry.snapshot.receipts.size ||
      receipts.some(
        (receipt) => entry.snapshot.receipts.get(receipt.threadId)?.updatedAt !== receipt.updatedAt,
      )
    ) {
      entry.snapshot = {
        receipts: new Map(receipts.map((receipt) => [receipt.threadId, receipt])),
        projects: tickets && new Map(tickets.map((ticket) => [ticket.threadId, ticket.projectId])),
      };
      for (const notify of entry.listeners) notify();
    }
  };
  const connect = async () => {
    const stream = await streamBotTickets(httpBaseUrl, controller.signal, apply).catch(
      () => "ended" as const,
    );
    if (stream === "unsupported" && !controller.signal.aborted) {
      const snapshot = await fetchBotReceipts(httpBaseUrl, controller.signal).catch(() => null);
      if (snapshot !== null) {
        apply(snapshot);
        return;
      }
    }
    if (!controller.signal.aborted) timer = setTimeout(connect, 5_000);
  };
  void connect();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

function subscribeTickets(
  httpBaseUrl: string | null | undefined,
  live: boolean,
  listener: () => void,
) {
  const key = httpBaseUrl ?? "";
  let entry = ticketEntries.get(key);
  if (entry === undefined) {
    entry = { snapshot: emptySnapshot, listeners: new Set(), live: 0, stop: null };
    ticketEntries.set(key, entry);
  }
  const current = entry;
  current.listeners.add(listener);
  if (live && current.live++ === 0) current.stop = watchTickets(httpBaseUrl, current);
  return () => {
    current.listeners.delete(listener);
    if (live && --current.live === 0) {
      current.stop?.();
      current.stop = null;
    }
    if (current.listeners.size === 0) ticketEntries.delete(key);
  };
}

/** Live readers keep the server's ticket stream open; the others see the last snapshot it sent. */
export function useBotTickets(httpBaseUrl: string | null | undefined, live: boolean) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeTickets(httpBaseUrl, live, listener),
    [httpBaseUrl, live],
  );
  return useSyncExternalStore(
    subscribe,
    () => ticketEntries.get(httpBaseUrl ?? "")?.snapshot ?? emptySnapshot,
  );
}

export function useBotReceipts(httpBaseUrl: string | null | undefined) {
  return useBotTickets(httpBaseUrl, false).receipts;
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
