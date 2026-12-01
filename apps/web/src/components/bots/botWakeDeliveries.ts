import { readBotWakeDeliveries } from "@t3tools/bot/contracts";
import type { RunId } from "@t3tools/contracts";

import type { WorkLogEntry } from "../../session-logic";

export function collectBotWakeDeliveries(
  byRun: Map<RunId, ReadonlyArray<string>>,
  entry: WorkLogEntry,
) {
  const item = entry.projectedItem?.item;
  if (!entry.runId || item?.type !== "notification") return;

  const ids = readBotWakeDeliveries(item.detail);
  if (ids.length === 0) return;
  const previous = byRun.get(entry.runId);
  byRun.set(entry.runId, previous ? [...new Set([...previous, ...ids])] : ids);
}
