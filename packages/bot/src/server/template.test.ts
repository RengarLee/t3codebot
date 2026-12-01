import { describe, expect, it } from "@effect/vitest";

import { BOT_MEMORY_UPDATE_JSON_SCHEMA, BOT_SESSION_RECEIPT_JSON_SCHEMA } from "../contracts.ts";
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
    expect(main).toContain("write one brief plain line before your first tool call");
    expect(main).toContain("Keep the `message` faithful to the user's actual request");
    expect(main).toContain("Do not invent unasked progress recaps");
    expect(main.toLowerCase()).not.toContain("sub-bot");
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
    expect(sub).toContain("except in a scheduled run or a structured-output-only task");
    expect(sub).toContain("Leave out file paths, logs, IDs, past scores");
    expect(sub).toContain("Do not turn a direct request into a progress summary or a menu");
    expect(sub).toContain(
      "custom instructions, memory, and the user's project files take priority",
    );
  });
});
