import { MAIN_BOT_ID, type BotSessionReceiptView, type BotSummary } from "@t3tools/bot/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import { expect, it, vi } from "vite-plus/test";

type SettleFailure = { readonly _tag: "SettleFailed"; readonly message: string };

const envId = EnvironmentId.make("env-home");
const botProjectId = ProjectId.make("proj-bot");
const externalProjectId = ProjectId.make("proj-external");
const homeThreadId = ThreadId.make("thread-home");

const mockState = vi.hoisted(() => ({
  bots: [] as BotSummary[],
  threads: [] as EnvironmentThreadShell[],
  receipts: new Map<string, BotSessionReceiptView>(),
  projects: [] as EnvironmentProject[],
  canOperate: true,
  settle: vi.fn(),
}));

vi.mock(import("@t3tools/bot/web/botList"), async (importOriginal) => ({
  ...(await importOriginal()),
  useBotList: () => mockState.bots,
}));
vi.mock(import("./useBotTicketThreads"), () => ({
  useBotTicketThreads: () => ({
    threads: mockState.threads,
    receipts: mockState.receipts,
  }),
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => mockState.projects,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentHttpBaseUrl: () => "http://localhost:3773",
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => mockState.canOperate,
}));
vi.mock(import("../../state/threads"), async (importOriginal) => ({
  ...(await importOriginal()),
  threadEnvironment: {
    settle: { label: "settle" },
  } as never,
}));
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => mockState.settle) as never,
}));

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadFixture } from "../../test-fixtures";
import { BotHomeActionBar } from "./BotHomeTickets";

const homeRef = { environmentId: envId, threadId: homeThreadId };

function makeBotSummary(): BotSummary {
  return {
    id: MAIN_BOT_ID,
    name: "Bot",
    projectId: botProjectId,
    homeThreadId,
    enabled: true,
    status: "idle",
  } as unknown as BotSummary;
}

function makeProject(id: ProjectId, title: string): EnvironmentProject {
  return {
    environmentId: envId,
    id,
    title,
    cwd: `/workspace/${title}`,
  } as unknown as EnvironmentProject;
}

function makeReceipt(
  threadId: string,
  status: BotSessionReceiptView["status"],
  outcome: string,
  runId = "run-1",
): BotSessionReceiptView {
  return {
    id: `receipt-${threadId}`,
    botId: MAIN_BOT_ID,
    sessionThreadId: threadId,
    runId,
    status,
    outcome,
    updatedAt: "2026-01-01T00:00:05.000Z",
    createdAt: "2026-01-01T00:00:05.000Z",
    deliveredAt: null,
  } as unknown as BotSessionReceiptView;
}

function makeTicketThread(overrides: {
  id: string;
  title: string;
  projectId?: ProjectId;
}): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: envId,
    id: ThreadId.make(overrides.id),
    projectId: overrides.projectId ?? botProjectId,
    title: overrides.title,
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:05.000Z",
      assistantMessageId: null,
    },
  });
}

function resetState() {
  mockState.bots = [makeBotSummary()];
  mockState.threads = [];
  mockState.receipts = new Map();
  mockState.projects = [
    makeProject(botProjectId, "Main Bot"),
    makeProject(externalProjectId, "Client App"),
  ];
  mockState.canOperate = true;
  mockState.settle.mockReset().mockResolvedValue(Exit.void);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
}

it("renders tickets in a detached ComposerBanner with concise badges, cross-project tag only for external projects, and no View session button", async () => {
  resetState();
  const decisionThread = makeTicketThread({
    id: "ticket-decision",
    title: "Release checklist",
    projectId: externalProjectId,
  });
  const doneThread = makeTicketThread({
    id: "ticket-done",
    title: "Daily summary",
    projectId: botProjectId,
  });
  mockState.threads = [decisionThread, doneThread];
  mockState.receipts = new Map([
    [decisionThread.id, makeReceipt(decisionThread.id, "needs_decision", "Pick canary or full")],
    [doneThread.id, makeReceipt(doneThread.id, "done", "3 PRs merged")],
  ]);

  await using screen = await render(<BotHomeActionBar threadRef={homeRef} />);

  const banner = screen.getByTestId("bot-home-tickets");
  await expect.element(banner).toHaveAttribute("data-slot", "composer-banner");
  await expect.element(banner).toHaveAttribute("data-composer-banner-surface", "detached");
  await expect.element(banner).toHaveAttribute("data-variant", "warning");

  await expect.element(screen.getByText("Decision")).toBeVisible();
  await expect.element(screen.getByText("Client App")).toBeVisible();
  await expect.element(screen.getByText("Main Bot")).not.toBeInTheDocument();
  await expect.element(screen.getByText("View session")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Done" })).toBeVisible();

  await screen.getByText("Daily summary").click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, homeRef),
  ).toBeNull();
  expect(useComposerDraftStore.getState().getComposerDraft(homeRef)?.threadContexts).toEqual([
    expect.objectContaining({ threadId: doneThread.id, title: "Daily summary" }),
  ]);

  await screen.getByText("Release checklist").click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, homeRef),
  ).toBeNull();
});

it("optimistically dismisses a settled ticket on Done and rolls back if the settle RPC fails", async () => {
  resetState();
  const doneThread = makeTicketThread({
    id: "ticket-optimistic",
    title: "Nightly build",
  });
  mockState.threads = [doneThread];
  mockState.receipts = new Map([[doneThread.id, makeReceipt(doneThread.id, "done", "All green")]]);

  let resolveSettle!: (value: Exit.Exit<void, SettleFailure>) => void;
  mockState.settle.mockReturnValue(
    new Promise<Exit.Exit<void, SettleFailure>>((resolve) => {
      resolveSettle = resolve;
    }),
  );

  await using screen = await render(<BotHomeActionBar threadRef={homeRef} />);

  await screen.getByRole("button", { name: "Done" }).click();
  await expect.element(screen.getByTestId("bot-home-tickets")).not.toBeInTheDocument();
  expect(mockState.settle).toHaveBeenCalledWith({
    environmentId: envId,
    input: { threadId: doneThread.id },
  });

  resolveSettle(Exit.fail({ _tag: "SettleFailed", message: "Network error" }));
  await expect.element(screen.getByTestId("bot-home-tickets")).toBeVisible();
  await expect.element(screen.getByText("Nightly build")).toBeVisible();
});

it("collapses more than three tickets and expands/collapses via the toggle row", async () => {
  resetState();
  const threads = [1, 2, 3, 4, 5].map((index) =>
    makeTicketThread({
      id: `ticket-${index}`,
      title: `Task ${index}`,
    }),
  );
  mockState.threads = threads;
  mockState.receipts = new Map(
    threads.map((thread) => [thread.id, makeReceipt(thread.id, "done", `Summary ${thread.title}`)]),
  );

  await using screen = await render(<BotHomeActionBar threadRef={homeRef} />);

  const toggle = screen.getByRole("button", { name: /Show 2 more/i });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Task 5")).not.toBeInTheDocument();

  await toggle.click();
  const collapse = screen.getByRole("button", { name: /Show less/i });
  await expect.element(collapse).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Task 5")).toBeVisible();

  await collapse.click();
  await expect.element(screen.getByText("Task 5")).not.toBeInTheDocument();
});
