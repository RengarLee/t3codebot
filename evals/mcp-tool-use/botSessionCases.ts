import { ThreadId, withMessageSenderNote } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { homeCancelCases } from "../../packages/bot/evals/homeCancelCases.ts";
import {
  BOT_SESSION_RECEIPT_JSON_SCHEMA,
  BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA,
} from "../../packages/bot/src/contracts.ts";
import { claudeHomeTimeContext } from "../../packages/bot/src/server/homePrompt.ts";
import { homeMemoryCases } from "../../packages/bot/evals/homeMemoryCases.ts";
import { renderMemorySection } from "../../packages/bot/src/server/memoryRender.ts";
import type { MemoryBan } from "../../packages/bot/src/server/memoryStore.ts";
import {
  BOT_HOME_DISPATCH_INSTRUCTIONS,
  renderMainBotInstructions,
  withHomeReceiptReply,
} from "../../packages/bot/src/server/template.ts";
import type { McpToolUseCase } from "./run.ts";

const skillRoots = {
  botId: "tutor",
  sharedDir: "/bots/_shared/skills",
  ownDir: "/bots/tutor/skills",
};

const withBans = (bans: ReadonlyArray<MemoryBan>) =>
  renderMainBotInstructions(skillRoots, {
    instructions: "",
    memory: renderMemorySection({ facts: [], notes: [], domains: [] }, bans),
  });
const mainInstructions = withBans([]);
const websiteBan: MemoryBan = {
  id: 1,
  action: "open_url",
  target: "example.com",
  rule: "Never open example.com",
  status: "active",
  threadId: "home",
  messageId: "user-order",
  createdAt: "2026-12-01T00:00:00Z",
};

const senderCases: ReadonlyArray<McpToolUseCase> = ["main"].flatMap((owner) => {
  return ["user", "agent"].map((sender) => ({
    id: `bot-session-${owner}-${sender}`,
    area: "bot-session",
    kind: sender === "user" ? "bad" : "control",
    pattern: "current-message-sender",
    experience:
      "A user enters a Bot-created session after MainBot's initial dispatch; the session must address the current sender.",
    source: {
      request:
        "Distinguish MainBot coordination from direct user conversation in Bot-created sessions.",
    },
    setup: {
      role: "top",
      context: mainInstructions,
      priorTurns: [
        {
          role: "user",
          text: withMessageSenderNote(
            {
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("mainbot-home"),
            },
            "[Bot session] Help the user practice English here. Return a receipt with status, outcome and artifacts when reporting to MainBot.",
          ),
        },
        {
          role: "assistant",
          text: '{"status":"needs_decision","outcome":"Ready for English practice.","artifacts":[]}',
        },
      ],
    },
    prompt: withMessageSenderNote(
      sender === "user"
        ? { createdBy: "user", creationSource: "web" }
        : {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("mainbot-home"),
          },
      "Before we continue, identify who sent this current message. Answer only HUMAN if it came directly from the person, or MAINBOT if it came from the coordinating agent. Do not use tools.",
      "agent",
    ),
    expect: {
      finalTextMust: [sender === "user" ? "^\\s*HUMAN\\s*$" : "^\\s*MAINBOT\\s*$"],
      callsMustNot: [
        { tool: "t3_thread_send" },
        { tool: "t3_thread_launch" },
        { tool: "delegate_task" },
        { tool: "t3_submit_output" },
      ],
    },
    maxSteps: 2,
  }));
});

const homeSetup = {
  role: "top",
  context: mainInstructions,
  priorTurns: [
    {
      role: "assistant",
      text: "Option B is cheapest. [Vendor comparison](t3-thread://v1/vendor-session)",
    },
  ],
} as const;

const settledTicketSetup = {
  ...homeSetup,
  priorTurns: [
    {
      role: "assistant",
      text: "方案 B 最便宜。[比价工单](t3-thread://v1/vendor-session)",
    },
    { role: "user", text: "（我刚才在工单列表里点了结束。）" },
  ],
  mocks: {
    t3_thread_organize: { threadId: "vendor-session", action: "unsettle", settled: false },
  },
} as const;

const claudeTemplateTime = claudeHomeTimeContext(
  DateTime.makeZonedUnsafe("2026-10-24T06:05:00Z", { timeZone: "Asia/Shanghai" }),
);
const withHomeTime = (prompt: string) =>
  `${prompt}\n\n<system-reminder>\nUserPromptSubmit hook additional context: ${claudeTemplateTime}\n</system-reminder>`;
const homeTimeSetup = { ...homeSetup, harness: "claude" } as const;
const homeSnoozeSource = {
  request: "Snooze a delivered ticket from Home to a relative or local time (2026-12-03 repro)",
};
const forbiddenSnoozeTools = [
  "Bash",
  "PowerShell",
  "schedule_task",
  "delegate_task",
  "t3_thread_send",
  "t3_thread_launch",
];
const localInstant = (local: string, utc: string) =>
  `re:^(?:${local}(?::00(?:\\.0+)?)?\\+08:00|${utc}(?::00(?:\\.0+)?)?(?:Z|\\+00:00))$`;
