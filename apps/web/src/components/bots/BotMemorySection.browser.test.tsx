import { expect, it, vi } from "vite-plus/test";
import type { BotSummary } from "@t3tools/bot/contracts";
import { BotsSettingsView } from "@t3tools/bot/web/BotsSettingsView";
import { render } from "../../../test/render";

vi.mock(import("@t3tools/bot/web/botList"), () => ({
  useBotList: () =>
    ["main", "reports"].map((id): BotSummary => ({
      id,
      name: id,
      role: id === "main" ? "main" : "sub",
      status: "active",
      summary: "",
      inScope: [],
      outOfScope: [],
      workingFolders: [],
      version: "1",
      sessionMode: "fresh_per_run",
      skillsCount: 0,
      path: "/bots/" + id,
      projectId: null,
      homeThreadId: null,
    })),
}));

vi.mock(import("@t3tools/bot/web/apiClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchBotMemories: async () => ({
    formal: ["Weekly reports omit reviewer names"],
    temp: ["Likes short replies"],
  }),
  readBotFile: async (_botId, path) => ({ file: { path, content: "Existing note", version: "1" } }),
}));

it("reads main Bot memories and lets a sub-bot edit its own notes", async () => {
  await using screen = await render(<BotsSettingsView locale="en" onOpenThread={() => {}} />);
  await screen.getByTestId("settings-bot-row-main").click();
  await expect.element(screen.getByText("Weekly reports omit reviewer names")).toBeVisible();
  await expect.element(screen.getByText("Just noted, not checked yet")).toBeVisible();
  await expect.element(screen.getByText("Likes short replies")).toBeVisible();
  expect(screen.getByTestId("bot-memory-main").getByRole("textbox").elements()).toHaveLength(0);

  await screen.getByTestId("bot-detail-back").click();
  await screen.getByTestId("settings-bot-row-reports").click();
  await expect
    .element(screen.getByRole("textbox", { name: "Bot memory" }))
    .toHaveValue("Existing note");
  await screen.getByTestId("bot-memory-tab-user").click();
  await expect.element(screen.getByTestId("bot-memory-reports").getByRole("textbox")).toBeEnabled();
});
