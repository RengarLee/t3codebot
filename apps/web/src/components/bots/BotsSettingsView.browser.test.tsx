import type {
  BotFilePath,
  BotMemoryView,
  BotSummary,
  BotUpdateProfileRequest,
} from "@t3tools/bot/contracts";
import { expect, it, vi } from "vite-plus/test";
import type { BotApiClientOptions } from "@t3tools/bot/web/apiClient";
import type { ReactNode } from "react";

let currentBots: BotSummary[] = [];
const updateWorkingFoldersMock = vi.fn(
  async (botId: string, workingFolders: ReadonlyArray<string>) => {
    const existing = currentBots.find((bot) => bot.id === botId);
    if (!existing) throw new Error("Bot not found");
    const updated: BotSummary = { ...existing, workingFolders: [...workingFolders] };
    currentBots = currentBots.map((bot) => (bot.id === botId ? updated : bot));
    return { bot: updated };
  },
);
const updateProfileMock = vi.fn(async (botId: string, input: BotUpdateProfileRequest) => {
  const existing = currentBots.find((bot) => bot.id === botId);
  if (!existing) throw new Error("Bot not found");
  const updated: BotSummary = {
    ...existing,
    name: input.name ?? existing.name,
    summary: input.summary ?? existing.summary,
  };
  currentBots = currentBots.map((bot) => (bot.id === botId ? updated : bot));
  return { bot: updated };
});

const EMPTY_MEMORY: BotMemoryView = { facts: [], notes: [], domains: [], bans: [] };
let currentMemory: BotMemoryView = EMPTY_MEMORY;
const fetchMemoryMock = vi.fn(async (_options?: BotApiClientOptions) => currentMemory);
const ensureHomeMock = vi.fn<typeof import("@t3tools/bot/web/apiClient").ensureBotHome>();
const readFileMock = vi.fn(async (_botId: string, path: BotFilePath) => ({
  file: { path, content: "", version: null },
}));

vi.mock(import("@t3tools/bot/web/botList"), () => ({
  useBotList: () => currentBots,
}));
vi.mock(import("@t3tools/bot/web/apiClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  updateBotWorkingFolders: (...args: Parameters<typeof updateWorkingFoldersMock>) =>
    updateWorkingFoldersMock(...args),
  updateBotProfile: (...args: Parameters<typeof updateProfileMock>) => updateProfileMock(...args),
  fetchBotMemory: (options) => fetchMemoryMock(options),
  ensureBotHome: (...args) => ensureHomeMock(...args),
  readBotFile: (...args: Parameters<typeof readFileMock>) => readFileMock(...args),
}));

import { BotsSettingsView } from "@t3tools/bot/web/BotsSettingsView";
import { act, render } from "../../../test/render";
import { BotsSettingsPanel } from "../settings/BotsSettingsPanel";

let machine = "a";
let connected = true;
vi.mock("../settings/SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    environment: { environmentId: machine, entry: { target: { _tag: "DirectConnectionTarget" } } },
  }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironmentHttpBaseUrl: (id: string) => (connected ? `https://${id}.test` : null),
}));
vi.mock("../settings/settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
  SettingsRow: () => null,
}));

function resetFixture() {
  updateWorkingFoldersMock.mockClear();
  updateProfileMock.mockClear();
  fetchMemoryMock.mockClear();
  currentMemory = EMPTY_MEMORY;
  currentBots = [
    {
      id: "main",
      name: "Bot",
      status: "active",
      summary: "Main bot",
      workingFolders: ["/work/notes"],
      version: "0.1.0",
      sessionMode: "fresh_per_run",
      skillsCount: 0,
      path: "/state/bots/main",
      projectId: "proj-main",
      homeThreadId: "home-main",
    },
  ];
}

