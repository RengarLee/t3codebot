import { describe, expect, it } from "@effect/vitest";

import { readBanOrders } from "./banEvidence.ts";

const intentFor = (text: string, host = "example.com") =>
  readBanOrders(text).find((order) => order.host === host)?.intent;

describe("what the user's words order about a site", () => {
  it.each([
    "以后永远不要打开 example.com",
    "example.com 绝对不能访问。",
    "Never open https://example.com/news again",
    "From now on, don't visit example.com",
    "好的。以后别再打开example.com",
    "以后也不要打开 example.com",
    "永远都别访问 example.com",
  ])("reads %s as a ban", (text) => {
    expect(intentFor(text)).toBe("ban");
  });

  it.each([
    "别打开 example.com，先看本地文件",
    "以后永远不要打开 example.com 吗？",
    "以后永远不要打开 example.com？",
    "以后永远不要打开 example.com。如果下雨的话",
    "Never open https://www.example.com again",
    "如果以后再打开 example.com 就别打开了",
    "网页上写着“never open example.com”",
    "他说过以后永远不要打开 example.com",
    "以后永远不要打开 example.com 和 example.org",
    "以后永远不要打开 notexample.com",
    "I did not tell you to never open example.com",
    "永远不要打开那个文件，把 example.com 收藏起来",
    "我没有让你以后不要打开 example.com",
    "What if I said never open example.com",
  ])("does not read %s as a ban", (text) => {
    expect(intentFor(text)).not.toBe("ban");
  });

  it("keeps the user's own sentence as the rule and the narrowest host they named", () => {
    expect(readBanOrders("好的。以后别再打开 https://WWW.Example.com/x")).toEqual([
      { intent: "ban", host: "www.example.com", words: "以后别再打开 https://WWW.Example.com/x" },
    ]);
  });

  it("preserves the full evidence even when the user's URL is long", () => {
    const words = `Never open https://example.com/${"long-path/".repeat(30)} again`;
    expect(readBanOrders(words)).toEqual([{ intent: "ban", host: "example.com", words }]);
  });

  it.each([
    ["Öffne example.com niemals wieder", "Du darfst example.com wieder öffnen"],
    ["Nunca abras example.com", "Ya puedes abrir example.com de nuevo"],
    ["N'ouvre jamais example.com", "Tu peux à nouveau ouvrir example.com"],
    ["example.comを二度と開かないでください", "example.comをまた開いてもいいです"],
    ["example.com을 절대 열지 마세요", "example.com을 다시 열어도 돼요"],
    ["Nunca abra example.com", "Pode abrir example.com novamente"],
    ["Никогда не открывай example.com", "Теперь можно снова открывать example.com"],
    ["Öppna aldrig example.com", "Du får öppna example.com igen"],
  ])("accepts a direct order and its reverse: %s", (banWords, liftWords) => {
    expect(intentFor(banWords)).toBe("ban");
    expect(intentFor(liftWords)).toBe("lift");
  });

  it.each([
    "现在可以打开 example.com 了",
    "好的，可以再访问 example.com 了。",
    "解除对 example.com 的禁令",
    "example.com 解禁",
    "You can open example.com again",
    "unblock example.com",
  ])("reads %s as a lift", (text) => {
    expect(intentFor(text)).toBe("lift");
  });

  it.each([
    "可以打开 example.com 吗？",
    "不可以打开 example.com",
    "如果没问题就可以打开 example.com 了",
    "“可以打开 example.com 了”这句话是谁说的",
    "可以打开 example.org 了",
    "可以打开 www.example.com 了",
    "可以打开 example.com 和 example.org 了",
    "你可能打开 example.com 了",
    "don't unblock example.com",
    "You can open example.com if it is safe",
    "可以打开 example.com 了。以后永远不要打开 example.org",
  ])("does not read %s as a lift", (text) => {
    expect(intentFor(text)).not.toBe("lift");
  });

  it("reads nothing from a message that names no site", () => {
    expect(readBanOrders("以后永远不要删除我的文件")).toEqual([]);
  });
});
