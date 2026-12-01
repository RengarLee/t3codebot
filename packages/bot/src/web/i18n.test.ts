import { describe, expect, it } from "vite-plus/test";

import {
  BOT_SESSION_RETRY_TEXT,
  BOT_SILENCE_RETRY_TEXT,
  BOT_SILENCE_STOP_REASON,
} from "../contracts.ts";
import {
  botInterruptDetail,
  botSessionMessageText,
  createBotTranslator,
  translateBotMessage,
} from "./i18n.ts";

describe("bot web i18n", () => {
  it("translates the bot's own recovery messages while keeping everyone else's words", () => {
    expect(botSessionMessageText("zh", "bot:msg:1", BOT_SESSION_RETRY_TEXT)).toContain("出错");
    expect(botSessionMessageText("zh-CN", "bot:msg:2", BOT_SILENCE_RETRY_TEXT)).toContain("一小时");
    expect(botSessionMessageText("zh", "user-message", BOT_SILENCE_RETRY_TEXT)).toBe(
      BOT_SILENCE_RETRY_TEXT,
    );
    expect(botSessionMessageText("zh", "bot:msg:3", "Hello")).toBe("Hello");
    expect(botInterruptDetail("zh", BOT_SILENCE_STOP_REASON)).toBe("一小时没动静");
    expect(botInterruptDetail("zh", "Stopped by user")).toBe("Stopped by user");
  });

  it("translates exact locales, falls back by base language, and defaults to English", () => {
    expect(translateBotMessage("zh", "bots.title")).toBe("机器人");
    expect(translateBotMessage("zh-CN", "bots.main.title")).toBe("Bot");
    expect(translateBotMessage("pt-BR", "bots.list.open")).toBe("Abrir");
    expect(translateBotMessage("ja-JP", "bots.title")).toBe("ボット");
    expect(translateBotMessage("unknown-locale", "bots.settings.showBar.title")).toBe("Show Bot");
    expect(translateBotMessage(undefined, "bots.title")).toBe("Bots");
  });

  it("creates a bound translator for the active locale", () => {
    const t = createBotTranslator("zh");
    expect(t("bots.settings.showBar.title")).toBe("显示 Bot");
  });
});
