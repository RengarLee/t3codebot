import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BOT_SESSION_RECEIPT_JSON_SCHEMA } from "../contracts.ts";
import type { BotHomeDeps } from "./home.ts";
import type { BotHostHomeRoutingSource } from "./host.ts";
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
    environmentId: Schema.optional(Schema.String),
    freshContext: Schema.optional(Schema.Literal(false)),
    mode: Schema.optional(Schema.Literal("auto")),
  }),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const replyWithNumbers =
  /^(?:(?:please\s+)?reply with\s+|请?回复\s*)\d+(?:\s*(?:or|或|[,、])\s*\d+)+[.。!！]?$/iu;

function numberedTicketLinks(question: string) {
  const rows = question
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rows[0] && !/^\d+[.)、]|\]\(|t3-thread:\/\//iu.test(rows[0])) rows.shift();
  const footer = rows.at(-1) ?? "";
  if (replyWithNumbers.test(footer)) {
    rows.pop();
    const numbers = footer.match(/\d+/gu)!;
    if (numbers.length !== rows.length || numbers.some((n, i) => n !== String(i + 1))) return null;
  }
  if (rows.length < 2) return null;
  const links: string[] = [];
  for (const row of rows) {
    const match = /^(\d+)\. (\[[^\]]+\]\(t3-thread:\/\/v1\/[^\s)]+\))(.*)$/u.exec(row);
    if (!match || Number(match[1]) !== links.length + 1 || links.includes(match[2]!)) return null;
    if (/\]\(|t3-thread:\/\//iu.test(match[3]!)) return null;
    links.push(match[2]!);
  }
  return links;
}

const readHomeChoice = Effect.fn("bot.readHomeChoice")(function* (
  deps: BotHomeDeps,
  homeThreadId: string,
  source?: BotHostHomeRoutingSource,
) {
  const { readHomeChoiceTurn } = deps.orchestration;
  if (!readHomeChoiceTurn) return null;
  const turn = yield* readHomeChoiceTurn(homeThreadId);
  if (!turn || (source && (turn.messageId !== source.messageId || turn.text !== source.text))) {
    return null;
  }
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
    const pending = waiting.find(
      (r) => r.threadId === ticket?.threadId && r.receivedAt <= clarification.askedAt,
    );
    return {
      kind: "selection",
      threadId: pending?.threadId,
      answer: clarification.answer,
    } as const;
  }
  if (waiting.length < 2) return null;
  const waitingIds = new Set(waiting.map((receipt) => receipt.threadId));
  const menu = threads
    .filter((thread) => waitingIds.has(thread.threadId))
    .map((thread, index) => `${index + 1}. ${formatSessionLink(thread.threadId, thread.title)}`);
  return { kind: "menu", menu } as const;
});

export const readHomeChoiceMenu = Effect.fn("bot.readHomeChoiceMenu")(function* (
  deps: BotHomeDeps,
  homeThreadId: string,
  source: BotHostHomeRoutingSource,
) {
  if (!source.isDirectUser || source.hasAttachments || bareChoice(source.text) === null)
    return null;
  const choice = yield* readHomeChoice(deps, homeThreadId, source);
  if (choice?.kind !== "menu") return null;
  const question = /\p{Script=Han}/u.test(source.text)
    ? "你想把这个选择发给哪个会话？回复编号即可。"
    : "Which ticket should receive your answer? Reply with its number.";
  return [question, ...choice.menu].join("\n");
});

export const checkHomeChoice = Effect.fn("bot.checkHomeChoice")(function* (
  deps: BotHomeDeps,
  homeThreadId: string,
  toolName: string,
  toolInput: unknown,
) {
  if (!TICKET_ACTIONS.has(toolName)) return null;
  const choice = yield* readHomeChoice(deps, homeThreadId);
  if (!choice) return null;
  if (choice.kind === "selection") {
    if (choice.threadId === undefined) {
      return "That ticket number no longer identifies a pending decision from the menu. Ask the user which ticket and option they mean.";
    }
    if (
      toolName === "mcp__t3-code__t3_thread_send" &&
      isTicketSend(toolInput) &&
      (toolInput.environmentId === undefined ||
        toolInput.environmentId === deps.orchestration.localEnvironmentId) &&
      toolInput.threadId === choice.threadId &&
      toolInput.message === choice.answer
    ) {
      return null;
    }
    return [
      "The user selected this ticket. Retry t3_thread_send now with these exact arguments. Omit environmentId to send locally.",
      encodeJson({
        threadId: choice.threadId,
        message: choice.answer,
        outputSchema: BOT_SESSION_RECEIPT_JSON_SCHEMA,
      }),
    ].join("\n");
  }
  return [
    "Ask which ticket should receive the original answer in one sentence inviting a number. Copy these lines beneath it and end the turn.",
    ...choice.menu,
  ].join("\n");
});
