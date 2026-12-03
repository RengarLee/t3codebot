import * as Effect from "effect/Effect";

import type { BotHomeDeps } from "./home.ts";
import { readOpenSnapshot } from "./openSessions.ts";

const TICKET_ACTIONS: ReadonlySet<string> = new Set([
  "mcp__t3-code__t3_thread_send",
  "mcp__t3-code__t3_thread_launch",
  "mcp__t3-code__t3_thread_organize",
]);

const BARE_CHOICES = [
  /^[我那就]*(?:选择?|要|用)?\s*(?:第\s*[\d一二三四五六七八九十]\s*[个项种]?(?:选项|方案)?|(?:选项|方案)\s*[a-h\d一二三四五六七八九十]|[a-h\d])吧?$/iu,
  /^(?:(?:i(?:['’]ll| will)? )?(?:choose|pick|take|go with) )?(?:the )?(?:(?:first|second|third|fourth|fifth)(?: one| option| choice)?|(?:option )?[a-h\d])$/iu,
];

export function isBareChoice(text: string) {
  const choice = text.trim().replace(/[\s.。!！]+$/u, "");
  return BARE_CHOICES.some((pattern) => pattern.test(choice));
}

export const checkHomeChoice = Effect.fn("bot.checkHomeChoice")(function* (
  deps: BotHomeDeps,
  homeThreadId: string,
  toolName: string,
) {
  const { readActiveUserText } = deps.orchestration;
  if (readActiveUserText === undefined || !TICKET_ACTIONS.has(toolName)) return null;
  const text = yield* readActiveUserText(homeThreadId);
  if (text === null || !isBareChoice(text)) return null;
  const { receipts } = yield* readOpenSnapshot(deps);
  if (receipts.filter((receipt) => receipt.status === "needs_decision").length < 2) return null;
  return "The user's choice could answer more than one waiting ticket. No ticket was changed. Ask which ticket they mean, naming the waiting tickets without numbering them, and end the turn before taking any ticket action.";
});
