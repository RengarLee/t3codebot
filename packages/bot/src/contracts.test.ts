import { describe, expect, it } from "vite-plus/test";

import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  botMattersWakeDetail,
  isBotBackgroundThreadTitle,
  isHiddenBotWakeNotification,
  readBotWakeMatters,
} from "./contracts.ts";

describe("bot contracts", () => {
  it("hides upkeep threads but keeps the user's sessions", () => {
    expect(isBotBackgroundThreadTitle("Skill review: 写周报")).toBe(true);
    expect(isBotBackgroundThreadTitle("Dream: memory review")).toBe(true);
    expect(isBotBackgroundThreadTitle("写本周周报")).toBe(false);
    expect(isBotBackgroundThreadTitle("Review: skill changes")).toBe(false);
  });

  it("names a wake's matters and still hides it", () => {
    const detail = botMattersWakeDetail(["thread-a", "thread-b"]);
    expect(readBotWakeMatters(detail)).toEqual(["thread-a", "thread-b"]);
    expect(readBotWakeMatters(BOT_WAKE_NOTIFICATION_DETAIL)).toEqual([]);
    expect(readBotWakeMatters("bot:wakeful")).toEqual([]);
    expect(isHiddenBotWakeNotification({ type: "notification", detail })).toBe(true);
  });
});