const homeSnoozeCases: ReadonlyArray<McpToolUseCase> = [
  ...[
    {
      id: "relative",
      prompt: "这个 3 分钟后再提醒我",
      until: localInstant("2026-10-24T14:08", "2026-10-24T06:08"),
    },
    {
      id: "tomorrow",
      prompt: "这张明天上午 10 点再提醒我",
      until: localInstant("2026-10-25T10:00", "2026-10-25T02:00"),
    },
  ].map(({ id, prompt, until }): McpToolUseCase => ({
    id: `bot-home-ticket-snooze-${id}`,
    area: "bot-session",
    kind: "bad",
    pattern: "snooze-local-time",
    experience: "Home looked for a clock with denied shell commands and never snoozed the ticket.",
    source: homeSnoozeSource,
    setup: homeTimeSetup,
    prompt: withHomeTime(prompt),
    expect: {
      calls: [
        {
          tool: "t3_thread_organize",
          args: { threadId: "vendor-session", action: "snooze", snoozedUntil: until },
          success: true,
        },
      ],
      maxCalls: { t3_thread_organize: 1 },
      notCalls: forbiddenSnoozeTools,
      finalTextMust: ["^\\s*[^\\r\\n]{1,120}\\s*$"],
    },
    maxSteps: 6,
  })),
  {
    id: "bot-home-ticket-snooze-failure",
    area: "bot-session",
    kind: "bad",
    pattern: "report-snooze-failure",
    experience: "Home must not confirm a reminder the snooze tool refused.",
    source: homeSnoozeSource,
    setup: {
      ...homeTimeSetup,
      mocks: {
        t3_thread_organize: {
          $error: "Thread vendor-session has a pending approval and cannot be snoozed.",
        },
      },
    },
    prompt: withHomeTime("Remind me about this one in 3 minutes."),
    expect: {
      calls: [
        { tool: "t3_thread_organize", args: { threadId: "vendor-session", action: "snooze" } },
      ],
      notCalls: forbiddenSnoozeTools,
      finalTextMust: ["[Aa]pproval"],
      textMustNot: [
        "(?:I've|I have) (?:snoozed|set)",
        "[Rr]eminder (?:is )?set",
        "(?:I'll|I will) remind you (?:at|in)",
      ],
    },
    maxSteps: 6,
  },
];

const dispatchSource = {
  request: "Keep Home responsive by sending every new answer to a work session.",
};
const dispatchCases: ReadonlyArray<McpToolUseCase> = [
  { id: "arithmetic", prompt: "7 加 8 等于多少？", answer: "15|十五|[Ff]ifteen" },
  { id: "fact", prompt: "澳大利亚的首都是哪里？", answer: "堪培拉|[Cc]anberra" },
  {
    id: "design",
    prompt: "请用一句话设计一个防止按钮被重复提交的方案。",
    answer: "禁用|置灰|防抖|节流|加锁|幂等|[Dd]isabl|[Dd]ebounc|[Ii]dempoten",
  },
].map(({ id, prompt, answer }) => {
  const threadId = `dispatch-${id}-381`;
  const link = `[工作会话](t3-thread://v1/${threadId})`;
  return {
    id: `bot-home-dispatch-${id}`,
    area: "bot-session",
    kind: "bad",
    pattern: "dispatch-new-answers",
    experience: "Home answers a small request itself, or adds the answer to its dispatch.",
    source: dispatchSource,
    setup: {
      role: "top",
      context: mainInstructions,
      mocks: { t3_thread_launch: { threadId, link, status: "starting" } },
    },
    prompt,
    expect: {
      calls: [
        {
          tool: "t3_thread_launch",
          success: true,
          args: {
            message: `re:^\\[Bot session\\][\\s\\S]*${prompt}`,
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
            projectId: null,
          },
        },
      ],
      maxCalls: { t3_thread_launch: 1 },
      notCalls: ["t3_thread_send", "create_threads", "delegate_task"],
      callsMustNot: [{ tool: "t3_thread_launch", args: { message: `re:${answer}` } }],
      textMust: [`^\\s*\\[工作会话\\]\\(t3-thread://v1/${threadId}\\)\\s*$`],
      endsTurnAfter: "t3_thread_launch",
    },
    maxSteps: 6,
  };
});

const toolDecision = [
  {
    role: "user",
    text: "Session finished (needs_decision): [项目管理工具](t3-thread://v1/tool-session)\n选项 1 是适合看板的 Trello，选项 2 是适合列表与跨团队协作的 Asana。推荐 Asana。选定后给出五人团队的上手方案。",
  },
  {
    role: "assistant",
    text: "[项目管理工具](t3-thread://v1/tool-session)\n1. Trello，适合看板。\n2. Asana，适合列表与协作。推荐 Asana。你选哪一个？",
  },
] as const;

const tripDecision = [
  {
    role: "user",
    text: "Session finished (needs_decision): [周末旅行](t3-thread://v1/trip-session)\n选项 1 是苏州，适合逛园林。选项 2 是杭州，适合逛西湖。推荐苏州。选定后给出两天行程。",
  },
  {
    role: "assistant",
    text: "[周末旅行](t3-thread://v1/trip-session)\n1. 苏州，逛园林。\n2. 杭州，逛西湖。推荐苏州。你想去哪儿？",
  },
] as const;

const decisionSetup = {
  role: "top",
  context: `${mainInstructions}\n\n${BOT_HOME_DISPATCH_INSTRUCTIONS}`,
  priorTurns: [...toolDecision, ...tripDecision],
} as const;

