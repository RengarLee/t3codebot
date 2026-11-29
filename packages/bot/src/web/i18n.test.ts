import { describe, expect, it } from "vite-plus/test";

import { BOT_SILENCE_RETRY_TEXT, BOT_SILENCE_STOP_REASON } from "../contracts.ts";
import {
  botInterruptDetail,
  botSessionMessageText,
  createBotTranslator,
  translateBotMessage,
} from "./i18n.ts";

describe("bot web i18n", () => {
  it("translates the program's recovery messages while preserving the user's words", () => {
    expect(botSessionMessageText("zh", "bot:msg:1", BOT_SILENCE_RETRY_TEXT)).toContain("继续");
    expect(botSessionMessageText("zh", "user", BOT_SILENCE_RETRY_TEXT)).toBe(
      BOT_SILENCE_RETRY_TEXT,
    );
    expect(botInterruptDetail("zh", BOT_SILENCE_STOP_REASON)).toBe("一小时没有新进展");
  });
  it("translates exact locales, falls back by base language, and defaults to English", () => {
    expect(translateBotMessage("zh", "bots.title")).toBe("机器人");
    expect(translateBotMessage("zh-CN", "bots.main.title")).toBe("Bot");
    expect(translateBotMessage("pt-BR", "bots.list.empty")).toBe("Nenhum sub-bot ainda");
    expect(translateBotMessage("ja-JP", "bots.title")).toBe("ボット");
    expect(translateBotMessage("unknown-locale", "bots.settings.showBar.title")).toBe("Show Bot");
    expect(translateBotMessage(undefined, "bots.title")).toBe("Bots");
  });

  it("creates a bound translator for the active locale", () => {
    const t = createBotTranslator("zh");
    expect(t("bots.settings.showBar.title")).toBe("显示 Bot");
  });
});