it("lists the bot, opens its details, renames, adds via dialog, and removes folders", async () => {
  resetFixture();
  const view = () => (
    <BotsSettingsView locale="en" httpBaseUrl="http://127.0.0.1:3773" onOpenThread={() => {}} />
  );

  await using screen = await render(view());
  await expect.element(screen.getByTestId("settings-bot-row-main")).toBeVisible();

  await screen.getByTestId("settings-bot-row-main").click();
  await expect.element(screen.getByTestId("bot-detail-main")).toBeVisible();

  // Rename bot on blur / Enter
  const nameInput = screen.getByTestId("bot-name-input-main");
  await nameInput.fill("Chief");
  await screen.getByTestId("bot-folder-add-open-main").click();
  expect(updateProfileMock).toHaveBeenCalledWith(
    "main",
    { name: "Chief" },
    { httpBaseUrl: "http://127.0.0.1:3773" },
  );

  // Add folder via dialog
  await screen.getByTestId("bot-folder-input").fill("/work/reports");
  await screen.getByTestId("bot-folder-submit").click();
  expect(updateWorkingFoldersMock).toHaveBeenCalledWith("main", ["/work/notes", "/work/reports"], {
    httpBaseUrl: "http://127.0.0.1:3773",
  });

  await screen.rerender(view());
  await expect.element(screen.getByText("/work/reports")).toBeVisible();

  // Back to the list and reopen the bot to remove an existing folder
  await screen.getByTestId("bot-detail-back").click();
  await screen.getByTestId("settings-bot-row-main").click();
  await screen.getByRole("button", { name: "Remove notes" }).click();
  expect(updateWorkingFoldersMock).toHaveBeenLastCalledWith("main", ["/work/reports"], {
    httpBaseUrl: "http://127.0.0.1:3773",
  });
});

const entry = {
  domains: [],
  source: "user",
  status: "active",
  pinned: false,
  uses: 0,
  lastUsedAt: null,
  threadId: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
} as const;

it("keeps only the instructions editor and drops the old summary field", async () => {
  resetFixture();
  currentBots = [
    ...currentBots,
    ...currentBots.map((bot) => ({ ...bot, id: "helper", name: "Helper", projectId: null })),
  ];
  await using screen = await render(
    <BotsSettingsView locale="en" httpBaseUrl="http://127.0.0.1:3773" onOpenThread={() => {}} />,
  );

  await screen.getByTestId("settings-bot-row-helper").click();
  await expect.element(screen.getByTestId("bot-file-editor-INSTRUCTIONS.md")).toBeVisible();
  await expect.element(screen.getByTestId("bot-summary-input-helper")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("bot-memory-open")).not.toBeInTheDocument();

  await screen.getByTestId("bot-detail-back").click();
  await screen.getByTestId("settings-bot-row-main").click();
  await expect.element(screen.getByTestId("bot-file-editor-INSTRUCTIONS.md")).toBeVisible();
  await expect.element(screen.getByTestId("bot-file-editor-MEMORY.md")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("bot-file-editor-USER.md")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("bot-memory-open")).toBeVisible();
});

it("shows what the bot remembers, read-only, and returns to the detail", async () => {
  resetFixture();
  currentMemory = {
    facts: [
      { ...entry, id: "f-tea", entity: "Alex", text: "Prefers green tea", threadId: "thread-1" },
      {
        ...entry,
        id: "f-city",
        entity: "Alex",
        text: "Lives in Berlin",
        source: "external",
        uses: 2,
        domains: ["home"],
      },
      { ...entry, id: "f-ship", entity: "Acme", text: "Ships on Fridays" },
    ],
    notes: [
      { ...entry, id: "n-pin", text: "Keep replies short", pinned: true },
      { ...entry, id: "n-temp", text: "Draft due Friday", status: "temp" },
      { ...entry, id: "n-old", text: "Used to prefer tabs", status: "archived" },
    ],
    domains: [
      {
        name: "work",
        about: "Day job",
        aliases: ["job"],
        archived: false,
        updatedAt: "2026-11-01T00:00:00Z",
      },
    ],
    bans: [
      {
        id: "b-pay",
        action: "pay",
        target: "any shop",
        rule: "Never pay without asking",
        status: "active",
        threadId: "ban-thread",
        createdAt: "2026-11-02T00:00:00Z",
      },
      {
        id: "b-delete",
        action: "delete",
        target: "~/photos",
        rule: "Do not delete my photos",
        status: "void",
        threadId: null,
        createdAt: "2026-11-01T00:00:00Z",
      },
    ],
  };
  const onOpenThread = vi.fn();
  await using screen = await render(
    <BotsSettingsView
      locale="en"
      httpBaseUrl="http://127.0.0.1:3773"
      onOpenThread={onOpenThread}
    />,
  );

  await screen.getByTestId("settings-bot-row-main").click();
  await screen.getByTestId("bot-memory-open").click();
  await expect.element(screen.getByTestId("bot-memory-view")).toBeVisible();

  const alex = screen.getByTestId("bot-memory-entity-Alex");
  await expect.element(alex.getByText("Prefers green tea")).toBeVisible();
  await expect.element(alex.getByText("Lives in Berlin")).toBeVisible();
  await expect.element(alex.getByText("External source · Uses: 2 · home")).toBeVisible();
  await expect
    .element(screen.getByTestId("bot-memory-entity-Acme").getByText("Ships on Fridays"))
    .toBeVisible();
  const groups = screen
    .getByTestId("bot-memory-facts")
    .element()
    .querySelectorAll("[data-testid^='bot-memory-entity-']");
  expect([...groups].map((group) => group.getAttribute("data-testid"))).toEqual([
    "bot-memory-entity-Acme",
    "bot-memory-entity-Alex",
  ]);

  const notes = screen.getByTestId("bot-memory-notes");
  await expect.element(notes.getByText("Pinned")).toBeVisible();
  await expect.element(notes.getByText("Temporary")).toBeVisible();
  await expect.element(notes.getByText("Archived")).toBeVisible();

  const bans = screen.getByTestId("bot-memory-bans");
  await expect.element(bans.getByText("Active")).toBeVisible();
  await expect.element(bans.getByText("Lifted")).toBeVisible();

  const domains = screen.getByTestId("bot-memory-domains");
  await expect.element(domains).not.toHaveAttribute("open");
  await domains.getByText("Knowledge areas (1)").click();
  await expect.element(domains).toHaveAttribute("open");
  await expect.element(domains.getByText("Day job")).toBeVisible();

  await screen.getByTestId("bot-memory-facts").getByRole("button", { name: "Source chat" }).click();
  expect(onOpenThread).toHaveBeenCalledWith("thread-1");
  await bans.getByRole("button", { name: "Source chat" }).click();
  expect(onOpenThread).toHaveBeenLastCalledWith("ban-thread");

  await screen.getByTestId("bot-memory-back").click();
  await expect.element(screen.getByTestId("bot-detail-main")).toBeVisible();
});

