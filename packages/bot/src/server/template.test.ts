import { describe, expect, it } from "@effect/vitest";

import { BOT_MEMORY_UPDATE_JSON_SCHEMA, BOT_SESSION_RECEIPT_JSON_SCHEMA } from "../contracts.ts";
import { renderMemorySection } from "./memoryRender.ts";
import { renderBotFiles, renderMainBotInstructions, type BotStandingNotes } from "./template.ts";

const skillRoots = {
  botId: "tutor",
  sharedDir: "/bots/_shared/skills",
  ownDir: "/bots/tutor/skills",
};

const MEMORY = "## Memory\n\nNothing yet.";

const emptyNotes: BotStandingNotes = {
  instructions: "",
  memory: MEMORY,
};

describe("bot prompt templates", () => {
  it("generates zero SOUL/POLICY boilerplate and writes INSTRUCTIONS.md only when provided", () => {
    const bareFiles = new Map(
      renderBotFiles({
        id: "tutor",
        name: "English Tutor",
        summary: "Helps with daily English lessons.",
        workingFolders: [],
        createdAt: "2026-11-27T00:00:00.000Z",
      }),
    );

    expect(bareFiles.has("SOUL.md")).toBe(false);
    expect(bareFiles.has("POLICY.md")).toBe(false);
    expect(bareFiles.has("INSTRUCTIONS.md")).toBe(false);
    expect(bareFiles.has("MEMORY.md")).toBe(false);

    const tailoredFiles = new Map(
      renderBotFiles({
        id: "tutor",
        name: "English Tutor",
        summary: "Helps with daily English lessons.",
        instructions: "Teach like a patient private tutor.",
        workingFolders: [],
        createdAt: "2026-11-27T00:00:00.000Z",
      }),
    );

    expect(tailoredFiles.get("INSTRUCTIONS.md")).toBe("Teach like a patient private tutor.\n");
  });

  it("compiles system boundaries, natural style, and faithful Home dispatch without boilerplate blocks", () => {
    const main = renderMainBotInstructions(skillRoots, emptyNotes);
    expect(main).not.toContain("## Custom instructions");
    expect(main).toContain(`<!-- memory:begin -->\n${MEMORY}\n<!-- memory:end -->`);
    expect(main).not.toContain("<instructions>");
    expect(main).not.toContain("<persona>");
    expect(main).not.toContain("<policy>");
    expect(main).toContain("## Boundaries");
    expect(main).toContain("### Response style");
    const [session, home] = main.split("## Home rules");
    expect(session).toContain("If your initial task has that marker, you are a session");
    expect(session).toContain("In a work session, answer directly if no tool is needed.");
    expect(session).toContain(
      "If you use tools in a work session, write one brief plain line before your first tool call",
    );
    expect(home).toContain("Every request for a new answer goes to a work session");
    expect(home).toContain("Route changes, answers, and follow-up questions to the same session");
    expect(main).toContain("Keep the `message` faithful to the user's actual request");
    expect(main).toContain("Do not invent unasked progress recaps");
    expect(main.toLowerCase()).not.toContain("sub-bot");
    expect(main).not.toContain("## Hard bans");
  });

  it("puts the active website guard in the memory block once, before custom instructions", () => {
    const base = {
      status: "active" as const,
      threadId: "home",
      messageId: "m",
      createdAt: "2026-12-01",
    };
    const memory = renderMemorySection({ facts: [], notes: [], domains: [] }, [
      {
        ...base,
        id: 1,
        action: "open_url",
        target: "example.com",
        rule: "以后永远不要\n打开 example.com",
      },
      { ...base, id: 2, action: "send", target: "boss@example.com", rule: "Never email my boss" },
      {
        ...base,
        id: 3,
        status: "void",
        action: "open_url",
        target: "allowed.test",
        rule: "Old ban.",
      },
    ]);
    const main = renderMainBotInstructions(skillRoots, {
      instructions: "Use short sentences.",
      memory,
    });
    expect(main.match(/Never open example\.com or its subdomains\./g)).toHaveLength(1);
    expect(main).toContain('The user said: "以后永远不要 打开 example.com" `b1`');
    expect(main).toContain("Never send to boss@example.com.");
    expect(main).not.toContain("allowed.test");
    expect(main).toContain("The bot server enforces website bans before tools run.");
    expect(main.indexOf("<!-- memory:begin -->")).toBeLessThan(main.indexOf("## Hard bans"));
    expect(main.indexOf("## Hard bans")).toBeLessThan(main.indexOf("<!-- memory:end -->"));
    expect(main.indexOf("<!-- memory:end -->")).toBeLessThan(
      main.indexOf("## Custom instructions"),
    );
  });

  it("tells every thread how to search memory and Home how to change it", () => {
    const main = renderMainBotInstructions(skillRoots, emptyNotes);
    expect(main).toContain("node .bot/memory.mjs search <words>");
    expect(main).toContain("`Domains: a, b` line");
    expect(main).toContain("Read `./domains/<name>.md` for each one before\nanything else.");
    expect(main).toContain(JSON.stringify(BOT_MEMORY_UPDATE_JSON_SCHEMA));
    expect(main).toContain(JSON.stringify(BOT_SESSION_RECEIPT_JSON_SCHEMA));
    expect(main.indexOf("<!-- memory:end -->")).toBeLessThan(main.indexOf("### Using memory"));
  });

  it("injects custom instructions when present and keeps natural response style and system boundaries", () => {
    const sub = renderMainBotInstructions(skillRoots, {
      instructions: "Teach in plain, friendly sentences.",
      memory: MEMORY,
    });

    expect(sub).toContain("## Custom instructions");
    expect(sub).toContain("<instructions>\nTeach in plain, friendly sentences.\n</instructions>");
    expect(sub).not.toContain("<persona>");
    expect(sub).not.toContain("<policy>");
    expect(sub).not.toContain("chief of staff");
    expect(sub).toContain("## Response style");
    expect(sub).toContain("## Boundaries");
    expect(sub).toContain("write one brief plain line before your first tool call");
    expect(sub).toContain("Skip that line for scheduled runs and structured-output-only tasks.");
    expect(sub).toContain("Leave out file paths, logs, IDs, past scores");
    expect(sub).toContain("Do not turn a direct request into a progress summary or a menu");
    expect(sub).toContain(
      "custom instructions, memory, and the user's project files take priority",
    );
  });
});
