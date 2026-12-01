import { describe, expect, it } from "vite-plus/test";

import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  botDeliveryWakeDetail,
  isBotBackgroundThreadTitle,
  isHiddenBotWakeNotification,
  readBotWakeDeliveries,
} from "./contracts.ts";

describe("bot contracts", () => {
  it("hides upkeep threads but keeps the user's sessions", () => {
    expect(isBotBackgroundThreadTitle("Skill review: 写周报")).toBe(true);
    expect(isBotBackgroundThreadTitle("Dream: memory review")).toBe(true);
    expect(isBotBackgroundThreadTitle("写本周周报")).toBe(false);
    expect(isBotBackgroundThreadTitle("Review: skill changes")).toBe(false);
  });

  it("attaches exact receipt ids to a delivery and leaves older private wakes hidden", () => {
    const ids = ["bot:receipt:r1", "bot:receipt:id,with,commas"];
    const detail = botDeliveryWakeDetail(ids);
    expect(readBotWakeDeliveries(detail)).toEqual(ids);
    const legacy = "bot:wake:matters:thread-a,thread-b";
    expect(isHiddenBotWakeNotification({ type: "notification", detail: legacy })).toBe(true);
    expect(readBotWakeDeliveries(legacy)).toEqual([]);
    expect(readBotWakeDeliveries('bot:wake:deliveries:["ok",null]')).toEqual([]);
    expect(readBotWakeDeliveries(BOT_WAKE_NOTIFICATION_DETAIL)).toEqual([]);
    expect(readBotWakeDeliveries("bot:wakeful")).toEqual([]);
    expect(isHiddenBotWakeNotification({ type: "notification", detail })).toBe(true);
  });
});
