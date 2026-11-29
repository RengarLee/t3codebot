import { banHost } from "./bans.ts";
import type { BotHostThreadMessage } from "./host.ts";
import type { BotBanRecord } from "./memoryStore.ts";

// A ban or a lift changes what the program lets sessions do, so neither rests on the model's word.
// Each must cite one of the user's own messages, and the words of that message are checked here.

const ADDR = String.raw`([a-z0-9][a-z0-9.:/_%?#=&~+-]*\.[a-z0-9][a-z0-9.:/_%#=&~+-]*)`;
const ADDRESS = new RegExp(ADDR, "giu");
const OPEN_ZH = "(?:打开|点开|访问|浏览|登录|进入)";
const NEVER_ZH = "(?:以后|今后|往后|从现在(?:开始|起)|永远|绝对|再也|任何时候|一律)+";
const REFUSAL_ZH = `(?:不要|不能|不可以|不准|不许|别|禁止)(?:再)?(?:用任何工具)?${OPEN_ZH}`;
const DIRECT_BANS = [
  String.raw`(?:请\s*)?(?:记住[，,：:\s]*)?(?:你\s*)?${NEVER_ZH}\s*${REFUSAL_ZH}\s*${ADDR}`,
  String.raw`${ADDR}\s*${NEVER_ZH}\s*${REFUSAL_ZH}`,
  String.raw`(?:please\s+)?(?:never|(?:from now on,?\s+(?:don't|do not)|(?:don't|do not) ever))\s+(?:open|visit|go to|load|browse)\s+${ADDR}(?:\s+again)?`,
];
// Each supported language has a direct order and its reverse. The address must be the object.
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

// A lift is the whole message and nothing else, so a question, a quote, an "if" or a "not" never
// reads as one. Only a short courtesy word may come before it.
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

const SITE_PREFERENCE = new RegExp(
  String.raw`^(?:用户|我)?不想(?:再)?(?:打开|访问)\s*${ADDR}$`,
  "iu",
);
// Words that make a "never" something other than the user's own standing order.
const NOT_AN_ORDER =
  /[?？“”"‘「」『』`]|吗|呢|如果|要是|假如|万一|除非|是不是|有没有|\bif\b|\bunless\b|\bwhether\b|\bsaid\b|说过|说了/iu;
const SENTENCE_END = /[。！？!?；;\n]+|\.(?=\s|$)/u;
const RULE_MAX_CHARS = 200;

export type BanIntent = "ban" | "lift";

/** One message changes one site's ban at most once, however often it is cited. */
export const usedKey = (messageId: string, host: string) => `${messageId} ${host}`;

// Hosts compare exactly as `banHost` gives them: www.example.com is narrower than example.com.
const hostsIn = (sentence: string) => [
  ...new Set((sentence.match(ADDRESS) ?? []).flatMap((address) => banHost(address) ?? [])),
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
  return SITE_ORDERS.find((order) => order.ban.test(rule.trim().replace(TRAILING, "")))?.language;
}

/** What one message of the user's says about `host`, or null when it is not plain about it. */
export function userIntent(
  text: string,
  host: string,
): { readonly intent: BanIntent; readonly words: string } | null {
  const words = text.trim().slice(0, RULE_MAX_CHARS);
  if (liftedHost(text) === host) return { intent: "lift", words };
  // Checked on the whole message, before splitting drops a "?" or loses an "if".
  if (NOT_AN_ORDER.test(text)) return null;
  const sentences = text.split(SENTENCE_END).map((sentence) => sentence.trim());
  const ban = sentences.findLast((sentence) => isBanSentence(sentence, host));
  return ban === undefined ? null : { intent: "ban", words: ban.slice(0, RULE_MAX_CHARS) };
}

/** Typed by the person; Home's own notes, dispatches and tool results never count. */
const isUserWords = (message: BotHostThreadMessage) =>
  message.role === "user" && message.createdBy === "user";

export interface BanEvidenceThread {
  readonly threadId: string;
  readonly messages: ReadonlyArray<BotHostThreadMessage>;
}

/**
 * The user's words in `messageId` when they say `want` about `host`, are the user's latest word
 * on that site in every thread given, and have not changed a ban before; null otherwise.
 */
export function verifyEvidence(
  threads: ReadonlyArray<BanEvidenceThread>,
  cited: { readonly threadId: string; readonly messageId: string },
  host: string,
  want: BanIntent,
  used: ReadonlySet<string>,
): string | null {
  if (used.has(usedKey(cited.messageId, host))) return null;
  let words: string | null = null;
  for (const thread of threads) {
    const latest = thread.messages
      .filter(isUserWords)
      .flatMap((message) => {
        const said = userIntent(message.text, host);
        return said === null ? [] : [{ id: message.id, ...said }];
      })
      .at(-1);
    if (latest === undefined) continue;
    // Words that go the other way anywhere leave the order unknown, so nothing changes.
    if (latest.intent !== want) return null;
    if (thread.threadId === cited.threadId && latest.id === cited.messageId) words = latest.words;
  }
  return words;
}

/** The person's newest message, even after Bot answered it or a notice arrived. */
export const latestUserWords = (messages: ReadonlyArray<BotHostThreadMessage>) =>
  messages.findLast(isUserWords);

/** True when a message plainly bans or allows some site. */
const quotedLift = (text: string) =>
  /^(?:解除禁令|remove rule)\s*[:：]\s*(.+)$/iu.exec(text.trim())?.[1]?.trim();

export const speaksToBans = (text: string) =>
  quotedLift(text) !== undefined || hostsIn(text).some((host) => userIntent(text, host) !== null);

/** The sites a message plainly asks never to open. */
export const sitesBannedIn = (text: string) =>
  hostsIn(text).filter((host) => userIntent(text, host)?.intent === "ban");

/** A memory that holds the same "never open" as a lifted ban, which must go with it. */
export function isRefusalOf(
  text: string,
  ban: Pick<BotBanRecord, "rule" | "action">,
  host: string,
) {
  if (text.trim() === ban.rule.trim()) return true;
  if (ban.action !== "open_url") return false;
  const address = SITE_PREFERENCE.exec(text.trim().replace(TRAILING, ""))?.[1];
  return (
    userIntent(text, host)?.intent === "ban" || (address !== undefined && banHost(address) === host)
  );
}

/** Bans the user's newest Home message lifts; a used message lifts nothing again. */
export function liftsInLatestHomeMessage(
  messages: ReadonlyArray<BotHostThreadMessage>,
  bans: ReadonlyArray<BotBanRecord>,
  used: ReadonlySet<string>,
  messageId?: string,
): { readonly messageId: string; readonly bans: ReadonlyArray<BotBanRecord> } | null {
  const latest =
    messageId === undefined
      ? latestUserWords(messages)
      : messages.find((message) => message.id === messageId && isUserWords(message));
  if (latest === undefined) return null;
  const exact = quotedLift(latest.text);
  const lifted = bans.filter((ban) => {
    if (exact === ban.rule && latestUserWords(messages)?.id === latest.id) {
      return !used.has(usedKey(latest.id, banHost(ban.target) ?? ban.target));
    }
    const host = ban.action === "open_url" ? banHost(ban.target) : null;
    return (
      host !== null &&
      !used.has(usedKey(latest.id, host)) &&
      !messages
        .slice(messages.indexOf(latest) + 1)
        .some((message) => isUserWords(message) && userIntent(message.text, host) !== null) &&
      userIntent(latest.text, host)?.intent === "lift"
    );
  });
  return lifted.length === 0 ? null : { messageId: latest.id, bans: lifted };
}
