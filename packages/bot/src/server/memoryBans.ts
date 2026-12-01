import type { MemoryBan } from "./memoryStore.ts";

const ACTION_VERBS = {
  delete: /^(?:delete\b|remove\b|erase\b|删除|移除|删)/iu,
  send: /^(?:send\b|share\b|forward\b|(?:把[^，,。；;！？!?]+?)?(?:发送给|发送|转发给|转发|发给|寄给))/iu,
  pay: /^(?:pay\b|transfer\b|支付给|支付|付款给|付款|转账给|转账)/iu,
};

function namesTarget(text: string, target: string): boolean {
  if (!target.trim()) return false;
  const pattern = target.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
  const left = /^[\w.-]/u.test(target) ? "(?<![\\w.-])" : "";
  const right = /[\w.-]$/u.test(target) ? "(?![\\w.-])" : "";
  return new RegExp(left + pattern + right, "iu").test(text);
}

export function isBanInstruction(
  action: MemoryBan["action"],
  rule: string,
  target: string,
): boolean {
  if (action === "open_url" || /[?？]|(?:吗|么)[。！!]?$/u.test(rule)) return false;
  const command = rule.match(
    /^(?:please\s+)?(?:never|do not|don't|must not)\s+(.+)|^(?:请你?|以后|永远|绝对|一律|千万|任何时候都)*(?:不要|不能|不许|不得|禁止|永不|别)(?:再)?(.+)/iu,
  );
  const directive = (command?.[1] ?? command?.[2])?.trim();
  if (!directive) return false;
  const verb = directive.match(ACTION_VERBS[action]);
  return (
    !!verb && namesTarget(directive.slice(verb[0].length).replace(/[。.!！;；]$/u, ""), target)
  );
}

export function explicitlyLiftsBan(
  ban: Pick<MemoryBan, "action" | "target"> & { readonly id?: number },
  quote: string,
  message: string,
): boolean {
  if (ban.action === "open_url") return false;
  const quoted = quote.trim().toLowerCase();
  const statement = message.trim().toLowerCase();
  // An affirmative substring can also come from a question or a refusal.
  if (/[?？]|(?:吗|么)[。！!]?$/u.test(statement)) return false;
  const permission = statement.match(
    /^(?:从现在起|从今以后|以后|今后|现在)(?:都)?可以(.+?)了[。.!！]?$/u,
  );
  if (permission) {
    const directive = permission[1]!.trim();
    const verb = directive.match(ACTION_VERBS[ban.action]);
    return (
      !!verb &&
      directive.slice(verb[0].length).trim() === ban.target.trim().toLowerCase() &&
      namesTarget(quoted, ban.target)
    );
  }
  if (
    /(?:do not|don't|never|不要|不可|不许|别|不能)\s*(?:再)?(?:cancel|revoke|lift|remove|allow|撤销|解除|取消|解禁|移除|作废)/iu.test(
      statement,
    )
  )
    return false;
  const id = ban.id === undefined ? null : "b" + ban.id;
  const named =
    (id !== null && Array.from(quoted.matchAll(/\bb\d+\b/gu), (match) => match[0]).includes(id)) ||
    namesTarget(quoted.replace(/[。.!！]$/u, ""), ban.target);
  return (
    named &&
    /撤销|解除|取消|移除|作废|解禁|\b(?:cancel|revoke|lift|remove|forget|allow)\b|annul|widerruf|aufheb|révoqu|retir|취소|отмен|upphäv/iu.test(
      quoted,
    )
  );
}