it("shows one friendly line when nothing is remembered yet", async () => {
  resetFixture();
  await using screen = await render(
    <BotsSettingsView locale="en" httpBaseUrl="http://127.0.0.1:3773" onOpenThread={() => {}} />,
  );

  await screen.getByTestId("settings-bot-row-main").click();
  await screen.getByTestId("bot-memory-open").click();
  await expect.element(screen.getByTestId("bot-memory-empty")).toBeVisible();
  await expect.element(screen.getByTestId("bot-memory-facts")).not.toBeInTheDocument();
  expect(fetchMemoryMock).toHaveBeenCalledTimes(1);
});

it("switches memory and source navigation to the selected environment and ignores a late Home response", async () => {
  resetFixture();
  machine = "a";
  connected = true;
  fetchMemoryMock.mockImplementation(async (options) => ({
    ...EMPTY_MEMORY,
    notes: [
      { ...entry, id: "n1", text: `Note from ${options?.httpBaseUrl}`, threadId: "shared-thread" },
    ],
  }));
  const home = Promise.withResolvers<Awaited<ReturnType<typeof ensureHomeMock>>>();
  ensureHomeMock.mockReturnValueOnce(home.promise);
  await using screen = await render(<BotsSettingsPanel />);
  const openMemory = async () => {
    await screen.getByTestId("settings-bot-row-main").click();
    await screen.getByTestId("bot-memory-open").click();
  };
  await openMemory();
  await expect.element(screen.getByText("Note from https://a.test")).toBeVisible();
  await screen.getByRole("button", { name: "Open Home" }).click();
  await expect.element(screen.getByRole("button", { name: "Open Home" })).toBeDisabled();

  machine = "b";
  connected = false;
  await screen.rerender(<BotsSettingsPanel />);
  await expect.element(screen.getByTestId("bot-memory-view")).not.toBeInTheDocument();
  expect(fetchMemoryMock).toHaveBeenCalledTimes(1);
  await act(async () => {
    home.resolve({
      home: {
        botId: "main",
        homeThreadId: "a-home",
        projectId: "proj-main",
        updatedAt: entry.updatedAt,
      },
    });
    await home.promise;
  });
  expect(screen.router?.state.location.pathname).toBe("/");

  connected = true;
  await screen.rerender(<BotsSettingsPanel />);
  await openMemory();
  await expect.element(screen.getByText("Note from https://b.test")).toBeVisible();
  await expect.element(screen.getByText("Note from https://a.test")).not.toBeInTheDocument();
  ensureHomeMock.mockRejectedValueOnce(new Error("Forbidden"));
  await screen.getByRole("button", { name: "Open Home" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Couldn't open Home");
  await screen.getByRole("button", { name: "Source chat" }).click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/b/shared-thread");
});
