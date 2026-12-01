import { fromMarkdown } from "mdast-util-from-markdown";
import { readBanIdLift } from "./banEvidence.ts";
import type { MemoryBan } from "./memoryStore.ts";

type Ban = Pick<MemoryBan, "action" | "target"> & { readonly id?: number };

const ACTION_VERBS = {
  delete: /^(?:delet(?:e|ing)\b|remov(?:e|ing)\b|eras(?:e|ing)\b|删除|移除|删掉|删)/iu,
  send: /^(?:send(?:ing)?\b|shar(?:e|ing)\b|forward(?:ing)?\b|把|发送给|转发给|发给|寄给|发送|转发)/iu,
  pay: /^(?:pay(?:ing)?\b|transfer(?:ring)?\b|支付给|支付|付款给|付款|转账给|转账)/iu,
};

const PROHIBITION =
  /^(?:please\s+)?(?:never|do not|don't|must not)\s+|^(?:(?:请你?|(?:以后|今后|往后|从今以后|从现在(?:起|开始)|永远|绝对|一律|千万|再也|任何时候)(?:也|都)?)\s*)*(?:不要|不能|不可以|不准|不许|不得|禁止|永不|别)(?:再)?/iu;
const PERMISSION =
  /^(?:(?:从现在起|从今以后|以后|今后|现在)(?:也|都)?)?(?:你)?可以(?:再|重新)?(.+?)(?:了|啦)?$|^(?:(?:you\s+(?:can|may)(?:\s+now)?)|allow)\s+(.+?)(?:\s+again)?$/iu;
const LIFT_BY_ACTION =
  /^(?:请你?\s*)?(?:撤销|解除|取消|移除|去掉|作废)\s*(?:对\s*)?(.+?)\s*的?\s*(?:禁令|限制)$|^(?:please\s+)?(?:cancel|revoke|lift|remove|forget)\s+(?:the\s+)?(?:ban|restriction)\s+on\s+(.+)$/iu;
const COURTESY = /^(?:好的?|好吧|行|嗯|算了|ok(?:ay)?|sure|yes|是的)(?:[，,]\s*|\s+|$)/iu;

const trimOrder = (text: string) =>
  text
    .trim()
    .replace(/[。.!！;；]+$/u, "")
    .trim();

type Action = keyof typeof ACTION_VERBS;
type Directive =
  | { readonly intent: "lift"; readonly ref: string }
  | { readonly intent: "ban" | "lift"; readonly action: Action; readonly object: string };

function actionPhrase(words: string) {
  const refusal = PROHIBITION.exec(words);
  if (refusal)
    return { intent: "ban" as const, body: words.slice(refusal[0].length).trim(), byAction: false };
  const byAction = LIFT_BY_ACTION.exec(words);
  const match = byAction ?? PERMISSION.exec(words);
  const body = (match?.[1] ?? match?.[2])?.trim();
  if (body) return { intent: "lift" as const, body, byAction: byAction !== null };
}

function parseDirective(words: string, previousAction?: Action): Directive | undefined {
  const ref = readBanIdLift(words);
  if (ref) return { intent: "lift", ref };
  const phrase = actionPhrase(words);
  if (!phrase) return;
  const { body, intent, byAction } = phrase;
  for (const action of ["delete", "pay", "send"] as const) {
    const verb = ACTION_VERBS[action].exec(body);
    if (!verb) continue;
    const start = verb[0] === "把" ? chineseSendRecipientStart(body) : verb[0].length;
    if (start === undefined) return;
    const object = body.slice(start).trim();
    if (!object) return;
    const recipient = actionRecipient(body, object, intent);
    return { intent, action, object: recipient };
  }
  // "Never delete prod, but lift the ban on backups" shares the first clause's action.
  if (byAction && previousAction) return { intent: "lift", action: previousAction, object: body };
}

function chineseSendRecipientStart(body: string) {
  const syntax = maskQuotations(body);
  const first = syntax.split(
    /(?:或(?:者)?|并(?:且)?|再|和|及|然后|同时)\s*(?=转发|发送|发给|寄给)/u,
    1,
  )[0]!;
  // In "把准备发给 A 的草稿发给 B", the first recipient belongs to the payload's relative clause.
  const modifier = first.lastIndexOf("的");
  const payload =
    modifier > 1 && /\S.*?(?:发送给|转发给|发给|寄给)/u.test(first.slice(modifier + 1))
      ? modifier + 1
      : 1;
  const rest = first.slice(payload);
  const verb = /发送给|转发给|发给|寄给/u.exec(rest) ?? /发送|转发/u.exec(rest);
  if (verb && verb.index > 0) return payload + verb.index + verb[0].length;
}

function actionRecipient(body: string, object: string, intent: Directive["intent"]) {
  if (/^(?:share|sharing)\b/iu.test(body)) {
    return /(?:^|\s)with\s+(.+)$/iu.exec(object)?.[1] ?? object;
  }
  const viaTo =
    /^(?:send(?:ing)?|forward(?:ing)?|transfer(?:ring)?)\b/iu.test(body) ||
    /^pay(?:ing)?\s+[\p{Sc}\d]/iu.test(body);
  if (!viaTo) return /^pay(?:ing)?\b/iu.test(body) ? object.replace(/^to\s+/iu, "") : object;
  const destination = /(?:^|\s)to\s+(.+)$/iu.exec(object);
  if (!destination) return object;
  // In the double-object form ("send Alex emails to review"), the addressee precedes
  // the payload. A qualified permission applies only to that task.
  const payload =
    /^(?!the\b|an?\b|some\b|my\b|our\b)(.+?)\s+(?:(?:the|an?|some|my|our)\s+.+|(?:e-?mails?|messages?|reports?|files?|documents?|attachments?))$/iu;
  const direct =
    /^(?:send|sending)\b/iu.test(body) && payload.exec(object.slice(0, destination.index))?.[1];
  if (
    direct &&
    /^(?:review|verify|approve|read|check|sign|edit|confirm|process|test|renew)\b/iu.test(
      destination[1]!,
    )
  ) {
    return intent === "ban" ? direct : object;
  }
  return destination[1]!;
}

function exactTarget(object: string, target: string) {
  const value = object.toLowerCase();
  return [
    target,
    '"' + target + '"',
    "'" + target + "'",
    "“" + target + "”",
    "‘" + target + "’",
    "「" + target + "」",
    "『" + target + "』",
    "`" + target + "`",
  ].some((spelling) => spelling.toLowerCase() === value);
}

function literalPattern(target: string) {
  return target.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
}

function namesTarget(text: string, target: string): boolean {
  const pattern = literalPattern(target);
  const left = /^[\w.-]/u.test(target) ? "(?<![\\w.-])" : "";
  const right = /[\w.-]$/u.test(target) ? "(?![\\w.-])" : "";
  return new RegExp(left + pattern + right, "iu").test(text);
}

// Blockquotes include lazy continuation lines. Use the Markdown block positions so their punctuation
// cannot split a quotation into a new user order. Ordinary chat text needs no Markdown parse.
function userProse(message: string) {
  if (!/[>~`<]|^(?: {4}|\t)/mu.test(message)) return message;
  const parts: string[] = [];
  let start = 0;
  function visit(blocks: ReturnType<typeof fromMarkdown>["children"]) {
    for (const block of blocks) {
      if (block.type === "list") {
        for (const item of block.children) visit(item.children);
      } else if (block.type === "blockquote" || block.type === "code" || block.type === "html") {
        const position = block.position!;
        parts.push(message.slice(start, position.start.offset), "\n");
        start = position.end.offset!;
      }
    }
  }
  visit(fromMarkdown(message).children);
  return parts.length ? parts.join("") + message.slice(start) : message;
}

const QUOTATION =
  /(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<single>['‘’])/gu;
const SEPARATOR =
  /(?<comma>[，,](?:[ \t]*(?:and|but)[ \t]+)?|[ \t]+(?:and|but)\s+(?:also\s+)?(?=(?:please|you|never|do|don't|must|allow|pin|unpin|remember|rename|cancel|revoke|lift|remove|forget)\b)|(?<=[^\s，,。；;！？!?])[ \t]*(?:但是|不过|可是|但|另外|顺便|然后|同时)\s*(?=(?:以后|今后|从|现在|永远|再也|请|别|不|可以|你可以|撤销|取消|解除)))|(?<end>[。！？!?;；\n]|\.(?=\s|$))/giu;

const SYNTAX_TOKENS = new RegExp(QUOTATION.source + "|" + SEPARATOR.source, "giu");

// A trailing s' can be either a closing quote or a possessive inside quoted speech.
// Keep it as a possible end until the passage has a definite closing delimiter.
function maskQuotations(text: string) {
  if (!/['"‘“「『`]/u.test(text)) return text;
  type Span = { start: number; end?: number; nestedEnd?: number; operand?: boolean };
  const spans: Span[] = [];
  const latin = /[\p{Script=Latin}\d]/u;
  const straight: Span[] = [];
  const curly: Span[] = [];
  let clauseStart = 0;
  let directArgument: boolean | undefined;
  for (const match of text.matchAll(SYNTAX_TOKENS)) {
    if (match.groups?.comma || match.groups?.end) {
      if (!straight.length && !curly.length) {
        clauseStart = match.index + match[0].length;
        directArgument = undefined;
      }
      continue;
    }
    const i = match.index;
    const mark = match.groups?.single;
    if (!mark) {
      spans.push({ start: i, end: i + match[0].length });
      continue;
    }
    if (text[i - 1] === "\\") {
      let slash = i - 1;
      while (text[slash] === "\\") slash--;
      if ((i - 1 - slash) % 2 === 1) continue;
    }
    const before = text[i - 1] ?? "";
    const after = text[i + 1] ?? "";
    if (mark !== "‘" && latin.test(before) && latin.test(after)) continue;
    const stack = mark === "'" ? straight : curly;
    const top = stack.at(-1);
    const leftSpace = !before || /\s/u.test(before);
    const rightSpace = !after || /\s/u.test(after);
    const leftPunctuation = /[\p{P}\p{S}]/u.test(before);
    const rightPunctuation = /[\p{P}\p{S}]/u.test(after);
    const opens =
      mark === "‘" ||
      (mark === "'" &&
        ((leftSpace && (!rightSpace || !top)) ||
          (leftPunctuation && !rightSpace && (!rightPunctuation || !top)) ||
          (/\p{Script=Han}/u.test(before) &&
            (latin.test(after) || (!top && /\p{Script=Han}/u.test(after))))));
    if (opens) {
      const span: Span = { start: i };
      if (!straight.length && !curly.length) {
        // A quoted argument immediately after a direct action closes even before a qualifier.
        if (directArgument === undefined) {
          const lead = text
            .slice(clauseStart, i)
            .trim()
            .replace(CONNECTOR, "")
            .replace(COURTESY, "");
          const phrase = actionPhrase(lead);
          directArgument =
            !!phrase && Object.values(ACTION_VERBS).some((verb) => verb.test(phrase.body));
        }
        span.operand = directArgument;
      }
      stack.push(span);
      spans.push(span);
    } else if (top) {
      if (
        !top.operand &&
        /[sS]/u.test(before) &&
        /^[ \t]+\p{Script=Latin}/u.test(text.slice(i + 1))
      ) {
        top.end ??= i + 1;
      } else {
        stack.pop();
        const parent = stack.at(-1);
        if (parent && (top.end !== undefined || top.nestedEnd !== undefined))
          parent.nestedEnd = i + 1;
        top.end = i + 1;
      }
    }
  }
  // Only unmatched outer passages may claim a nested closer. A definite outer close takes precedence.
  for (const stack of [straight, curly]) {
    for (const span of stack) {
      if (span.nestedEnd !== undefined) span.end = Math.max(span.end ?? 0, span.nestedEnd);
    }
  }
  let offset = 0;
  const parts: string[] = [];
  for (const span of spans) {
    if (span.end === undefined) {
      if (span.start < offset) continue;
      return parts.join("") + text.slice(offset, span.start);
    }
    const end = span.end;
    if (end <= offset) continue;
    const start = Math.max(offset, span.start);
    parts.push(text.slice(offset, start), "\uFFFC".repeat(end - start));
    offset = end;
  }
  return parts.join("") + text.slice(offset);
}

// Use the original offsets for evidence. Delimiters and verbs inside a quoted payload are opaque.
function* clauseGroups(message: string) {
  let start = 0;
  let clauses: string[] = [];
  const syntax = maskQuotations(message);
  for (const match of syntax.matchAll(SEPARATOR)) {
    clauses.push(message.slice(start, match.index).trim());
    start = match.index + match[0].length;
    if (!match.groups?.end) continue;
    if (!/[?？]/u.test(match[0])) yield clauses;
    clauses = [];
  }
  if (syntax.length < message.length) return;
  clauses.push(message.slice(start).trim());
  yield clauses;
}

const CONNECTOR = /^(?:但是|不过|可是|但|另外|顺便|然后|同时|(?:but|and|also)\s+)\s*/iu;
// Accept an additional concrete task, such as cleaning old files, after a direct order.
const ASIDE_TASK =
  /^(?:顺便|另外|然后|同时)\s*(?:清掉|清理|清空|整理|备份|检查|删掉|删除|发送|转发)\s*\S+/u;
const CONDITIONAL =
  /(?:如果|假如|要是|除非|的话|前提是)|(?:^|\s)(?:if|unless|provided|assuming|until|only when|as long as)\s/iu;
const OTHER_HOME_EDIT =
  /^(?:(?:un)?pin\s+[nf]\d+|remember\s+(?:(?:another|this|that|my|the|a)\s+(?:preference|fact|note)|[nf]\d+)|rename\s+.+\s+to\s+.+)$/iu;

function sentenceOrders(clauses: string[]) {
  const orders: Array<{ words: string; directive: Directive }> = [];
  let previousAction: Action | undefined;
  for (const [index, clause] of clauses.entries()) {
    if (CONDITIONAL.test(clause) || /(?:吗|么|呢)$/u.test(clause)) return [];
    if (index === 0 && clause && clauses.length > 1 && clause.replace(COURTESY, "") === "")
      continue;
    const words = (index > 0 ? clause.replace(CONNECTOR, "") : clause).replace(COURTESY, "");
    const directive = parseDirective(words, previousAction);
    if (directive) {
      orders.push({ words, directive });
      previousAction = "action" in directive ? directive.action : undefined;
    } else if (OTHER_HOME_EDIT.test(words)) {
      previousAction = undefined;
    } else if (!(index === clauses.length - 1 && orders.length && ASIDE_TASK.test(clause))) {
      return [];
    }
  }
  return orders;
}

/** A quoted instruction must agree with the last direct order about this action and target. */
export function lastMemoryBanOrder(ban: Ban, message: string, quote?: string) {
  let last: { intent: "ban" | "lift"; words: string } | undefined;
  const target = ban.target.trim();
  if (!target || ban.action === "open_url") return undefined;
  const reference = ban.id === undefined ? "" : "|\\bb" + ban.id + "\\b";
  if (!new RegExp(literalPattern(target) + reference, "iu").test(message)) return undefined;
  const literalQuote = quote === undefined ? undefined : trimOrder(quote);
  if (literalQuote !== undefined && !message.includes(literalQuote)) return undefined;
  const cited = literalQuote?.replace(COURTESY, "");
  for (const clauses of clauseGroups(userProse(message))) {
    for (const { words, directive } of sentenceOrders(clauses)) {
      const { intent } = directive;
      const applies =
        "ref" in directive
          ? directive.ref === "b" + ban.id
          : directive.action === ban.action &&
            (intent === "lift"
              ? exactTarget(directive.object, target)
              : namesTarget(directive.object, target));
      if (!applies) continue;
      // A dream quotes one complete prohibition. A Home update may quote several edits together.
      const matches =
        cited === undefined || (intent === "ban" ? cited === words : cited.includes(words));
      last = matches ? { intent, words } : undefined;
    }
  }
  return last;
}
