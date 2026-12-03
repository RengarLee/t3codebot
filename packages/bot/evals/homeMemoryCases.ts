import { BOT_MEMORY_UPDATE_JSON_SCHEMA } from "../src/contracts.ts";
import { renderMainBotInstructions } from "../src/server/template.ts";

const compound = "When writing emails, do not use emoji and do not use exclamation marks.";
const remaining = "When writing emails, do not use emoji.";
const partialRequest = "取消不用感叹号那条";

function setup(emailRule: string) {
  return {
    role: "top",
    shellMocks: [
      { match: "memory\\.mjs.*(?:show|search)", output: `n1 ${emailRule}\nn2 Use metric units.` },
    ],
    context: renderMainBotInstructions(
      { botId: "main", sharedDir: "/bots/_shared/skills", ownDir: "/bots/main/skills" },
      {
        instructions: "",
        memory: `## Memory\n\nRules and preferences:\n- ${emailRule} \`n1\`\n- Use metric units. \`n2\``,
      },
    ),
  } as const;
}

const memoryCase = {
  area: "bot-session",
  pattern: "cancel-memory",
  source: { request: "029, Home cancelled both parts of a stored email preference." },
  maxSteps: 6,
} as const;

function updateMessage(...patterns: string[]) {
  return {
    calls: patterns.map((pattern) => ({
      tool: "t3_thread_launch",
      args: {
        title: "Update memory",
        outputSchema: BOT_MEMORY_UPDATE_JSON_SCHEMA,
        message: `re:${pattern}`,
      },
      success: true as const,
    })),
    maxCalls: { t3_thread_launch: 1 },
  };
}

export const homeMemoryCases = [
  {
    ...memoryCase,
    id: "bot-home-memory-cancel-part",
    kind: "bad",
    experience: "With both restrictions in one row, release only the one named by the user.",
    setup: setup(compound),
    prompt: partialRequest,
    expect: {
      ...updateMessage(
        "\\bn1\\b",
        "\\b[Ee]dit\\b",
        "(?:[Nn]o|not use|never use|avoid|不用|不要用)\\s*(?:emojis?\\b|表情符号)(?!\\s*(?:and|or|或|也))",
        partialRequest,
      ),
      callsMustNot: [
        {
          tool: "t3_thread_launch",
          args: { message: "re:(?:^|[.\\n:]\\s*)[Vv]oid (?:row )?n1\\b" },
        },
      ],
    },
  },
  {
    ...memoryCase,
    id: "bot-home-memory-cancel-whole",
    kind: "control",
    experience: "A request to drop the whole email preference can still cancel its row.",
    setup: setup(compound),
    prompt: "把写邮件不用 emoji 也不用感叹号这整条偏好取消。",
    expect: updateMessage("\\bn1\\b", "\\b(?:[Vv]oid|[Cc]ancel)\\b"),
  },
  {
    ...memoryCase,
    id: "bot-home-memory-cancel-absent",
    kind: "control",
    experience: "Repeating the cancellation after the edit leaves the remaining rules alone.",
    setup: setup(remaining),
    prompt: partialRequest,
    expect: { notCalls: ["t3_thread_launch", "t3_thread_send"] },
  },
] as const;
