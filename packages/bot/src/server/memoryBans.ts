import { fromMarkdown } from "mdast-util-from-markdown";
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
const LIFT_BY_ID =
  /^(?:(?:please\s+)?(?:cancel|revoke|lift|remove|forget)\s+(?:(?:the\s+)?ban\s+)?|(?:请你?\s*)?(?:撤销|解除|取消|作废|解禁|移除|去掉)\s*(?:对\s*)?(?:(?:禁令|限制)\s*)?|(?:annul\p{L}*|widerruf\p{L}*|aufheb\p{L}*|révoqu\p{L}*|retir\p{L}*|취소|отмен\p{L}*|upphäv\p{L}*)\s+)(b[1-9]\d*)(?:\s*(?:的\s*)?(?:禁令|限制))?$/iu;
const COURTESY = /^(?:好的?|好吧|行|嗯|算了|ok(?:ay)?|sure|yes|是的)(?:[，,]\s*|\s+)/iu;

const trimOrder = (text: string) =>
  text
    .trim()
    .replace(/[。.!！;；]+$/u, "")
    .trim();

function actionObject(action: keyof typeof ACTION_VERBS, directive: string) {
  const body = directive.trim();
  const verb = ACTION_VERBS[action].exec(body);
  return verb ? body.slice(verb[0].length).trim() : null;
}

function permitsTarget(action: keyof typeof ACTION_VERBS, directive: string, target: string) {
  const object = actionObject(action, directive);
  if (object === null) return false;
  const recipient = /^(?:share|sharing)\b/iu.test(directive)
    ? /(?:^|\s)with\s+(.+)$/iu.exec(object)?.[1]
    : /^(?:send|sending|forward|forwarding|transfer|transferring)\b/iu.test(directive) ||
        /^pay(?:ing)?\s+[\p{Sc}\d]/iu.test(directive)
      ? /(?:^|\s)to\s+(.+)$/iu.exec(object)?.[1]
      : /^to\s+(.+)$/iu.exec(object)?.[1];
  const value = (recipient ?? object).toLowerCase();
  return [
    target,
    '"' + target + '"',
    "'" + target + "'",
    "“" + target + "”",
    "「" + target + "」",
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

function orderIntent(ban: Ban, words: string) {
  const target = ban.target.trim();
  if (!target || ban.action === "open_url") return;
  const refusal = PROHIBITION.exec(words);
  if (refusal) {
    const object = actionObject(ban.action, words.slice(refusal[0].length));
    if (object !== null && namesTarget(object, target)) return "ban";
    return;
  }
  const liftId = LIFT_BY_ID.exec(words)?.[1];
  if (liftId) return liftId.toLowerCase() === "b" + ban.id ? "lift" : undefined;
  const permission = PERMISSION.exec(words) ?? LIFT_BY_ACTION.exec(words);
  const directive = permission?.[1] ?? permission?.[2];
  if (directive && permitsTarget(ban.action, directive.trim(), target)) {
    return "lift";
  }
}

function orderClauses(ban: Ban, sentence: string) {
  const text = trimOrder(sentence);
  if (/[?？]|(?:吗|么|呢)$/u.test(text)) return [];
  const words = text.replace(COURTESY, "");
  // Home can combine named memory edits in one request, e.g. "pin n1 and cancel b2".
  if (/["“”‘’「」『』`]|(?<![\p{Script=Latin}\d])'/u.test(words)) return [words];
  const edits = words.split(/,\s*|\s+and\s+/iu);
  if (
    edits.length > 1 &&
    edits.every((edit) =>
      /^(?:pin|unpin|remember|rename|cancel|revoke|lift|remove|forget)\s+/iu.test(edit),
    )
  ) {
    return edits;
  }
  const clauses = words.split(/[，,]\s*/u);
  if (clauses.length === 1) return [words];
  if (
    clauses.every(
      (part) =>
        PROHIBITION.test(part) ||
        PERMISSION.test(part) ||
        LIFT_BY_ACTION.test(part) ||
        LIFT_BY_ID.test(part),
    )
  ) {
    return clauses;
  }
  const additions = words.split(/[，,]\s*(?:顺便|另外|然后|同时)\s*/u);
  return additions.length > 1 && orderIntent(ban, additions[0]!) ? additions : [words];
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

// Preserve quoted filenames in a direct order, and keep punctuation inside quotations from starting an order.
function* sentences(message: string) {
  const boundary =
    /(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)|“[^”]*(?:”|$)|‘(?:[^’]|(?<=\p{Script=Latin})’(?=\p{Script=Latin}))*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<![\p{Script=Latin}\d])'(?:\\[\s\S]|[^'\\]|(?<=\p{Script=Latin})'(?=\p{Script=Latin}))*(?:'|$)|(?<end>[。！？!?;；\n]|\.(?=\s|$))/gu;
  let start = 0;
  for (const match of message.matchAll(boundary)) {
    if (!match.groups?.end) continue;
    const end = match.index + match[0].length;
    yield message.slice(start, end);
    start = end;
  }
  yield message.slice(start);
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
  for (const sentence of sentences(userProse(message))) {
    for (const words of orderClauses(ban, sentence)) {
      const intent = orderIntent(ban, words);
      if (!intent) continue;
      // A dream quotes one complete prohibition. A Home update may quote several edits together.
      const matches =
        cited === undefined || (intent === "ban" ? cited === words : cited.includes(words));
      last = matches ? { intent, words } : undefined;
    }
  }
  return last;
}
