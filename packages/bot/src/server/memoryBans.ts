import { fromMarkdown } from "mdast-util-from-markdown";
import { readBanIdLift } from "./banEvidence.ts";
import type { MemoryBan } from "./memoryStore.ts";

type Ban = Pick<MemoryBan, "action" | "target"> & { readonly id?: number };

const ACTION_VERBS = {
  delete: /^(?:delet(?:e|ing)\b|remov(?:e|ing)\b|eras(?:e|ing)\b|删除|移除|删掉|删)/iu,
  send: /^(?:send(?:ing)?\b|shar(?:e|ing)\b|forward(?:ing)?\b|(?:把[^，,。；;！？!?]+?)?(?:发送给|发送|转发给|转发|发给|寄给))/iu,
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

function parseDirective(words: string, previousAction?: Action): Directive | undefined {
  const ref = readBanIdLift(words);
  if (ref) return { intent: "lift", ref };
  const refusal = PROHIBITION.exec(words);
  const byAction = LIFT_BY_ACTION.exec(words);
  const permission = byAction ?? PERMISSION.exec(words);
  const body = (
    refusal ? words.slice(refusal[0].length) : (permission?.[1] ?? permission?.[2])
  )?.trim();
  if (!body) return;
  const intent = refusal ? "ban" : "lift";
  for (const action of ["delete", "pay", "send"] as const) {
    const verb = ACTION_VERBS[action].exec(body);
    if (!verb) continue;
    const object = body.slice(verb[0].length).trim();
    if (!object) return;
    const recipient = /^(?:share|sharing)\b/iu.test(body)
      ? /(?:^|\s)with\s+(.+)$/iu.exec(object)?.[1]
      : /^(?:send(?:ing)?|forward(?:ing)?|transfer(?:ring)?)\b/iu.test(body) ||
          /^pay(?:ing)?\s+[\p{Sc}\d]/iu.test(body)
        ? /(?:^|\s)to\s+(.+)$/iu.exec(object)?.[1]
        : action !== "delete"
          ? /^to\s+(.+)$/iu.exec(object)?.[1]
          : undefined;
    return { intent, action, object: recipient ?? object };
  }
  // "Never delete prod, but lift the ban on backups" shares the first clause's action.
  if (byAction && previousAction) return { intent: "lift", action: previousAction, object: body };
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

const QUOTED_TEXT =
  /(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|“[^”]*(?:”|$)|‘(?:[^’]|(?<=\p{Script=Latin})’(?=\p{Script=Latin})|(?<=s)’(?=[ \t]+(?!(?:again|and|but|then)\b)[a-z]))*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<![\p{Script=Latin}\d])'(?:\\[\s\S]|[^'\\]|(?<=\p{Script=Latin})'(?=\p{Script=Latin})|(?<=s)'(?=[ \t]+(?!(?:again|and|but|then)\b)[a-z]))*(?:'|$)/iu;
const SEPARATOR =
  /(?<comma>[，,](?:[ \t]*(?:and|but)[ \t]+)?|[ \t]+(?:and|but)\s+(?=(?:please|you|never|do|don't|must|allow|pin|unpin|remember|rename|cancel|revoke|lift|remove|forget)\b))|(?<end>[。！？!?;；\n]|\.(?=\s|$))/iu;
const CLAUSE_TOKENS = new RegExp(QUOTED_TEXT.source + "|" + SEPARATOR.source, "giu");

// Quoted targets retain their spelling and punctuation. Only separators in the user's own prose
// can introduce another directive, including inside a Markdown paragraph containing inline code.
function* clauseGroups(message: string) {
  let start = 0;
  let clauses: string[] = [];
  for (const match of message.matchAll(CLAUSE_TOKENS)) {
    if (!match.groups?.comma && !match.groups?.end) continue;
    clauses.push(message.slice(start, match.index).trim());
    start = match.index + match[0].length;
    if (!match.groups.end) continue;
    if (!/[?？]/u.test(match[0])) yield clauses;
    clauses = [];
  }
  clauses.push(message.slice(start).trim());
  yield clauses;
}

const CONNECTOR = /^(?:但是|不过|可是|但|另外|顺便|然后|同时|(?:but|and|also)\s+)\s*/iu;
const ASIDE = /^(?:顺便|另外|然后|同时)/u;
const CONDITIONAL =
  /(?:如果|假如|要是|除非|的话|前提是)|(?:^|\s)(?:if|unless|provided|assuming|until|only when|as long as)\s/iu;
const OTHER_HOME_EDIT = /^(?:(?:un)?pin\s+[nf]\d+|remember\s+.+|rename\s+.+\s+to\s+.+)$/iu;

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
    } else if (!(index === clauses.length - 1 && orders.length && ASIDE.test(clause))) {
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
