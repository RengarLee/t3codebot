import { describe, expect, it } from "@effect/vitest";

import { liftsInLatestHomeMessage, usedKey, userIntent, verifyEvidence } from "./banEvidence.ts";
import { verifyBanChanges } from "./dream.ts";
import type { BotHostThreadMessage } from "./host.ts";
import type { BotBanRecord } from "./memoryStore.ts";

const said = (id: string, text: string): BotHostThreadMessage => ({
  id,
  role: "user",
  text,
  createdBy: "user",
});
const ban: BotBanRecord = {
  id: "b1",
  action: "open_url",
  target: "example.com",
  rule: "以后永远不要打开 example.com",
  createdAt: "2026-11-01T00:00:00.000Z",
};

describe("what the user's words say about a site", () => {
  it.each([
    "以后永远不要打开 example.com",
    "example.com 绝对不能访问。",
    "Never open https://example.com/news again",
    "From now on, don't visit example.com",
    "好的。以后别再打开example.com",
  ])("reads %s as a ban", (text) => {
    expect(userIntent(text, "example.com")?.intent).toBe("ban");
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
  ])("does not read %s as a ban", (text) => {
    expect(userIntent(text, "example.com")?.intent).not.toBe("ban");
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
    expect(userIntent(banWords, "example.com")?.intent).toBe("ban");
    expect(userIntent(liftWords, "example.com")?.intent).toBe("lift");
  });

  it.each([
    "现在可以打开 example.com 了",
    "好的，可以再访问 example.com 了。",
    "解除对 example.com 的禁令",
    "example.com 解禁",
    "You can open example.com again",
    "unblock example.com",
  ])("reads %s as a lift", (text) => {
    expect(userIntent(text, "example.com")?.intent).toBe("lift");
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
    expect(userIntent(text, "example.com")?.intent).not.toBe("lift");
  });
});

describe("checking a cited message", () => {
  const home = { threadId: "home", messages: [said("u1", "以后永远不要打开 example.com")] };

  it("returns the user's sentence for a real, current word of theirs", () => {
    expect(
      verifyEvidence(
        [home],
        { threadId: "home", messageId: "u1" },
        "example.com",
        "ban",
        new Set(),
      ),
    ).toBe("以后永远不要打开 example.com");
  });

  it("refuses words that are not the user's, are stale, conflict or were used before", () => {
    const cite = { threadId: "home", messageId: "u1" };
    const host = "example.com";
    const byAgent = {
      ...home,
      messages: [{ ...said("u1", ban.rule), createdBy: "agent" as const }],
    };
    const fromTool = {
      ...home,
      messages: [{ ...said("u1", ban.rule), role: "assistant" as const }],
    };
    const unknown = { ...home, messages: [{ ...said("u1", ban.rule), createdBy: null }] };
    for (const thread of [byAgent, fromTool, unknown]) {
      expect(verifyEvidence([thread], cite, host, "ban", new Set())).toBeNull();
    }
    const liftedSince = {
      ...home,
      messages: [...home.messages, said("u2", "现在可以打开 example.com 了")],
    };
    expect(verifyEvidence([liftedSince], cite, host, "ban", new Set())).toBeNull();
    const elsewhere = { threadId: "t1", messages: [said("u3", "可以打开 example.com 了")] };
    expect(verifyEvidence([home, elsewhere], cite, host, "ban", new Set())).toBeNull();
    expect(verifyEvidence([home], cite, host, "ban", new Set([usedKey("u1", host)]))).toBeNull();
    expect(verifyEvidence([home], cite, host, "lift", new Set())).toBeNull();
    expect(verifyEvidence([home], { ...cite, threadId: "t9" }, host, "ban", new Set())).toBeNull();
  });
});

describe("the dream's bans and lifts", () => {
  const threads = [
    {
      threadId: "home",
      messages: [
        said("u1", "以后永远不要打开 example.org"),
        said("u2", "现在可以打开 example.com 了"),
      ],
    },
  ];
  const citable = new Set(["u1", "u2"]);

  it("keeps the ones the cited words bear out, with the user's words as the rule", () => {
    const changes = verifyBanChanges(
      {
        bans: [{ target: "https://Example.org/x", threadId: "home", messageId: "u1" }],
        lifts: [{ id: "b1", threadId: "home", messageId: "u2" }],
      },
      [ban],
      threads,
      citable,
      new Set(),
    );
    expect(changes).toEqual({
      add: [{ host: "example.org", rule: "以后永远不要打开 example.org", messageId: "u1" }],
      lift: [{ ban, host: "example.com", messageId: "u2" }],
    });
  });

  it("keeps a narrower site the user named instead of widening it", () => {
    const narrow = [
      { threadId: "home", messages: [said("u1", "以后永远不要打开 www.example.org")] },
    ];
    const ask = (target: string) =>
      verifyBanChanges(
        { bans: [{ target, threadId: "home", messageId: "u1" }], lifts: [] },
        [],
        narrow,
        new Set(["u1"]),
        new Set(),
      ).add.map(({ host }) => host);
    expect(ask("example.org")).toEqual([]);
    expect(ask("https://www.example.org/")).toEqual(["www.example.org"]);
  });

  it("drops made-up, uncited, wrong-site and already-held ones", () => {
    const changes = verifyBanChanges(
      {
        bans: [
          { target: "example.net", threadId: "home", messageId: "u1" },
          { target: "example.org", threadId: "home", messageId: "u9" },
          { target: "not a site", threadId: "home", messageId: "u1" },
          { target: "example.com", threadId: "home", messageId: "u1" },
        ],
        lifts: [
          { id: "b-unknown", threadId: "home", messageId: "u2" },
          { id: "b1", threadId: "home", messageId: "u1" },
        ],
      },
      [ban],
      threads,
      new Set(["u1"]),
      new Set(),
    );
    expect(changes).toEqual({ add: [], lift: [] });
  });
});

describe("a lift typed in Home", () => {
  it("lifts only from the user's newest message", () => {
    const messages = [said("u1", "现在可以打开 example.com 了")];
    expect(liftsInLatestHomeMessage(messages, [ban], new Set())).toEqual({
      messageId: "u1",
      bans: [ban],
    });
    expect(
      liftsInLatestHomeMessage(messages, [ban], new Set([usedKey("u1", "example.com")])),
    ).toBeNull();
    // Bot's answer or a notice after it does not hide the person's newest words.
    expect(
      liftsInLatestHomeMessage(
        [
          ...messages,
          { id: "a1", role: "assistant", text: "好的", createdBy: null },
          { id: "n0", role: "user", text: "Dream receipt", createdBy: "agent" },
        ],
        [ban],
        new Set(),
      )?.messageId,
    ).toBe("u1");
    expect(
      liftsInLatestHomeMessage([...messages, said("u2", "谢谢")], [ban], new Set()),
    ).toBeNull();
    expect(
      liftsInLatestHomeMessage(
        [{ ...said("n1", "现在可以打开 example.com 了"), createdBy: "agent" }],
        [ban],
        new Set(),
      ),
    ).toBeNull();
    expect(
      liftsInLatestHomeMessage(
        [said("u2", "可以打开 example.com 吗？")],
        [ban, { ...ban, id: "b2", action: "delete", target: "example.com" }],
        new Set(),
      ),
    ).toBeNull();
  });
});
