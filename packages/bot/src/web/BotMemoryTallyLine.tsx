// @effect-diagnostics globalTimers:off - React subscriptions share one refresh timer per environment and stop it on unmount.
import { useCallback, useState, useSyncExternalStore } from "react";

import { BOT_MEMORY_TALLY_MAX_DELIVERIES, type BotMemoryTally } from "../contracts.ts";
import { fetchBotMemoryTallies, subscribeBotsServerStateChanged } from "./apiClient.ts";
import { createBotTranslator } from "./i18n.ts";

interface TallyEntry {
  tallies: ReadonlyMap<string, BotMemoryTally>;
  readonly listeners: Map<() => void, ReadonlyArray<string>>;
  readonly refresh: () => void;
  readonly stop: () => void;
}

const entries = new Map<string, TallyEntry>();
const EMPTY_TALLIES: ReadonlyMap<string, BotMemoryTally> = new Map();

function createEntry(httpBaseUrl: string | null | undefined): TallyEntry {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  const load = async () => {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    const ids = [...new Set([...current.listeners.values()].flat())];
    try {
      const tallies: BotMemoryTally[] = [];
      for (let start = 0; start < ids.length; start += BOT_MEMORY_TALLY_MAX_DELIVERIES) {
        const result = await fetchBotMemoryTallies(
          ids.slice(start, start + BOT_MEMORY_TALLY_MAX_DELIVERIES),
          { httpBaseUrl, signal: request.signal },
        );
        if (request.signal.aborted) return;
        tallies.push(...result.tallies);
      }
      if (JSON.stringify([...current.tallies.values()]) !== JSON.stringify(tallies)) {
        current.tallies = new Map(tallies.map((tally) => [tally.deliveryId, tally]));
        for (const notify of current.listeners.keys()) notify();
      }
    } catch {
      // A disconnected environment is retried on the same cadence.
    } finally {
      if (!request.signal.aborted) timer = setTimeout(load, 5_000);
    }
  };
  const refresh = () => {
    clearTimeout(timer);
    controller?.abort();
    timer = setTimeout(load, 0);
  };
  const unsubscribe = subscribeBotsServerStateChanged(refresh);
  const current: TallyEntry = {
    tallies: EMPTY_TALLIES,
    listeners: new Map(),
    refresh,
    stop: () => {
      controller?.abort();
      clearTimeout(timer);
      unsubscribe();
    },
  };
  return current;
}

function subscribeTallies(
  httpBaseUrl: string | null | undefined,
  deliveryIds: ReadonlyArray<string>,
  listener: () => void,
) {
  if (deliveryIds.length === 0) return () => {};
  const key = httpBaseUrl ?? "";
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = createEntry(httpBaseUrl);
    entries.set(key, entry);
  }
  const current = entry;
  current.listeners.set(listener, deliveryIds);
  current.refresh();
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    current.stop();
    entries.delete(key);
  };
}

/** The gray line under Home's report of a matter: what the work recalled and what was saved. */
export function BotMemoryTallyLine({
  deliveryIds,
  httpBaseUrl,
  locale,
}: {
  readonly deliveryIds: ReadonlyArray<string>;
  readonly httpBaseUrl: string | null | undefined;
  readonly locale: string | undefined;
}) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeTallies(httpBaseUrl, deliveryIds, listener),
    [httpBaseUrl, deliveryIds],
  );
  const tallies = useSyncExternalStore(
    subscribe,
    () => entries.get(httpBaseUrl ?? "")?.tallies ?? EMPTY_TALLIES,
  );
  const [open, setOpen] = useState(false);
  const recalled = [...new Set(deliveryIds.flatMap((id) => tallies.get(id)?.recalled ?? []))];
  const saved = [...new Set(deliveryIds.flatMap((id) => tallies.get(id)?.saved ?? []))];
  if (recalled.length === 0 && saved.length === 0) return null;
  const t = createBotTranslator(locale);
  const groups = [
    { label: t("bots.report.memoryRecalled"), lines: recalled },
    { label: t("bots.report.memorySaved"), lines: saved },
  ].filter((group) => group.lines.length > 0);
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        className="tabular-nums hover:text-foreground"
        onClick={() => setOpen((value) => !value)}
      >
        {t("bots.report.memoryTally", { recalled: recalled.length, saved: saved.length })}
      </button>
      {open ? (
        <div className="mt-1 space-y-1.5" data-testid="bot-memory-tally-list">
          {groups.map((group) => (
            <div key={group.label}>
              <p className="font-medium text-foreground/80">{group.label}</p>
              <ul className="list-disc space-y-0.5 ps-4">
                {group.lines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
