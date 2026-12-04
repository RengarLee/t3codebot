import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { BotHostHomeDispatch, BotHostHomeRoutingSource } from "./host.ts";
import { readHomeTicketReply } from "./homeTicketReply.ts";

const ticket: BotHostHomeDispatch = {
  environmentId: "local",
  projectId: "another-project",
  senderThreadId: "home",
  threadId: "worker",
  link: "[Draft](t3-thread://v2/local/worker)",
  firstMessageId: "worker",
  firstMessageText: "[Bot session] Please draft a reply.",
  initialRunId: "initial",
  settledAt: "2026-12-03T12:00:00Z",
  snoozedUntil: null,
};
const answer: BotHostHomeRoutingSource = {
  messageId: "follow-up",
  text: "Please use the second option.",
  hasAttachments: false,
  isDirectUser: false,
  senderThreadId: "home",
  createdBy: "agent",
  creationSource: "mcp",
  notification: null,
  scheduledTaskId: null,
  restartContinuationOfRunId: null,
  sourceMessageId: null,
};
const reads = (worker = ticket, message = answer) => ({
  readHomeDispatch: (threadId: string) =>
    Effect.succeed(threadId === worker.threadId ? worker : null),
  readHomeRoutingSource: (threadId: string, messageId: string) =>
    Effect.succeed(
      threadId === worker.threadId && messageId === message.messageId ? message : null,
    ),
});

it.effect("confirms the exact follow-up received by an existing Home ticket", () =>
  Effect.gen(function* () {
    const sent = {
      threadId: "worker",
      messageId: "follow-up",
      runId: "next",
      status: "queued",
      delivery: "queued",
    };
    const call = {
      toolName: "mcp__t3-code__t3_thread_send",
      status: "completed" as const,
      input: { threadId: "worker", message: answer.text, environmentId: "local" },
      output: { structuredContent: sent },
    };
    expect(yield* readHomeTicketReply(reads(), "home", call)).toEqual({
      action: "send",
      link: ticket.link,
    });
    expect(
      yield* readHomeTicketReply(
        reads(ticket, { ...answer, senderThreadId: "somebody-else" }),
        "home",
        call,
      ),
    ).toBeNull();
    expect(
      yield* readHomeTicketReply(
        reads(ticket, { ...answer, text: "Different choice." }),
        "home",
        call,
      ),
    ).toBeNull();
    expect(
      yield* readHomeTicketReply(reads(), "home", {
        ...call,
        output: { structuredContent: { ...sent, messageId: "missing" } },
      }),
    ).toBeNull();
    expect(
      yield* readHomeTicketReply(reads(), "home", {
        ...call,
        input: { ...call.input, environmentId: "remote" },
      }),
    ).toBeNull();
  }),
);

it.effect("confirms a completed organizer action only in the requested ticket state", () =>
  Effect.gen(function* () {
    const call = {
      toolName: "mcp__t3-code__t3_thread_organize",
      status: "completed" as const,
      input: { threadId: "worker", action: "settle" },
      output: { structuredContent: { sequence: 228 } },
    };
    expect(yield* readHomeTicketReply(reads(), "home", call)).toEqual({
      action: "settle",
      link: ticket.link,
    });
    expect(
      yield* readHomeTicketReply(reads({ ...ticket, settledAt: null }), "home", call),
    ).toBeNull();
    expect(
      yield* readHomeTicketReply(reads({ ...ticket, senderThreadId: "other-home" }), "home", call),
    ).toBeNull();
    expect(
      yield* readHomeTicketReply(reads(), "home", {
        ...call,
        output: { structuredContent: { settlesWhenTurnEnds: true } },
      }),
    ).toBeNull();
    expect(yield* readHomeTicketReply(reads(), "home", { ...call, status: "failed" })).toBeNull();
    expect(
      yield* readHomeTicketReply(reads(), "home", {
        ...call,
        toolName: "mcp__t3-code__t3_thread_read",
      }),
    ).toBeNull();
    const snooze = {
      ...call,
      input: { threadId: "worker", action: "snooze", snoozedUntil: "2026-12-03T20:00:00+08:00" },
    };
    expect(
      yield* readHomeTicketReply(
        reads({ ...ticket, snoozedUntil: "2026-12-03T12:00:00Z" }),
        "home",
        snooze,
      ),
    ).toEqual({
      action: "snooze",
      link: ticket.link,
      snoozedUntil: "2026-12-03T12:00:00Z",
    });
    expect(yield* readHomeTicketReply(reads(), "home", snooze)).toBeNull();
  }),
);