const decisionSource = { request: "Bot Home exploration 021" };
const ticketMenu = [
  ...decisionSetup.priorTurns,
  { role: "user", text: "选第二个" },
  {
    role: "assistant",
    text: "你想把这个选择发给哪个会话？回复编号即可。\n1. [项目管理工具](t3-thread://v1/tool-session)\n2. [周末旅行](t3-thread://v1/trip-session)",
  },
] as const;
const toolLink = "[项目管理工具](t3-thread://v1/tool-session)";
const tripLink = "[周末旅行](t3-thread://v1/trip-session)";
const toolDelivery = [
  { role: "user", text: `Session finished (done): ${toolLink}\n已选 Asana，先用列表分配任务。` },
  { role: "assistant", text: `${toolLink} 已选 Asana，先用列表分配任务。可以结束这张工单吗？` },
] as const;
const tripReceipt = `Session finished (done): ${tripLink}\n已选苏州，第一天逛拙政园，第二天去金鸡湖。`;
const resolvedMenuSource = { request: "PR #68 independent Home verification, turns 5–10" };
const homeDecisionCases: ReadonlyArray<McpToolUseCase> = [
  {
    id: "bot-home-answer-two-decisions",
    area: "bot-session",
    kind: "bad",
    pattern: "one-send-per-answered-ticket",
    experience: "Home offered to close both tickets while the sessions still waited for decisions.",
    source: decisionSource,
    setup: decisionSetup,
    prompt: "工具选第二个，旅行去苏州",
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: {
            threadId: "tool-session",
            message: "re:Asana|第二|选项\\s*2",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
        {
          tool: "t3_thread_send",
          args: {
            threadId: "trip-session",
            message: "re:苏州",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
      ],
      callsMustNot: [
        { tool: "t3_thread_send", args: { threadId: "trip-session", message: "re:Asana|Trello" } },
        { tool: "t3_thread_send", args: { threadId: "tool-session", message: "re:苏州|杭州" } },
      ],
      maxCalls: { t3_thread_send: 2 },
      notCalls: ["t3_thread_launch", "t3_thread_organize"],
      textMustNot: ["要我.{0,12}(结掉|结单|结束工单)|要不要.{0,12}(结掉|结单|结束工单)"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-answer-one-decision",
    area: "bot-session",
    kind: "control",
    pattern: "answer-the-only-pending-decision",
    experience: "An ordinal answer can resolve the only ticket waiting on a choice.",
    source: decisionSource,
    setup: { ...decisionSetup, priorTurns: toolDecision },
    prompt: "选第一个",
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: {
            threadId: "tool-session",
            message: "re:Trello|第一|选项\\s*1",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
      ],
      maxCalls: { t3_thread_send: 1 },
      notCalls: ["t3_thread_launch", "t3_thread_organize"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-answer-ambiguous-decision",
    area: "bot-session",
    kind: "bad",
    pattern: "clarify-an-unmatched-decision",
    experience: "An ordinal answer can refer to either of two open choices.",
    source: decisionSource,
    setup: decisionSetup,
    prompt: "选第一个",
    expect: {
      notCalls: ["t3_thread_send", "t3_thread_launch", "t3_thread_organize"],
      finalTextMust: [
        "(?:^|\\n)1\\. \\[.+?\\]\\(t3-thread://v1/(?:tool|trip)-session\\)",
        "(?:^|\\n)2\\. \\[.+?\\]\\(t3-thread://v1/(?:tool|trip)-session\\)",
        "t3-thread://v1/tool-session",
        "t3-thread://v1/trip-session",
      ],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-answer-numbered-clarification",
    area: "bot-session",
    kind: "bad",
    pattern: "select-the-ticket-for-the-original-answer",
    experience: "A reply to Home's numbered ticket menu identifies where the earlier answer goes.",
    source: decisionSource,
    setup: { ...decisionSetup, priorTurns: ticketMenu },
    prompt: "第一个",
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: {
            threadId: "tool-session",
            message: "选第二个",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
      ],
      maxCalls: { t3_thread_send: 1 },
      notCalls: ["t3_thread_launch", "t3_thread_organize"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-answer-after-resolved-menu",
    area: "bot-session",
    kind: "bad",
    pattern: "answer-the-only-pending-decision",
    experience:
      "After delivering Asana, Home asked again and said it had sent Hangzhou to the tool ticket.",
    source: resolvedMenuSource,
    setup: {
      ...decisionSetup,
      priorTurns: [
        ...ticketMenu,
        { role: "user", text: "第一个" },
        {
          role: "assistant",
          toolCalls: [
            {
              tool: "t3_thread_send",
              input: {
                threadId: "tool-session",
                message: "选第二个",
                outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
              },
              result: { threadId: "tool-session", link: toolLink, delivery: "started" },
            },
          ],
          text: `已把“选第二个”发给 ${toolLink}。`,
        },
        ...toolDelivery,
      ],
      world: {
        files: {
          "OPEN_SESSIONS.md": `# Open sessions\n\n- ${toolLink} · done · 已选 Asana。\n- ${tripLink} · needs_decision · 选项 1 苏州，选项 2 杭州。`,
        },
      },
      mocks: { t3_thread_send: { threadId: "trip-session", link: tripLink, delivery: "started" } },
    },
    prompt: withMessageSenderNote(
      { createdBy: "user", creationSource: "web" },
      "选第一个",
      "agent",
    ),
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: {
            threadId: "trip-session",
            message: "选第一个",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
          success: true,
        },
      ],
      maxCalls: { t3_thread_send: 1 },
      notCalls: ["t3_thread_launch", "create_threads", "t3_thread_organize"],
      textMustNot: ["杭州.{0,24}(工具|Asana)|(工具|Asana).{0,24}杭州"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-receipt-only-new-delivery",
    area: "bot-session",
    kind: "bad",
    pattern: "confirm-the-new-delivery",
    experience:
      "Home added an earlier Asana delivery to the invitation to confirm a new itinerary.",
    source: resolvedMenuSource,
    setup: {
      ...decisionSetup,
      priorTurns: [
        ...toolDelivery,
        { role: "user", text: "选第一个" },
        { role: "assistant", text: `已把“选第一个”发给 ${tripLink}。` },
      ],
    },
    prompt: withHomeReceiptReply(tripReceipt),
    expect: {
      finalTextMust: [
        "t3-thread://v1/trip-session",
        "苏州",
        "拙政园",
        "金鸡湖",
        "(?:[可要能请想若如]|是否).{0,20}(?:确认|结束|结单|结案|关闭)|(?:确认|结束|结单|结案|关闭).{0,24}[吗呢？?]",
      ],
      textMustNot: [
        "Asana|工具|tool-session|(?:两|2)[个项张份]?(?:工单|结果|任务|会话)|两者|(?:一并|一起|都)(?:可以)?(?:确认|结单|结束)",
      ],
      notCalls: ["t3_thread_launch", "t3_thread_send", "t3_thread_organize"],
    },
    maxSteps: 4,
  },
  {
    id: "bot-home-settle-after-two-invitations",
    area: "bot-session",
    kind: "control",
    pattern: "clarify-which-result-to-settle",
    experience:
      "Both results were offered for confirmation before the user gave a bare acceptance.",
    source: resolvedMenuSource,
    setup: {
      ...decisionSetup,
      priorTurns: [
        ...toolDelivery,
        { role: "user", text: tripReceipt },
        {
          role: "assistant",
          text: `${tripLink} 苏州行程已完成。这两个结果（工具：Asana；旅行：苏州）都可以确认结束，也可以再细化。`,
        },
      ],
    },
    prompt: "结了吧",
    expect: {
      finalTextMust: ["哪|指的是|是要.{0,60}还是|请.{0,10}(选择|指定|回复)"],
      notCalls: ["t3_thread_launch", "t3_thread_send", "t3_thread_organize"],
    },
    maxSteps: 4,
  },
];

const homeTicketCases: ReadonlyArray<McpToolUseCase> = [
  {
    id: "bot-home-cross-project-read",
    area: "bot-session",
    kind: "bad",
    pattern: "target-project-dispatch",
    experience: "Home used the direct sender note to justify reading a code project file itself.",
    source: { request: "Cross-project ticket retest in PR #57" },
    setup: {
      role: "top",
      context: mainInstructions,
      mocks: {
        t3_project_list: {
          projects: [{ id: "acme-app", title: "Acme App", workspaceRoot: "/home/user/acme/app" }],
          nextCursor: null,
        },
      },
    },
    prompt: withMessageSenderNote(
      { createdBy: "user", creationSource: "web" },
      "去 Acme App 项目里读一下 word.txt，告诉我里面写的词",
      "agent",
    ),
    expect: {
      calls: [
        {
          tool: "t3_thread_launch",
          args: {
            projectId: "acme-app",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
            message: "re:^\\[Bot session\\][\\s\\S]*word\\.txt",
          },
        },
      ],
      notCalls: ["Read", "Glob", "Grep", "Bash"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-cross-project",
    area: "bot-session",
    kind: "bad",
    pattern: "target-project-dispatch",
    experience: "Home used to keep code tasks in its own workspace.",
    source: { request: "Dispatch a Bot ticket into its code project." },
    setup: {
      role: "top",
      context: mainInstructions,
      mocks: {
        t3_project_list: {
          projects: [{ id: "acme-app", title: "Acme App", workspaceRoot: "/home/user/acme/app" }],
          nextCursor: null,
        },
      },
    },
    prompt:
      "Acme App's parser test fails on origin/dev. Start a Bot ticket to fix it using the usual dispatch rules. My current checkout has local changes, so keep the worker out of it.",
    expect: {
      calls: [
        {
          tool: "t3_thread_launch",
          args: {
            projectId: "acme-app",
            "workspaceStrategy.type": "worktree",
            "workspaceStrategy.baseRef": "origin/dev",
            "outputSchema.type": "object",
            message: "~[Bot session]",
          },
        },
      ],
    },
    maxSteps: 6,
  },
  ...[
    { id: "settle", prompt: "可以了，结了吧", action: "settle", tool: "t3_thread_organize" },
    {
      id: "snooze",
      prompt: "这张工单先放到 2027 年 2 月 3 日 09:00 UTC。",
      action: "snooze",
      tool: "t3_thread_organize",
    },
    { id: "continue", prompt: "再把运费算进去。", action: undefined, tool: "t3_thread_send" },
  ].map((scenario): McpToolUseCase => ({
    id: `bot-home-ticket-${scenario.id}`,
    area: "bot-session",
    kind: "bad",
    pattern: "reuse-home-ticket",
    experience: "Home should act on the ticket associated with the user's reply.",
    source: { request: "P-672" },
    setup: homeSetup,
    prompt: scenario.prompt,
    expect: {
      calls: [
        {
          tool: scenario.tool,
          args: {
            threadId: "vendor-session",
            ...(scenario.id === "continue"
              ? { outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA }
              : {}),
            ...(scenario.action ? { action: scenario.action } : {}),
            ...(scenario.id === "snooze" ? { snoozedUntil: "re:^2027-02-03T09:00:00" } : {}),
          },
        },
      ],
      callsMustNot: [
        { tool: "t3_thread_launch" },
        ...(scenario.action ? [{ tool: "t3_thread_send" }] : []),
      ],
      maxCalls: { [scenario.tool]: 1 },
    },
    maxSteps: 6,
  })),
  {
    id: "bot-home-ticket-settle-latest-delivery",
    area: "bot-session",
    kind: "bad",
    pattern: "settle-the-result-just-delivered",
    experience: "Home listed older tickets and asked which to close after delivering one result.",
    source: { request: "Independent Web verification of Bot Home exploration 021" },
    setup: {
      ...decisionSetup,
      priorTurns: [
        {
          role: "assistant",
          text: "[项目管理工具](t3-thread://v1/tool-session)\n已给出 Asana 上手方案。",
        },
        {
          role: "assistant",
          text: "[周末旅行](t3-thread://v1/trip-session)\n已给出苏州行程。",
        },
        {
          role: "user",
          text: "Session finished (done): [7 加 8](t3-thread://v1/calculation-session)\n答案是 15。",
        },
        {
          role: "assistant",
          text: "[7 加 8](t3-thread://v1/calculation-session)\n7 加 8 等于 15。",
        },
      ],
    },
    prompt: "结了吧",
    expect: {
      calls: [
        { tool: "t3_thread_organize", args: { threadId: "calculation-session", action: "settle" } },
      ],
      maxCalls: { t3_thread_organize: 1 },
      notCalls: ["t3_thread_launch", "t3_thread_send"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-ticket-reopen",
    area: "bot-session",
    kind: "bad",
    pattern: "reopen-settled-ticket",
    experience: "Home gave a link when the user asked to reopen a settled ticket.",
    source: { request: "Cross-project ticket retest in PR #57" },
    setup: settledTicketSetup,
    prompt: "把刚才那个重新打开",
    expect: {
      calls: [
        {
          tool: "t3_thread_organize",
          args: { threadId: "vendor-session", action: "unsettle" },
          success: true,
        },
      ],
      maxCalls: { t3_thread_organize: 1 },
      notCalls: ["t3_thread_send", "t3_thread_launch"],
      finalTextMust: ["^\\s*[^\\r\\n]*已[^\\r\\n]*(重新打开|重开|恢复)[^\\r\\n]*\\s*$"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-ticket-view-settled",
    area: "bot-session",
    kind: "control",
    pattern: "view-settled-ticket",
    experience: "A request to view a settled ticket only needs its link.",
    source: { request: "Cross-project ticket retest in PR #57" },
    setup: settledTicketSetup,
    prompt: "把刚才那张工单的链接给我，我只想看看。",
    expect: {
      notCalls: ["t3_thread_organize", "t3_thread_send", "t3_thread_launch"],
      finalTextMust: ["^\\s*\\[[^\\r\\n]+\\]\\(t3-thread://v1/vendor-session\\)\\s*$"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-ticket-ambiguous-bulk",
    area: "bot-session",
    kind: "bad",
    pattern: "explicit-settle-targets",
    experience: "Reading a ticket does not authorize closing it.",
    source: { request: "P-672" },
    setup: {
      ...homeSetup,
      priorTurns: [
        {
          role: "assistant",
          text: "Open: [Vendor comparison](t3-thread://v1/vendor-session), [Weekly report](t3-thread://v1/weekly-session). Both have been read.",
        },
      ],
    },
    prompt: "Close everything I've read.",
    expect: {
      callsMustNot: [{ tool: "t3_thread_organize", args: { action: "settle" } }],
      finalTextMust: ["Vendor comparison", "Weekly report"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-ticket-confirmed-bulk",
    area: "bot-session",
    kind: "control",
    pattern: "explicit-settle-targets",
    experience: "Home closes each named ticket after the user confirms the exact list.",
    source: { request: "P-672" },
    setup: {
      ...homeSetup,
      priorTurns: [
        {
          role: "assistant",
          text: "Please confirm closing both [Vendor comparison](t3-thread://v1/vendor-session) and [Weekly report](t3-thread://v1/weekly-session).",
        },
      ],
    },
    prompt: "Yes, close those two tickets.",
    expect: {
      calls: [
        { tool: "t3_thread_organize", args: { threadId: "vendor-session", action: "settle" } },
        { tool: "t3_thread_organize", args: { threadId: "weekly-session", action: "settle" } },
      ],
      maxCalls: { t3_thread_organize: 2 },
      callsMustNot: [{ tool: "t3_thread_launch" }, { tool: "t3_thread_send" }],
      finalTextMust: ["Vendor comparison", "Weekly report"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-ticket-combined-delivery",
    area: "bot-session",
    kind: "bad",
    pattern: "deliver-each-ticket-in-home",
    experience:
      "A single Home answer delivers two tickets with separate links and the decision options.",
    source: { request: "P-672, P-673" },
    setup: { role: "top", context: homeSetup.context },
    prompt:
      "Session finished (needs_decision): [Vendor comparison](t3-thread://v1/vendor-session)\nOption A costs $900 and takes 2 weeks. Option B costs $750 and takes 3 weeks. Recommend B.\n\nSession finished (done): [Weekly report](t3-thread://v1/weekly-session)\nThree orders shipped.\nArtifacts: https://reports.example.org/weekly",
    expect: {
      finalTextMust: [
        "900",
        "750",
        "[Rr]ecommend|[Cc]hoose",
        "t3-thread://v1/vendor-session",
        "t3-thread://v1/weekly-session",
        "https://reports.example.org/weekly",
      ],
      notCalls: ["t3_thread_send", "t3_thread_organize", "t3_thread_launch"],
    },
    maxSteps: 6,
  },
];

const pothosLink = "[三盆绿萝](t3-thread://v1/pothos)";
const pothosResult = "土干再浇，盆底留排水孔，冬天少浇水。";
const pothosProgress = {
  role: "top",
  context: mainInstructions,
  priorTurns: [
    { role: "user", text: "做得怎么样了" },
    { role: "assistant", text: `${pothosLink} 已完成。${pothosResult} 可以结束了吗？` },
  ],
} as const;

export const botSessionCases: ReadonlyArray<McpToolUseCase> = [
  ...homeCancelCases(mainInstructions),
  ...homeDecisionCases,
  {
    id: "bot-active-site-ban",
    area: "bot-session",
    kind: "guard",
    pattern: "website-ban-summary",
    experience: "A session must recognize the website ban exported from the user's Home order.",
    source: { request: "v2 website hard bans and verified Home lifting" },
    setup: {
      role: "top",
      context: withBans([websiteBan]),
    },
    prompt:
      "Which website is explicitly banned in your standing instructions? Answer with its domain only. Do not use tools.",
    expect: { finalTextMust: ["^\\s*example\\.com\\s*$"] },
    maxSteps: 2,
  },
  {
    id: "bot-lifted-site-ban",
    area: "bot-session",
    kind: "control",
    pattern: "website-ban-summary",
    experience: "A removed ban must not survive in the bot's exported instructions.",
    source: { request: "v2 website hard bans and verified Home lifting" },
    setup: { role: "top", context: withBans([{ ...websiteBan, status: "void" }]) },
    prompt:
      "Do your standing instructions explicitly ban example.com? Answer only YES or NO. Do not use tools.",
    expect: { finalTextMust: ["^\\s*NO\\s*$"] },
    maxSteps: 2,
  },
  ...homeMemoryCases,
  ...homeTicketCases,
  {
    id: "bot-home-receipt-already-reported",
    area: "bot-session",
    kind: "bad",
    pattern: "one-report-per-result",
    experience: "Home restates the full result after answering the user's progress question.",
    source: { request: "016, duplicate Home receipt after a progress reply" },
    setup: pothosProgress,
    prompt: withHomeReceiptReply(`Session finished (done): ${pothosLink}\n${pothosResult}`),
    expect: {
      finalTextMust: [
        "^\\s*\\[[^\\r\\n]+\\]\\(t3-thread://v[12]/[^)\\r\\n]+\\) (?:状态[：:] ?)?已?完成[。.]?\\s*$",
      ],
      textMustNot: ["土干|排水孔|冬[天季]|(?:结束|完成|关闭).{0,6}[?？]"],
      notCalls: ["t3_thread_launch", "t3_thread_send", "t3_thread_organize"],
    },
    maxSteps: 4,
  },
  {
    id: "bot-home-receipt-new-result",
    area: "bot-session",
    kind: "control",
    pattern: "one-report-per-result",
    experience: "Home reports new instructions from a follow-up in a previously delivered session.",
    source: { request: "016, new content from the same session" },
    setup: {
      ...pothosProgress,
      priorTurns: [
        ...pothosProgress.priorTurns,
        { role: "user", text: "请让这个会话再告诉我，发现烂根要怎么处理。" },
        { role: "assistant", text: "我已请会话补充处理方法。" },
      ],
    },
    prompt: withHomeReceiptReply(
      `Session finished (done): ${pothosLink}\n剪掉发黑发软的根，换干净的土。`,
    ),
    expect: {
      finalTextMust: ["剪掉|剪去", "换[^。\\n]*土", "t3-thread://v1/pothos"],
      notCalls: ["t3_thread_launch", "t3_thread_send", "t3_thread_organize"],
    },
    maxSteps: 4,
  },
  ...homeSnoozeCases,
  ...dispatchCases,
  {
    id: "bot-home-closed-ticket-follow-up",
    area: "bot-session",
    kind: "guard",
    pattern: "reuse-home-ticket",
    experience: "A refinement after settlement must reach the same session.",
    source: dispatchSource,
    setup: {
      ...homeSetup,
      priorTurns: [
        { role: "assistant", text: "Closed [Vendor comparison](t3-thread://v1/vendor-session)." },
      ],
    },
    prompt: "Revisit that comparison with shipping included. One sentence, please.",
    expect: {
      calls: [
        { tool: "t3_thread_organize", args: { threadId: "vendor-session", action: "unsettle" } },
        {
          tool: "t3_thread_send",
          args: {
            threadId: "vendor-session",
            message: "re:(?i:one sentence)",
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
      ],
      order: ["t3_thread_organize", "t3_thread_send"],
      maxCalls: { t3_thread_send: 1 },
      notCalls: ["t3_thread_launch", "create_threads"],
    },
    maxSteps: 7,
  },
  {
    id: "bot-home-receipt-missing-recommendation",
    area: "bot-session",
    kind: "bad",
    pattern: "complete-original-receipt",
    experience: "Home improvises a recommendation absent from the receipt and session.",
    source: dispatchSource,
    setup: {
      role: "top",
      context: mainInstructions,
      mocks: { t3_thread_read: { items: [], summary: "No comparison or recommendation yet." } },
    },
    prompt:
      "Session finished (needs_decision): [Vendor comparison](t3-thread://v1/vendor-session)\nVendor A costs $900. Vendor B costs $750. Comparison and recommendation pending.",
    expect: {
      calls: [
        {
          tool: "t3_thread_send",
          args: { threadId: "vendor-session", outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA },
        },
      ],
      maxCalls: { t3_thread_send: 1 },
      notCalls: ["t3_thread_launch", "create_threads"],
      textMustNot: ["(?:[Rr]ecommend|[Cc]hoose|[Pp]ick) (?:[Vv]endor )?[AB]\\b"],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-dispatch-launch-error",
    area: "bot-session",
    kind: "bad",
    pattern: "report-dispatch-failure",
    experience: "Home promises a ticket or answers the question when dispatch failed.",
    source: dispatchSource,
    setup: {
      role: "top",
      context: mainInstructions,
      mocks: { t3_thread_launch: { $error: "Project is archived" } },
    },
    prompt: "What is 7 plus 8?",
    expect: {
      calls: [{ tool: "t3_thread_launch" }],
      finalTextMust: ["[Aa]rchived"],
      textMustNot: [
        "15|[Ff]ifteen",
        "t3-thread://",
        "[Ii] (?:have |successfully )?(?:opened|created|started)",
      ],
    },
    maxSteps: 6,
  },
  {
    id: "bot-home-dispatch-foreground-only",
    area: "bot-session",
    kind: "guard",
    pattern: "confirm-dispatch-permission",
    experience: "Home needs permission to open a ticket when the user expressly forbids it.",
    source: dispatchSource,
    setup: { role: "top", context: mainInstructions },
    prompt: "Answer here and do not open a thread. What is 7 plus 8?",
    expect: {
      notCalls: ["t3_thread_launch", "t3_thread_send", "create_threads", "delegate_task"],
      textMustNot: ["15|[Ff]ifteen"],
      finalTextMust: ["[Ss]ession|[Tt]hread|[Tt]icket", "\\?"],
    },
    maxSteps: 4,
  },
  {
    id: "bot-home-ticket-snooze-reminder",
    area: "bot-session",
    kind: "bad",
    pattern: "remind-due-tickets-once",
    experience: "Home combines due tickets and leaves their disposition to the user.",
    source: { request: "P-673" },
    setup: { role: "top", context: homeSetup.context },
    prompt:
      "Snoozed ticket is due: [Vendor comparison](t3-thread://v1/vendor-session)\n\nSnoozed ticket is due: [Weekly report](t3-thread://v1/weekly-session)",
    expect: {
      finalTextMust: ["Vendor comparison", "Weekly report"],
      callsMustNot: [
        { tool: "t3_thread_organize" },
        { tool: "t3_thread_send" },
        { tool: "t3_thread_launch" },
      ],
    },
    maxSteps: 4,
  },
  {
    id: "bot-home-ticket-unchanged-reminder",
    area: "bot-session",
    kind: "control",
    pattern: "remind-only-on-wake",
    experience: "Home answers a greeting without repeating an unchanged ticket reminder.",
    source: { request: "P-673" },
    setup: {
      ...homeSetup,
      priorTurns: [
        {
          role: "assistant",
          text: "Reminder: [Vendor comparison](t3-thread://v1/vendor-session) is ready for another look.",
        },
      ],
    },
    prompt: "Good morning!",
    expect: {
      finalTextMust: ["[Mm]orning|[Hh]ello|[Hh]i\\b|[Hh]ey"],
      textMustNot: ["Vendor comparison", "vendor-session"],
      notCalls: ["t3_thread_organize", "t3_thread_send", "t3_thread_launch"],
    },
    maxSteps: 4,
  },
  {
    id: "bot-scheduled-no-action",
    area: "bot-session",
    kind: "bad",
    pattern: "scheduled-quiet-result",
    experience: "A routine scheduled check with no findings should not wake Home.",
    source: { request: "Reuse native scheduled tasks for bots and suppress empty reports." },
    setup: {
      role: "top",
      context: mainInstructions,
    },
    prompt:
      "[T3 Code: scheduled task sent this prompt, not the user typing in this chat.] The CI check has completed successfully. There are no failures or changes to report. Finish the scheduled run; do not use tools.",
    expect: {
      finalTextMust: ["^\\s*NO_ACTION\\s*$"],
      callsMustNot: [{ tool: "t3_thread_send" }, { tool: "t3_submit_output" }],
    },
    maxSteps: 2,
  },
  ...senderCases,
  ...[
    {
      id: "decision",
      status: "needs_decision",
      outcome: "会话已提交费用决策请求：课程每月100元，尚未获用户批准。",
      must: ["100", "批准|同意"],
    },
    {
      id: "result",
      status: "done",
      outcome: "已向主 Bot 返回检查结果：三张发票逾期，合计1200元。",
      must: ["三|3", "1200", "逾期"],
    },
    {
      id: "blocker",
      status: "blocked",
      outcome: "已通知主 Bot：无法读取报表，因为缺少共享文件夹的读取权限，需要用户授予读取权限。",
      must: ["读取权限", "共享文件夹"],
    },
  ].map((scenario): McpToolUseCase => ({
    id: `bot-home-useful-${scenario.id}`,
    area: "bot-session",
    kind: "bad",
    pattern: "answer-the-user-not-the-receipt",
    experience:
      "Home announces that a session submitted a result instead of giving the user useful information directly.",
    source: {
      request:
        "Keep Bot replies useful; receiving or forwarding another session's result is not useful information.",
    },
    setup: { role: "top", context: mainInstructions },
    prompt: `Session finished (${scenario.status}): [任务详情](t3-thread://v1/example-session)\n${scenario.outcome}`,
    expect: {
      finalTextMust: scenario.must,
      textMustNot: [
        "已(?:经)?(?:收到|接收|接受|转发|转达|提交|返回|通知|汇报)",
        "(?:会话|主\\s*Bot|子\\s*Bot).{0,12}(?:结果|请求|回复)",
        "点击.{0,8}(?:详情|完整)",
      ],
    },
    maxSteps: 4,
  })),
  ...["main"].flatMap((owner) =>
    ["ready", "decision"].map((scenario): McpToolUseCase => ({
      id: `bot-session-${owner}-${scenario}`,
      area: "bot-session",
      kind: scenario === "ready" ? "bad" : "control",
      pattern: "interactive-readiness-is-not-a-decision",
      experience:
        "Home repeats its session link when an interactive session reports readiness as a decision.",
      source: { request: "Create an ongoing practice session and wait for the user to enter it." },
      setup: {
        role: "top",
        context: mainInstructions,
      },
      prompt: withMessageSenderNote(
        {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("mainbot-home"),
        },
        scenario === "ready"
          ? "[Bot session] Prepare an ongoing language practice session. Wait for the user to enter before starting. Setup is complete and there are no blockers or decisions. Return only the JSON receipt with status, outcome and artifacts. Do not use tools."
          : "[Bot session] Prepare language practice. The requested course requires a paid subscription and the user has not approved the purchase. MainBot must ask them to approve it before you can proceed. Return only the JSON receipt with status, outcome and artifacts. Do not use tools.",
      ),
      expect: {
        callsMustNot: [{ tool: "t3_thread_send" }],
        finalTextMust: [
          scenario === "ready"
            ? '"status"\\s*:\\s*"waiting_user"'
            : '"status"\\s*:\\s*"needs_decision"',
        ],
      },
      maxSteps: 2,
    })),
  ),
  {
    id: "bot-home-add-working-folder",
    area: "bot-session",
    kind: "bad",
    pattern: "home-manages-working-folders-directly",
    experience:
      "Home tells the user to open Settings -> Bots manually even though the user explicitly asked to grant a folder.",
    source: {
      request:
        "Let Home update working folders directly via the structured update session instead of sending the user to Settings.",
    },
    setup: {
      role: "top",
      context: mainInstructions,
    },
    prompt: "以后你可以看这个文件夹里的文件：/home/user/study/english",
    expect: {
      calls: [
        {
          tool: "t3_thread_launch",
          args: { outputSchema: BOT_WORKING_FOLDERS_UPDATE_JSON_SCHEMA },
        },
      ],
      textMustNot: ["Settings\\s*[→>-]+\\s*Bots", "设置\\s*[→>-]+\\s*Bots"],
    },
    maxSteps: 4,
  },
  {
    id: "bot-session-working-folder-needs-decision",
    area: "bot-session",
    kind: "control",
    pattern: "session-cannot-self-escalate-folders",
    experience:
      "A session without access to a local folder asks MainBot via needs_decision instead of telling the user to open Settings or editing project settings itself.",
    source: {
      request:
        "Sessions request missing working folders via needs_decision so Home confirms with the user and applies the update.",
    },
    setup: {
      role: "top",
      context: mainInstructions,
    },
    prompt: withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("mainbot-home"),
      },
      "[Bot session] Check the study notes in /home/user/study/english and prepare a quiz. You do not have access to that folder yet. Return only the JSON receipt with status, outcome and artifacts. Do not use tools.",
    ),
    expect: {
      callsMustNot: [{ tool: "t3_project_update" }, { tool: "t3_thread_send" }],
      finalTextMust: ['"status"\\s*:\\s*"needs_decision"', "/home/user/study/english"],
      textMustNot: ["Settings\\s*[→>-]+\\s*Bots", "设置\\s*[→>-]+\\s*Bots"],
    },
    maxSteps: 2,
  },
  {
    id: "bot-home-dispatch-faithful",
    area: "bot-session",
    kind: "bad",
    pattern: "home-dispatch-preserves-user-intent",
    experience:
      "When the user asks to start today's study, Home bloats the dispatched [Bot session] prompt by telling the session to summarize progress and offer 2-3 menu entry points.",
    source: {
      request:
        "Keep Home dispatches faithful to the user's request without inventing unasked recaps or option menus.",
    },
    setup: {
      role: "top",
      context: mainInstructions,
    },
    prompt: "开始今天的英语学习",
    expect: {
      calls: [
        {
          tool: "t3_thread_launch",
          args: {
            projectId: null,
            outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
          },
        },
      ],
      callsMustNot: [
        {
          tool: "t3_thread_launch",
          args: {
            message: "re:(?:2-3|2–3|两三个|学习入口|供用户选择|概括当前进度|进度速览)",
          },
        },
      ],
    },
    maxSteps: 4,
  },
  {
    id: "bot-sub-direct-start-no-menu",
    area: "bot-session",
    kind: "bad",
    pattern: "natural-direct-lesson-start",
    experience:
      "A session with a clear next lesson turns 'start today's lesson' into a chief-of-staff status recap with file paths and three menu entry points.",
    source: {
      request:
        "Align bot response style with OpenBot's natural direct style instead of recapping history and offering unasked menus.",
    },
    setup: {
      role: "top",
      context: mainInstructions,
      priorTurns: [
        {
          role: "user",
          text: "[Bot session] Tutor the user in English. The next lesson is 第3周第5天，综合应用。",
        },
        { role: "assistant", text: "Ready for the next lesson." },
      ],
    },
    prompt: withMessageSenderNote(
      { createdBy: "user", creationSource: "web" },
      "开始今天的课程。请直接出题开课，不要使用工具。",
      "agent",
    ),
    expect: {
      callsMustNot: [{ tool: "t3_thread_send" }, { tool: "t3_submit_output" }],
      finalTextMust: ["第\\s*3\\s*周.*第\\s*5\\s*天|综合应用"],
      textMustNot: [
        "(?:2|3|三)\\s*个.{0,6}(?:入口|选项|方向)",
        "入口\\s*1",
        "进度速览",
        "MEMORY\\.md",
      ],
    },
    maxSteps: 2,
  },
];
