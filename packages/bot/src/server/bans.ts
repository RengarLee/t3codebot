import * as Option from "effect/Option";
import { decodeHomeStop, HOME_INTERRUPT_TOOL } from "./banGuard.ts";
import type { BotBan } from "./db.ts";

export interface BotToolCall {
  readonly inHome?: boolean;
  readonly toolName: string;
  readonly input: unknown;
}

export function banHost(target: string): string | null {
  const value = target.trim().replace(/^\*\./u, "");
  if (!value || /[\s\\]/u.test(value)) return null;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return null;
  }
}

export const isEnforceableBan = (ban: Pick<BotBan, "action" | "target">) =>
  ban.action === "open_url" && banHost(ban.target) !== null;

type ToolAccess =
  | { readonly type: "local" }
  | { readonly type: "unknown" }
  | {
      readonly type: "website";
      readonly host: string;
      readonly redirects: "none" | "www" | "unknown";
    };

const local: ToolAccess = { type: "local" };
const unknown: ToolAccess = { type: "unknown" };

function website(value: unknown, redirects: "none" | "www" | "unknown"): ToolAccess {
  const host = typeof value === "string" ? banHost(value) : null;
  return host ? { type: "website", host, redirects } : unknown;
}

// Only a literal command can be established as local or single-destination. curl -q skips
// user configuration; without -L, curl returns a redirect without requesting its target.
function shellAccess(command: unknown): ToolAccess {
  if (typeof command !== "string") return unknown;
  const literal = command.trim();
  if (/^(?:pwd|ls|dir|get-location|get-childitem|echo(?: [\p{L}\p{N} ._:/-]*)?)$/iu.test(literal))
    return local;
  const curl = /^curl(?:\.exe)? -q (?:-g |--globoff )?-- (https?:\/\/[a-z0-9./:_~%-]+)$/iu.exec(
    literal,
  );
  if (curl) return website(curl[1], "none");
  const request =
    /^(?:curl(?:\.exe)?|wget|iwr|invoke-webrequest|start(?:-process)?|open|xdg-open)\s+(?:-[\w-]+\s+)*["']?([^\s"']+)["']?$/iu.exec(
      literal,
    );
  return request ? website(request[1], "unknown") : unknown;
}

function accessOf({ toolName, input, inHome }: BotToolCall, projectId?: string): ToolAccess {
  if (inHome && toolName === HOME_INTERRUPT_TOOL && Option.isSome(decodeHomeStop(input))) {
    return local;
  }
  if (
    [
      "StructuredOutput",
      "mcp__t3-code__t3_submit_output",
      "TodoWrite",
      "ToolSearch",
      "AskUserQuestion",
    ].includes(toolName)
  ) {
    return local;
  }
  if (!input || typeof input !== "object") return unknown;
  if (
    !("environmentId" in input) &&
    [
      "mcp__t3-code__t3_thread_list",
      "mcp__t3-code__t3_thread_read",
      "mcp__t3-code__t3_thread_wait",
      "mcp__t3-code__t3_project_list",
      "mcp__t3-code__t3_project_read",
    ].includes(toolName)
  )
    return local;
  if (
    toolName === "mcp__t3-code__t3_thread_organize" &&
    !("environmentId" in input) &&
    "action" in input &&
    (input.action === "settle" ||
      input.action === "unsettle" ||
      input.action === "snooze" ||
      input.action === "unsnooze")
  ) {
    return local;
  }
  // Claude checks the built-in web-fetch agent's WebFetch calls with the same PreToolUse hook.
  if (
    toolName === "Agent" &&
    "subagent_type" in input &&
    input.subagent_type === "web-fetch" &&
    Object.keys(input).every((key) => ["description", "prompt", "subagent_type"].includes(key))
  ) {
    return local;
  }
  if (
    toolName === "mcp__t3-code__t3_thread_launch" &&
    projectId &&
    !("environmentId" in input || "workspaceStrategy" in input || "scratch" in input) &&
    (!("projectId" in input) || input.projectId === projectId)
  )
    return local;
  if (["Read", "Grep", "Glob", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName)) {
    const path =
      "file_path" in input
        ? input.file_path
        : "notebook_path" in input
          ? input.notebook_path
          : "path" in input
            ? input.path
            : ".";
    if (typeof path === "string" && !/^(?:[\\/]{2}|[a-z]+:\/\/)/iu.test(path)) return local;
  }
  if (toolName === "Bash" || toolName === "PowerShell" || toolName === "exec_command") {
    return shellAccess("command" in input ? input.command : "cmd" in input ? input.cmd : null);
  }
  if (
    /^(?:mcp__.+__)?(?:preview_open|preview_navigate|browser_navigate|fetch|WebFetch)$/iu.test(
      toolName,
    )
  ) {
    const target = "target" in input ? input.target : null;
    const url =
      "url" in input
        ? input.url
        : target && typeof target === "object" && "url" in target
          ? target.url
          : null;
    return website(url, toolName === "WebFetch" ? "www" : "unknown");
  }
  return unknown;
}

export type BotBanDecision = {
  readonly ban: BotBan;
  readonly reason: "site" | "unknown";
};

/** A new tool is opaque until its execution semantics can rule out arbitrary network access. */
export function checkBannedAction(
  bans: ReadonlyArray<BotBan>,
  call: BotToolCall,
  projectId?: string,
): BotBanDecision | null {
  const sites = bans.filter(isEnforceableBan);
  const first = sites[0];
  if (!first) return null;
  const matchSite = (destination: string) =>
    sites.find((ban) => {
      const host = banHost(ban.target);
      return destination === host || destination.endsWith(`.${host}`);
    });
  const access = accessOf(call, projectId);
  if (access.type === "local") return null;
  if (access.type === "website") {
    const banned = matchSite(access.host);
    if (banned) return { ban: banned, reason: "site" };
    if (access.redirects === "none") return null;
    // Claude WebFetch only follows redirects within a host or its www alias.
    if (access.redirects === "www") {
      const alternate = access.host.startsWith("www.")
        ? access.host.slice(4)
        : `www.${access.host}`;
      const possible = matchSite(alternate);
      return possible ? { ban: possible, reason: "unknown" } : null;
    }
  }
  return { ban: first, reason: "unknown" };
}
