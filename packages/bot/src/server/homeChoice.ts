import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { BotHomeDeps } from "./home.ts";
import { formatSessionLink, readOpenSnapshot } from "./openSessions.ts";

const TICKET_ACTIONS: ReadonlySet<string> = new Set([
  "mcp__t3-code__t3_thread_send",
  "mcp__t3-code__t3_thread_launch",
  "mcp__t3-code__t3_thread_organize",
]);

const BARE_CHOICES = [
  /^[我那就]*(?:选择?|要|用)?\s*(?:第\s*(\d+|[一二三四五六七八九十])\s*[个项种]?(?:选项|方案)?|(?:选项|方案)\s*(\d+|[a-h一二三四五六七八九十])|(\d+|[a-h]))吧?$/iu,
  /^(?:(?:i(?:['’]ll| will)? )?(?:choose|pick|take|go with) )?(?:the )?(?:(first|second|third|fourth|fifth)(?: one| option| choice)?|(?:option )?(\d+|[a-h]))$/iu,
];

export function bareChoice(text: string) {
  const choice = text
    .trim()
    .toLowerCase()
    .replace(/[\s.。!！]+$/u, "");
  for (const pattern of BARE_CHOICES) {
    const value = pattern.exec(choice)?.slice(1).find(Boolean);
    if (value === undefined) continue;
    if (/^[a-h]$/.test(value)) return value;
    if (/^\d/.test(value)) return Number(value);
    const chinese = "一二三四五六七八九十".indexOf(value);
    return chinese >= 0
      ? chinese + 1
      : ["first", "second", "third", "fourth", "fifth"].indexOf(value) + 1;
  }
  return null;
}

const isTicketSend = Schema.is(
  Schema.Struct({
    threadId: Schema.String,
    message: Schema.String,
    environmentId: Schema.optional(Schema.Never),
    freshContext: Schema.optional(Schema.Literal(false)),
    mode: Schema.optional(Schema.Literal("auto")),
  }),
);

function numberedTicketLinks(question: string) {
  const [, ...rows] = question
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rows.length < 2) return null;
  const links: string[] = [];
  for (const row of rows) {
    const entry = row.replace(/\s*(?:（[\p{L}\p{N} -]{1,60}）|\([\p{L}\p{N} -]{1,60}\))$/u, "");
    const match = /^(\d+)\. (\[[^\]]+\]\(t3-thread:\/\/v1\/[^\s)]+\))$/u.exec(entry);
    if (!match || Number(match[1]) !== links.length + 1 || links.includes(match[2]!)) return null;
    links.push(match[2]!);
  }
  return links;
}

export const checkHomeChoice = Effect.fn("bot.checkHomeChoice")(function* (
  deps: BotHomeDeps,
  homeThreadId: string,
  toolName: string,
  toolInput: unknown,
) {
  const { readHomeChoiceTurn } = deps.orchestration;
  if (!readHomeChoiceTurn || !TICKET_ACTIONS.has(toolName)) return null;
  const turn = yield* readHomeChoiceTurn(homeThreadId);
  if (turn === null) return null;
  const choice = bareChoice(turn.text);
  if (choice === null) return null;
  const { threads, receipts } = yield* readOpenSnapshot(deps);
  const waiting = receipts.filter((receipt) => receipt.status === "needs_decision");
  const { clarification } = turn;
  const links =
    clarification && bareChoice(clarification.answer) !== null
      ? numberedTicketLinks(clarification.question)
      : null;
  if (links && clarification) {
    const link = typeof choice === "number" ? links[choice - 1] : undefined;
    const ticket = threads.find(
      (thread) => formatSessionLink(thread.threadId, thread.title) === link,
    );
    if (
      ticket &&
      waiting.some(
        (r) => r.threadId === ticket.threadId && r.receivedAt <= clarification.askedAt,
      ) &&
      toolName === "mcp__t3-code__t3_thread_send" &&
      isTicketSend(toolInput) &&
      toolInput.threadId === ticket.threadId &&
      toolInput.message === clarification.answer
    )
      return null;
    return "Use t3_thread_send only for the selected ticket with the user's original answer verbatim. If the number or ticket is no longer available, ask the user to name the ticket and option.";
  }
  if (waiting.length < 2) return null;
  const waitingIds = new Set(waiting.map((receipt) => receipt.threadId));
  const menu = threads
    .filter((thread) => waitingIds.has(thread.threadId))
    .map((thread, index) => `${index + 1}. ${formatSessionLink(thread.threadId, thread.title)}`);
  return [
    "Ask which ticket should receive the original answer in one sentence inviting a number. Copy these lines beneath it and end the turn.",
    ...menu,
  ].join("\n");
});
