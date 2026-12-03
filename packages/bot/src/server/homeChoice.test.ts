import { describe, expect, it } from "@effect/vitest";

import { bareChoice } from "./homeChoice.ts";

describe("bareChoice", () => {
  it.each([
    ["选第一个", 1],
    ["第一个", 1],
    ["那就选第二个吧。", 2],
    ["选项 A", "a"],
    ["方案二", 2],
    ["第11个", 11],
    ["选B", "b"],
    ["the first one", 1],
    ["I'll take the second option.", 2],
    ["Option A", "a"],
  ] as const)("recognizes %s", (text, value) => expect(bareChoice(text)).toBe(value));

  it.each([
    "工具选第二个，旅行去苏州",
    "旅行选第一个",
    "两个都选第一个",
    "选杭州",
    "结了吧",
    "收到",
    "要一个新任务",
    "第一个任务结了吧",
    "the first one for the trip",
    "[Trip](t3-thread://v1/trip) 第一个",
  ])("leaves %s to Home", (text) => expect(bareChoice(text)).toBeNull());
});
