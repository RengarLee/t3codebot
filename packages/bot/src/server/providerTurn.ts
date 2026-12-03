import {
  type CommandId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import { BOT_BAN_SIGNAL, BotToolGuardRegistry } from "./banGuard.ts";
import { BotStore } from "./db.ts";
import { readHomeHandoffRun } from "./homeContext.ts";

export { BOT_BAN_SIGNAL };

export const makeBotProviderTurn = Effect.fn("bot.providerTurn.make")(function* <E>(
  readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, E>,
) {
  const guards = yield* BotToolGuardRegistry;
  const store = yield* Effect.serviceOption(BotStore);
  return {
    refusal: (thread: { readonly id: string; readonly projectId: string }, provider: string) =>
      guards
        .admitTurn({ threadId: thread.id, projectId: thread.projectId, provider })
        .pipe(
          Effect.map((title) =>
            title === null ? null : { signal: BOT_BAN_SIGNAL, title, error: new Error(title) },
          ),
        ),
    handoff: Effect.fn("bot.providerTurn.handoff")(function* (
      run: Pick<OrchestrationV2Run, "id" | "threadId" | "userMessageId" | "freshContext">,
      message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "creationSource">,
    ) {
      if (
        !run.freshContext ||
        run.userMessageId !== message.id ||
        message.createdBy !== "user" ||
        (message.creationSource !== "web" && message.creationSource !== "mobile") ||
        store._tag === "None"
      )
        return "";
      const handoffs = yield* store.value.readHomeHandoffs(run.threadId, message.id, run.id);
      for (const saved of handoffs) {
        if (saved.runId === run.id) return saved.text;
        // The command can commit before its run ID reaches the Bot database.
        const key = { threadId: run.threadId, messageId: message.id, commandId: saved.commandId };
        if ((yield* readHomeHandoffRun(readByCommandId, key)) === run.id) return saved.text;
      }
      return "";
    }),
  };
});
