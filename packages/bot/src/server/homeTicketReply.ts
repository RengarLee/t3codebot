import {
  OrchestrationV2DispatchCommandResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpThreadSendResult,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { BotHostError, BotHostOrchestrationShape } from "./host.ts";

type ToolItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "toolName" | "status" | "input" | "output"
>;
type TicketReads = Pick<BotHostOrchestrationShape, "readHomeRoutingSource" | "readHomeDispatch">;

export type HomeTicketReply =
  | { readonly action: "send" | "settle" | "unsettle" | "unsnooze"; readonly link: string }
  | { readonly action: "snooze"; readonly link: string; readonly snoozedUntil: string };

const isTarget = Schema.is(
  Schema.Struct({ threadId: ThreadId, environmentId: OrchestratorMcpEnvironmentTarget }),
);
const isMessage = Schema.is(Schema.Struct({ message: Schema.String }));
const isOrganization = Schema.is(
  Schema.Struct({
    action: Schema.Literals(["settle", "unsettle", "snooze", "unsnooze"]),
    snoozedUntil: Schema.optional(Schema.String),
  }),
);
const successful = { isError: Schema.optional(Schema.Literal(false)) };
const isSendResult = Schema.is(
  Schema.Struct({ ...successful, structuredContent: OrchestratorMcpThreadSendResult }),
);
const isOrganizeResult = Schema.is(
  Schema.Struct({ ...successful, structuredContent: OrchestrationV2DispatchCommandResult }),
);

export const readHomeTicketReply = Effect.fn("bot.readHomeTicketReply")(function* (
  host: TicketReads,
  homeId: string,
  { toolName, status, input, output }: ToolItem,
): Effect.fn.Return<HomeTicketReply | null, BotHostError> {
  if (
    status !== "completed" ||
    !isTarget(input) ||
    input.threadId === homeId ||
    !host.readHomeDispatch
  )
    return null;
  if (
    toolName !== "mcp__t3-code__t3_thread_send" &&
    toolName !== "mcp__t3-code__t3_thread_organize"
  )
    return null;

  const ticket = yield* host.readHomeDispatch(input.threadId);
  if (
    !ticket ||
    ticket.senderThreadId !== homeId ||
    (input.environmentId !== undefined && input.environmentId !== ticket.environmentId)
  )
    return null;
  const { link } = ticket;
  if (toolName === "mcp__t3-code__t3_thread_send") {
    if (!host.readHomeRoutingSource || !isMessage(input) || !isSendResult(output)) return null;
    const sent = output.structuredContent;
    if (sent.threadId !== input.threadId || sent.messageId === ticket.firstMessageId) return null;
    const message = yield* host.readHomeRoutingSource(sent.threadId, sent.messageId);
    return message?.senderThreadId === homeId &&
      message.createdBy === "agent" &&
      message.creationSource === "mcp" &&
      message.text === input.message
      ? { action: "send", link }
      : null;
  }
  if (!isOrganization(input) || !isOrganizeResult(output)) return null;
  const { action } = input;
  switch (action) {
    case "settle":
      return ticket.settledAt !== null ? { action, link } : null;
    case "unsettle":
      return ticket.settledAt === null ? { action, link } : null;
    case "unsnooze":
      return ticket.snoozedUntil === null ? { action, link } : null;
    case "snooze":
      return input.snoozedUntil !== undefined &&
        ticket.snoozedUntil !== null &&
        Date.parse(input.snoozedUntil) === Date.parse(ticket.snoozedUntil)
        ? { action, link, snoozedUntil: ticket.snoozedUntil }
        : null;
  }
});
