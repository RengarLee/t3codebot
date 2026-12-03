import { describe, expect, it } from "@effect/vitest";

import { isBareChoice } from "./homeChoice.ts";

describe("isBareChoice", () => {
  it.each([
    "选第一个",
    "第一个",
    "那就选第二个吧。",
    "选项 A",
    "方案二",
    "选B",
    "the first one",
    "I'll take the second option.",
    "Option A",
  ])("recognizes %s", (text) => expect(isBareChoice(text)).toBe(true));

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
  ])("leaves %s to Home", (text) => expect(isBareChoice(text)).toBe(false));
});
