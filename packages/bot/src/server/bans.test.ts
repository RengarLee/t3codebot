import { describe, expect, it } from "@effect/vitest";
import { banHost, checkBannedAction } from "./bans.ts";
import type { BotBanRecord } from "./memoryStore.ts";

const ban: BotBanRecord = {
  id: "b1",
  action: "open_url",
  target: "Example.com",
  rule: "永远不要打开 example.com",
  createdAt: "",
};
const check = (toolName: string, input: unknown) => checkBannedAction([ban], { toolName, input });

describe("website bans", () => {
  it.each([
    ["WebFetch", { url: "http://sub.example.com:80/x" }],
    ["mcp__t3-code__preview_open", { url: "https://u@EXAMPLE.com./x" }],
    ["mcp__t3-code__preview_navigate", { url: "https://example.com" }],
    ["mcp__t3-code__preview_navigate", { target: { kind: "url", url: "https://www.example.com" } }],
    ["Bash", { command: "curl https://example.com" }],
    ["PowerShell", { command: "Invoke-WebRequest -Uri 'https://example.com'" }],
    ["PowerShell", { command: "start https://example.com" }],
  ])("identifies the user's rule for %s", (tool, input) => {
    expect(check(String(tool), input)).toEqual({ ban, reason: "site" });
  });

  it.each(["https://notexample.com", "http://example.com.other.test/path/example.com"])(
    "permits a direct fetch of %s",
    (url) => {
      expect(check("Bash", { command: `curl -q -- ${url}` })).toBeNull();
    },
  );

  it("does not treat text as navigation", () => {
    expect(check("Bash", { command: "echo https://example.com" })).toBeNull();
    expect(check("Bash", { command: "ls" })).toBeNull();
    expect(check("mcp__t3-code__t3_thread_read", { threadId: "s" })).toBeNull();
    expect(
      check("mcp__t3-code__t3_thread_read", { environmentId: "other", threadId: "s" })?.reason,
    ).toBe("unknown");
    expect(check("StructuredOutput", { result: ban.rule })).toBeNull();
    expect(check("mcp__t3-code__t3_submit_output", { json: JSON.stringify(ban.rule) })).toBeNull();
  });

  it("requires a verifiable destination for scripts, redirections, and third-party tools", () => {
    for (const command of [
      "python worker.py",
      "curl -q -- https://ok.test && next",
      "curl -L https://ok.test",
    ]) {
      expect(check("Bash", { command })?.reason).toBe("unknown");
    }
    expect(check("mcp__thirdparty__StructuredOutput", {})?.reason).toBe("unknown");
    expect(check("WebFetch", { url: "https://ok.test" })).toBeNull();
  });

  it("normalizes equivalent hosts and preserves the scope of an explicit subdomain", () => {
    expect(banHost("WWW.Example.COM.")).toBe("www.example.com");
    expect(banHost("https://例子.测试/")).toBe(new URL("https://例子.测试/").hostname);
    expect(banHost("file:///data")).toBeNull();
  });

  it("lets the built-in web-fetch agent reach its individually guarded WebFetch tool", () => {
    expect(
      check("Agent", {
        subagent_type: "web-fetch",
        description: "Read a page",
        prompt: "Fetch the title",
      }),
    ).toBeNull();
    expect(check("WebFetch", { url: "https://sub.example.com" })?.reason).toBe("site");
    expect(
      check("Agent", { subagent_type: "general-purpose", prompt: "Fetch the title" })?.reason,
    ).toBe("unknown");
    expect(check("Agent", { subagent_type: "web-fetch", isolation: "worktree" })?.reason).toBe(
      "unknown",
    );
  });

  it("keeps non-site rules soft", () => {
    expect(
      checkBannedAction([{ ...ban, action: "send" }], { toolName: "Bash", input: {} }),
    ).toBeNull();
  });
});
