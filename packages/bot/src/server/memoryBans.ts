import { readBanIdLift } from "./banEvidence.ts";
import type { MemoryBan } from "./memoryStore.ts";

type Ban = Pick<MemoryBan, "action" | "target"> & { readonly id?: number };

const ACTION_VERBS = {
  delete: /^(?:delet(?:e|ing)\b|remov(?:e|ing)\b|eras(?:e|ing)\b|删除|移除|删掉|删)/iu,
  send: /^(?:send(?:ing)?\b|shar(?:e|ing)\b|forward(?:ing)?\b|(?:把[^，,。；;！？!?]+?)?(?:发送给|发送|转发给|转发|发给|寄给))/iu,
  pay: /^(?:pay(?:ing)?\b|transfer(?:ring)?\b|支付给|支付|付款给|付款|转账给|转账)/iu,
};

const PROHIBITION =
  /^(?:please\s+)?(?:never|do not|don't|must not)\s+|^(?:请你?\s*)?(?:(?:以后|今后|往后|从今以后|从现在(?:起|开始)|永远|绝对|一律|千万|再也|任何时候)(?:也|都)?\s*)*(?:不要|不能|不可以|不准|不许|不得|禁止|永不|别)(?:再)?/iu;
const PERMISSION =
  /^(?:(?:从现在起|从今以后|以后|今后|现在)(?:也|都)?)?(?:你)?可以(?:再|重新)?(.+?)(?:了|啦)?$|^(?:(?:you\s+(?:can|may)(?:\s+now)?)|allow)\s+(.+?)(?:\s+again)?$/iu;
const LIFT_BY_ACTION =
  /^(?:请你?\s*)?(?:撤销|解除|取消|移除|去掉|作废)\s*(?:对\s*)?(.+?)\s*的?\s*(?:禁令|限制)$|^(?:please\s+)?(?:cancel|revoke|lift|remove|forget)\s+(?:the\s+)?(?:ban|restriction)\s+on\s+(.+)$/iu;
const COURTESY = /^(?:好的?|好吧|行|嗯|算了|ok(?:ay)?|sure|yes|是的)(?:[，,]\s*|\s+)/iu;

const trimOrder = (text: string) =>
  text
    .trim()
    .replace(/[。.!！;；]+$/u, "")
    .trim();

function actionTarget(action: keyof typeof ACTION_VERBS, directive: string) {
  const body = directive.trim();
  const verb = ACTION_VERBS[action].exec(body);
  if (verb === null) return null;
  const object = body.slice(verb[0].length).trim();
  const target = action === "delete" ? object : object.replace(/^(?:.*?\s+)?(?:to|with)\s+/iu, "");
  const literal = /^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」|`([^`]+)`)$/u.exec(target);
  return literal?.slice(1).find((value) => value !== undefined) ?? target;
}

function namesTarget(text: string, target: string): boolean {
  const pattern = target.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
  const left = /^[\w.-]/u.test(target) ? "(?<![\\w.-])" : "";
  const right = /[\w.-]$/u.test(target) ? "(?![\\w.-])" : "";
  return new RegExp(left + pattern + right, "iu").test(text);
}

function orderIntent(ban: Ban, words: string) {
  const target = ban.target.trim();
  if (!target || ban.action === "open_url") return;
  const refusal = PROHIBITION.exec(words);
  if (refusal) {
    const object = actionTarget(ban.action, words.slice(refusal[0].length));
    if (object !== null && namesTarget(object, target)) return "ban";
    return;
  }
  const liftId =
    readBanIdLift(words) ??
    /^(?:forget|annul\p{L}*|widerruf\p{L}*|aufheb\p{L}*|révoqu\p{L}*|retir\p{L}*|취소|отмен\p{L}*|upphäv\p{L}*)\s+(b[1-9]\d*)$/iu.exec(
      words,
    )?.[1];
  if (liftId) return liftId.toLowerCase() === "b" + ban.id ? "lift" : undefined;
  const permission = PERMISSION.exec(words) ?? LIFT_BY_ACTION.exec(words);
  const directive = permission?.[1] ?? permission?.[2];
  if (directive && actionTarget(ban.action, directive)?.toLowerCase() === target.toLowerCase()) {
    return "lift";
  }
}

function orderClauses(ban: Ban, sentence: string) {
  const text = trimOrder(sentence);
  if (/[?？]|(?:吗|么|呢)$/u.test(text)) return [];
  const words = text.replace(COURTESY, "");
  // Home can combine named memory edits in one request, e.g. "pin n1 and cancel b2".
  if (/["“”‘’「」『』`]/u.test(words)) return [words];
  const edits = words.split(/,\s*|\s+and\s+/iu);
  if (
    edits.length > 1 &&
    edits.every((edit) =>
      /^(?:pin|unpin|remember|rename|cancel|revoke|lift|remove|forget)\s+/iu.test(edit),
    )
  ) {
    return edits;
  }
  const clauses = words.split(/[，,]\s*(?:顺便|另外|然后|同时)\s*/u);
  return clauses.length > 1 && orderIntent(ban, clauses[0]!) ? clauses : [words];
}

// Preserve quoted filenames in a direct order, and keep punctuation inside quotations from starting an order.
function* sentences(message: string) {
  const boundary =
    /```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|([。！？!?;；\n]|\.(?=\s|$))/gu;
  let start = 0;
  for (const match of message.matchAll(boundary)) {
    if (!match[1]) continue;
    const end = match.index + match[0].length;
    yield message.slice(start, end);
    start = end;
  }
  yield message.slice(start);
}

/** A quoted instruction must agree with the last direct order about this action and target. */
export function lastMemoryBanOrder(ban: Ban, message: string, quote?: string) {
  let last: "ban" | "lift" | undefined;
  const literalQuote = quote === undefined ? undefined : trimOrder(quote);
  if (literalQuote !== undefined && !message.includes(literalQuote)) return undefined;
  const cited = literalQuote?.replace(COURTESY, "");
  for (const sentence of sentences(message)) {
    for (const words of orderClauses(ban, sentence)) {
      const intent = orderIntent(ban, words);
      if (!intent) continue;
      // A dream quotes one complete prohibition. A Home update may quote several edits together.
      const matches =
        cited === undefined || (intent === "ban" ? cited === words : cited.includes(words));
      last = matches ? intent : undefined;
    }
  }
  return last;
}
