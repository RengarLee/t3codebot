import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { MAIN_BOT_ID } from "../contracts.ts";
import { openBotStore } from "./db.ts";
import { bareChoice, checkHomeChoice, readHomeChoiceMenu } from "./homeChoice.ts";
import type { BotHostHomeRoutingSource } from "./host.ts";

describe("bareChoice", () => {
  it.each([
    ["选第一个", 1],
    ["第一个", 1],
    ["那就选第二个吧。", 2],
    ["选项 A", "a"],
    ["方案二", 2],
    ["第11个", 11],
    ["选B", "b"],
    ["the first one", 1],
    ["I'll take the second option.", 2],
    ["Option A", "a"],
  ] as const)("recognizes %s", (text, value) => expect(bareChoice(text)).toBe(value));

  it.each([
    "工具选第二个，旅行去苏州",
    "旅行选第一个",
    "两个都选第一个",
    "选杭州",
    "结了吧",
    "收到",
    "要一个新任务",
    "第一个任务结了吧",
    "the first one for the trip",
    "[Trip](t3-thread://v1/trip) 第一个",
  ])("leaves %s to Home", (text) => expect(bareChoice(text)).toBeNull());
});

it.effect("binds the pending ticket menu to the original message and forwards its answer", () =>
  Effect.gen(function* () {
    const store = yield* openBotStore(":memory:");
    yield* store.upsertHome(MAIN_BOT_ID, { projectId: "bot", homeThreadId: "home" });
    const tickets = ["Tools", "Travel"].map((title) => ({
      threadId: title.toLowerCase(),
      title,
      runId: `run:${title}`,
      runStatus: "completed",
      requestedAt: null,
      updatedAt: "2026-12-03T12:00:00Z",
      snoozedUntil: null,
    }));
    for (const ticket of tickets) {
      yield* store.upsertSessionReceipt(
        MAIN_BOT_ID,
        ticket.threadId,
        { status: "needs_decision", outcome: "Choose A or B.", artifacts: [] },
        ticket.runId,
      );
    }
    const original: BotHostHomeRoutingSource = {
      messageId: "answer",
      text: "选第二个",
      hasAttachments: false,
      isDirectUser: true,
      senderThreadId: null,
      createdBy: "user",
      creationSource: "web",
      notification: null,
      scheduledTaskId: null,
      restartContinuationOfRunId: null,
      sourceMessageId: null,
    };
    let active = original;
    let clarification: { answer: string; question: string; askedAt: string } | null = null;
    const unused = () => Effect.die("unused");
    const deps = {
      store,
      stateDir: "",
      orchestration: {
        readHomeChoiceTurn: () => Effect.succeed({ ...active, clarification }),
        readOpenSessions: () => Effect.succeed(tickets),
        isThreadBusy: unused,
        readSessions: unused,
        ensureProject: unused,
        syncProjectFolders: unused,
        updateProjectTitle: unused,
        getThread: unused,
        launchThread: unused,
        sendMessage: unused,
        settleThread: unused,
        findSilentRuns: unused,
        interruptRun: unused,
        readRunResult: unused,
        readThreadMessages: unused,
        readDeliveryMemoryContext: unused,
        subscribeThreadEvents: () => Stream.empty,
      },
    };
    const menu = yield* readHomeChoiceMenu(deps, "home", original);
    expect(menu?.split("\n").slice(1)).toEqual([
      "1. [Tools](t3-thread://v1/tools)",
      "2. [Travel](t3-thread://v1/travel)",
    ]);
    for (const source of [
      { ...original, messageId: "another-row-with-identical-text" },
      { ...original, text: "选第二个并帮我写一份计划" },
      { ...original, hasAttachments: true },
      { ...original, isDirectUser: false },
    ]) {
      expect(yield* readHomeChoiceMenu(deps, "home", source)).toBeNull();
    }
    active = { ...original, messageId: "ticket", text: "第一个" };
    clarification = { answer: original.text, question: menu!, askedAt: "2099-01-01T00:00:00Z" };
    expect(yield* readHomeChoiceMenu(deps, "home", active)).toBeNull();
    const send = (threadId: string, message: string) =>
      checkHomeChoice(deps, "home", "mcp__t3-code__t3_thread_send", { threadId, message });
    expect(yield* send("tools", original.text)).toBeNull();
    expect(yield* send("travel", original.text)).not.toBeNull();
    expect(yield* send("tools", active.text)).not.toBeNull();
  }),
);
