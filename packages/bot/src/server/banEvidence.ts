import { parse } from "tldts";

import { banHost } from "./bans.ts";

const LABEL = String.raw`[\p{L}\p{M}\p{N}-]+?`;
const ADDR = String.raw`((?:https?://)?(?:${LABEL}(?:\.${LABEL})*?|\[[\da-f:]+\])(?::\d+)?(?:[/#?][^\s<>“”"‘’「」『』\x60，。！？；]*?)?)`;
const OPEN_ZH = "(?:打开|点开|访问|浏览|登录|进入)";
const NEVER_ZH = "(?:(?:以后|今后|往后|从现在(?:开始|起)|永远|绝对|再也|任何时候|一律)(?:也|都)?)+";
const REFUSAL_ZH = `(?:不要|不能|不可以|不准|不许|别|禁止)(?:再)?(?:用任何工具)?${OPEN_ZH}`;
const DIRECT_BANS = [
  String.raw`(?:请|千万)?不要再${OPEN_ZH}\s*${ADDR}`,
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
const BAN_GRAMMAR = DIRECT_BANS.map((body) => new RegExp(`^${body}\\s*(?:了|啦)?$`, "iu")).concat(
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
const COURTESY = /^(?:好的?|好吧|行|嗯|算了|ok(?:ay)?|sure|yes|是的)[\s，,、]*/iu;
const SENTENCE_END = /[。！；\n]+|[.!;](?=\s|$)/u;
const AMBIGUOUS_FILE_SUFFIX = /\.(?:md|rs|py|pl|sh|zip|mov|ai|ps)$/iu;

export interface BanOrder {
  readonly intent: "ban" | "lift";
  readonly host: string;
  readonly words: string;
}

function evidenceHost(address: string): string | null {
  if (/[?？吗呢]$/u.test(address)) return null;
  const host = banHost(address);
  if (host === null || /^https?:\/\//iu.test(address)) return host;
  if (AMBIGUOUS_FILE_SUFFIX.test(host)) return null;
  const domain = parse(host, { extractHostname: false });
  if (domain.isIp) return address.split(/[:/#?]/u)[0] === host ? host : null;
  // The reserved example/test namespaces also have no public suffix entry.
  if (
    (domain.isIcann && domain.domain) ||
    /\.(?:example|test|xn--0zwm56d|xn--g6w251d)$/u.test(host)
  )
    return host;
  return null;
}

const BAN_ID_LIFT =
  /^(?:(?:please\s+)?(?:cancel|revoke|lift|remove|forget)\s+(?:(?:the\s+)?ban\s+)?|(?:请你?\s*)?(?:撤销|解除|取消|作废|解禁|移除|去掉)\s*(?:对\s*)?(?:(?:禁令|限制)\s*)?|(?:annul\p{L}*|widerruf\p{L}*|aufheb\p{L}*|révoqu\p{L}*|retir\p{L}*|취소|отмен\p{L}*|upphäv\p{L}*)\s+)(b[1-9]\d*|b?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\s*(?:的\s*)?(?:禁令|限制))?$/iu;

/** An ID lift is a complete Home order, just like an order naming the site. */
export function readBanIdLift(text: string): string | null {
  const words = text
    .trim()
    .replace(/[。！!.]$/u, "")
    .trim()
    .replace(COURTESY, "");
  return BAN_ID_LIFT.exec(words)?.[1]?.toLowerCase() ?? null;
}

export function siteOrderLanguage(rule: string) {
  const words = rule
    .trim()
    .replace(/[。！!.]+$/u, "")
    .replace(COURTESY, "");
  return SITE_ORDERS.find((order) => order.ban.test(words) || order.lift.test(words))?.language;
}

function sentenceOrder(words: string, body: string): BanOrder | null {
  for (const [intent, grammars] of [
    ["ban", BAN_GRAMMAR],
    ["lift", LIFT_GRAMMAR],
  ] as const) {
    for (const grammar of grammars) {
      const address = grammar.exec(body)?.[1];
      if (address === undefined) continue;
      const host = evidenceHost(address);
      return host === null ? null : { intent, host, words };
    }
  }
  return null;
}

export function readBanOrders(text: string): ReadonlyArray<BanOrder> {
  const orders: BanOrder[] = [];
  for (const sentence of text.split(SENTENCE_END)) {
    const words = sentence.trim();
    const body = words.replace(COURTESY, "");
    if (!body) continue;
    const order = sentenceOrder(words, body);
    if (order === null || (orders.length > 0 && order.intent !== orders[0]?.intent)) return [];
    orders.push(order);
  }
  return orders;
}
