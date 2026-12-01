import { banHost } from "./bans.ts";

const ADDR = String.raw`([a-z0-9][a-z0-9.:/_%?#=&~+-]*\.[a-z0-9][a-z0-9.:/_%#=&~+-]*)`;
const ADDRESS = new RegExp(ADDR, "giu");
const OPEN_ZH = "(?:打开|点开|访问|浏览|登录|进入)";
const NEVER_ZH = "(?:(?:以后|今后|往后|从现在(?:开始|起)|永远|绝对|再也|任何时候|一律)(?:也|都)?)+";
const REFUSAL_ZH = `(?:不要|不能|不可以|不准|不许|别|禁止)(?:再)?(?:用任何工具)?${OPEN_ZH}`;
const DIRECT_BANS = [
  String.raw`(?:请\s*)?(?:记住[，,：:\s]*)?(?:你\s*)?${NEVER_ZH}\s*${REFUSAL_ZH}\s*${ADDR}`,
  String.raw`${ADDR}\s*${NEVER_ZH}\s*${REFUSAL_ZH}`,
  String.raw`(?:please\s+)?(?:never|(?:from now on,?\s+(?:don't|do not)|(?:don't|do not) ever))\s+(?:open|visit|go to|load|browse)\s+${ADDR}(?:\s+again)?`,
];
const SITE_ORDERS = [
  [
    "de",
    String.raw`(?:öffne|besuche)\s+${ADDR}\s+(?:nie|niemals)(?:\s+wieder)?`,
    String.raw`du darfst\s+${ADDR}\s+wieder öffnen`,
  ],
  [
    "es",
    String.raw`nunca (?:abras|visites)\s+${ADDR}`,
    String.raw`(?:ya )?puedes abrir\s+${ADDR}(?: de nuevo)?`,
  ],
  [
    "fr",
    String.raw`(?:n['’]ouvre|ne visite) jamais\s+${ADDR}`,
    String.raw`tu peux (?:à nouveau |de nouveau )?ouvrir\s+${ADDR}`,
  ],
  [
    "ja",
    String.raw`${ADDR}\s*(?:を|は)(?:今後)?(?:絶対に|二度と)開かないで(?:ください)?`,
    String.raw`${ADDR}\s*を(?:また|再び)?開いて(?:も)?(?:いい|よい)(?:です)?`,
  ],
  [
    "ko",
    String.raw`${ADDR}\s*(?:을|를)?\s*(?:절대|다시는)\s*열지\s*(?:마세요|마)`,
    String.raw`${ADDR}\s*(?:을|를)?\s*(?:다시\s*)?열어도\s*(?:돼요|됩니다|돼)`,
  ],
  [
    "pt",
    String.raw`nunca (?:abra|visite)\s+${ADDR}`,
    String.raw`(?:já )?pode abrir\s+${ADDR}(?: (?:de novo|novamente))?`,
  ],
  [
    "ru",
    String.raw`никогда не (?:открывай|посещай)\s+${ADDR}`,
    String.raw`(?:теперь )?можно (?:снова )?открывать\s+${ADDR}`,
  ],
  ["sv", String.raw`(?:öppna|besök) aldrig\s+${ADDR}`, String.raw`du får öppna\s+${ADDR}\s+igen`],
].map(([language, ban, lift]) => ({
  language,
  ban: new RegExp(`^${ban}$`, "iu"),
  lift: new RegExp(`^${lift}$`, "iu"),
}));
const BAN_GRAMMAR = DIRECT_BANS.map((body) => new RegExp(`^${body}$`, "iu")).concat(
  SITE_ORDERS.map((order) => order.ban),
);

const LIFT_GRAMMAR = [
  String.raw`(?:现在|以后|从现在(?:开始|起))?\s*(?:你|bot)?\s*(?:可以|能|允许|准许?)\s*(?:你)?\s*(?:再|重新)?\s*(?:打开|点开|访问|浏览|登录|进入|用)\s*${ADDR}`,
  String.raw`(?:解除|取消|撤销|去掉)\s*(?:对\s*)?${ADDR}\s*的?\s*(?:禁令|禁止|限制|屏蔽|封禁)`,
  String.raw`${ADDR}\s*(?:解禁|(?:现在)?(?:可以|能)(?:再)?(?:打开|访问|用))`,
  String.raw`(?:(?:you|bot)\s+)?(?:can|may)\s+(?:now\s+)?(?:open|visit|browse|use)\s+${ADDR}(?:\s+(?:again|now))?`,
  String.raw`(?:unban|unblock|allow)\s+${ADDR}(?:\s+again)?`,
]
  .map((body) => new RegExp(String.raw`^${body}\s*(?:了|啦)?$`, "iu"))
  .concat(SITE_ORDERS.map((order) => order.lift));
const COURTESY = /^(?:好的?|好吧|行|嗯|ok(?:ay)?|sure|yes|是的)[\s，,、]*/iu;
const TRAILING = /[\s。！!.~～]+$/u;

const NOT_AN_ORDER =
  /[?？“”"‘「」『』`]|吗|呢|如果|要是|假如|万一|除非|是不是|有没有|\bif\b|\bunless\b|\bwhether\b|\bsaid\b|说过|说了/iu;
const SENTENCE_END = /[。！？!?；;\n]+|\.(?=\s|$)/u;

export interface BanOrder {
  readonly intent: "ban" | "lift";
  readonly host: string;
  readonly words: string;
}

const hostsIn = (text: string) => [
  ...new Set((text.match(ADDRESS) ?? []).flatMap((address) => banHost(address) ?? [])),
];

function liftedHost(text: string): string | null {
  const body = text.trim().replace(TRAILING, "").replace(COURTESY, "");
  for (const grammar of LIFT_GRAMMAR) {
    const address = grammar.exec(body)?.[1];
    if (address !== undefined) return banHost(address);
  }
  return null;
}

function isBanSentence(sentence: string, host: string): boolean {
  return BAN_GRAMMAR.some((grammar) => {
    const address = grammar.exec(sentence)?.[1];
    return address !== undefined && banHost(address) === host;
  });
}

export function siteOrderLanguage(rule: string) {
  const words = rule.trim().replace(TRAILING, "");
  return SITE_ORDERS.find((order) => order.ban.test(words) || order.lift.test(words))?.language;
}

function orderFor(text: string, host: string): BanOrder | null {
  if (liftedHost(text) === host) {
    return { intent: "lift", host, words: text.trim() };
  }
  if (NOT_AN_ORDER.test(text)) return null;
  const sentences = text.split(SENTENCE_END).map((sentence) => sentence.trim());
  const ban = sentences.findLast((sentence) => isBanSentence(sentence, host));
  return ban === undefined ? null : { intent: "ban", host, words: ban };
}

/** The sites one message of the user's plainly bans or allows again, with the words that say so. */
export const readBanOrders = (text: string): ReadonlyArray<BanOrder> =>
  hostsIn(text).flatMap((host) => orderFor(text, host) ?? []);
