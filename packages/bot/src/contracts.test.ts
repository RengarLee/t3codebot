import { describe, expect, it } from "vite-plus/test";

import { isBotBackgroundThreadTitle } from "./contracts.ts";

describe("isBotBackgroundThreadTitle", () => {
  it("hides the dream and skill review threads but keeps the user's sessions", () => {
    expect(isBotBackgroundThreadTitle("Dream: memory 2026-11-29")).toBe(true);
    expect(isBotBackgroundThreadTitle("Dream: skills 2026-11-29")).toBe(true);
    expect(isBotBackgroundThreadTitle("Skill review: 写周报")).toBe(true);
    expect(isBotBackgroundThreadTitle("Remember: 周报不带审核人的名字")).toBe(false);
    expect(isBotBackgroundThreadTitle("写本周周报")).toBe(false);
  });
});
