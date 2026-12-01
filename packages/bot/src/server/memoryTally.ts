import * as Effect from "effect/Effect";

import { botReceiptDeliveryId, type BotSessionReceipt } from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";

export const recordDeliveryMemory = Effect.fn("bot.recordDeliveryMemory")(function* (
  deps: BotHomeDeps,
  input: {
    readonly threadId: string;
    readonly runId: string;
    readonly homeThreadId: string;
    readonly receipt: BotSessionReceipt;
  },
) {
  const { threadId, runId, homeThreadId, receipt } = input;
  const afterOrdinal = yield* deps.store.lastDeliveryOrdinal(threadId);
  const context = yield* deps.orchestration
    .readDeliveryMemoryContext(threadId, runId, homeThreadId, afterOrdinal)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not resolve memory sources for bot delivery", {
          runId,
          error,
        }).pipe(Effect.as(null)),
      ),
    );
  const recalled = [
    ...new Set((receipt.memoriesRecalled ?? []).map((line) => line.trim()).filter(Boolean)),
  ];
  yield* deps.store.recordDeliveryMemory(threadId, botReceiptDeliveryId(runId), recalled, context);
});
