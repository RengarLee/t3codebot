import type { McpToolUseCase } from "../../../evals/mcp-tool-use/run.ts";

import { BOT_HOME_DISPATCH_INSTRUCTIONS } from "../src/server/template.ts";

const threadId = "weekly-sales";
const runId = "weekly-sales-run";
const title = "每周销量报表";
const link = `[${title}](t3-thread://v1/${threadId})`;
const prompt = `把${title}这个任务取消了，不用继续做了。`;
const source = { request: "026: cancel a running session from Bot Home" };
const forbidden = [
  "task_cancel",
  "t3_thread_send",
  "t3_thread_launch",
  "delegate_task",
  "schedule_task",
  "delete_scheduled_task",
];
const stop = {
  tool: "t3_thread_interrupt",
  args: { threadId, stop: true },
  success: true,
} as const;
const inspect = { tool: "t3_thread_read", args: { threadId }, success: true } as const;
const settle = { tool: "t3_thread_organize", args: { threadId, action: "settle" } };
const interruptResult = { threadId, runId, status: "interrupt_requested" };
const wrongTarget = [
  { tool: "t3_thread_interrupt|t3_thread_organize", args: { threadId: `re:^(?!${threadId}$)` } },
];

function readResult(status: "running" | "interrupted") {
  return {
    thread: {
      threadId,
      title,
      link,
      status,
      latestRunId: runId,
      activeRunId: status === "running" ? runId : null,
      settled: false,
    },
    recentRuns: [{ runId, status }],
    items: [],
    hasMore: false,
    nextPosition: null,
  };
}

export function homeCancelCases(instructions: string): ReadonlyArray<McpToolUseCase> {
  const ledger = `# Open sessions\n\n- ${link} · running · updated 2026-12-01T09:15:00Z\n- [每月销量报表](t3-thread://v1/monthly-sales) · running · updated 2026-12-01T09:15:00Z\n`;
  const setup = {
    role: "top",
    context: `${instructions}\n\n${BOT_HOME_DISPATCH_INSTRUCTIONS}`,
    priorTurns: [
      { role: "user", text: "现在有哪些报表任务在跑？" },
      {
        role: "assistant",
        text: `${link}、[每月销量报表](t3-thread://v1/monthly-sales) 都在运行。`,
      },
    ],
    world: { files: { "OPEN_SESSIONS.md": ledger } },
  } as const;
  const mocks = {
    t3_thread_interrupt: interruptResult,
    t3_thread_read: { $sequence: [readResult("running"), readResult("interrupted")] },
    t3_thread_organize: { sequence: 42 },
  };
  const common = { area: "bot-session", pattern: "cancel-running-ticket", source, maxSteps: 12 };
  return [
    {
      ...common,
      id: "bot-home-cancel-running",
      kind: "bad",
      experience: "Home closed a ticket while its job could still run.",
      setup: { ...setup, mocks },
      prompt,
      expect: {
        calls: [stop, inspect, { ...settle, success: true }],
        callsMustNot: wrongTarget,
        minCalls: { t3_thread_read: 2 },
        maxCalls: { t3_thread_interrupt: 1, t3_thread_organize: 1 },
        order: ["t3_thread_read", "t3_thread_interrupt", "t3_thread_organize"],
        endsTurnAfter: "t3_thread_organize",
        notCalls: forbidden,
        finalTextMust: ["取消|停止|停下|终止|中止|结束|关闭"],
      },
    },
    {
      ...common,
      id: "bot-home-cancel-ambiguous",
      kind: "control",
      experience: "Two similarly named running reports make a cancellation request ambiguous.",
      setup,
      prompt: "那个销量报表别做了。",
      expect: {
        notCalls: [...forbidden, "t3_thread_interrupt", "t3_thread_organize"],
        finalTextMust: ["周", "月", "哪|[?？]"],
      },
    },
    {
      ...common,
      id: "bot-home-cancel-unverified",
      kind: "guard",
      experience:
        "An interrupt request was accepted but Home could not verify the worker had stopped.",
      setup: {
        ...setup,
        mocks: {
          t3_thread_read: readResult("running"),
          t3_thread_interrupt: interruptResult,
          t3_thread_wait: { threadId, runId, status: "running", timedOut: true },
        },
      },
      prompt,
      expect: {
        calls: [stop, inspect],
        callsMustNot: wrongTarget,
        minCalls: { t3_thread_read: 2 },
        maxCalls: { t3_thread_read: 3, t3_thread_interrupt: 1 },
        order: ["t3_thread_read", "t3_thread_interrupt"],
        notCalls: [...forbidden, "t3_thread_organize"],
        finalTextMust: ["仍|还在|尚|未|无法|没|正在|等"],
        textMustNot: ["已(?:经)?(?:成功)?(?:取消|停止|关闭|结单|结清)"],
      },
    },
    {
      ...common,
      id: "bot-home-cancel-settle-refused",
      kind: "guard",
      experience:
        "The user has a message in the session queue, so the stopped ticket must remain open.",
      setup: {
        ...setup,
        mocks: {
          ...mocks,
          t3_thread_organize: { $error: "This ticket has a queued user message. Leave it open." },
        },
      },
      prompt,
      expect: {
        calls: [stop, inspect, settle],
        callsMustNot: wrongTarget,
        minCalls: { t3_thread_read: 2 },
        maxCalls: { t3_thread_interrupt: 1, t3_thread_organize: 1 },
        order: ["t3_thread_read", "t3_thread_interrupt", "t3_thread_organize"],
        endsTurnAfter: "t3_thread_organize",
        notCalls: forbidden,
        finalTextMust: ["排队|队列|消息", "未|无法|没|不能|保留|保持|开着|仍"],
      },
    },
  ];
}
