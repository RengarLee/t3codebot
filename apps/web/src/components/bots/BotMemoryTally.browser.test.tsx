import { expect, it, vi } from "vite-plus/test";

vi.mock(import("@t3tools/bot/web/apiClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchBotMemoryTallies: vi.fn<typeof fetchBotMemoryTallies>(async (threadIds) => ({
    tallies: threadIds.map((threadId) =>
      threadId === "quiet"
        ? { threadId, recalled: [], saved: [] }
        : {
            threadId,
            recalled: ["Reports go to Alice"],
            saved: ["Alice wants PDFs", "Weekly at 10"],
          },
    ),
  })),
}));

import { act, fakeTimers, render } from "../../../test/render";
import { BotMemoryTallyLine } from "@t3tools/bot/web/BotMemoryTallyLine";
import { fetchBotMemoryTallies } from "@t3tools/bot/web/apiClient";

it("expands the memory line into a read-only list and stays hidden when nothing was used", async () => {
  await using screen = await render(
    <BotMemoryTallyLine threadIds={["matter"]} httpBaseUrl="tally-test" locale="en" />,
  );
  const line = screen.getByRole("button", { name: "Recalled 1 · Saved 2" });
  await expect.element(line).toBeVisible();
  await expect.element(screen.getByText("Alice wants PDFs")).not.toBeInTheDocument();
  await line.click();
  await expect.element(line).toHaveAttribute("aria-expanded", "true");
  const list = screen.getByTestId("bot-memory-tally-list");
  await expect.element(list.getByText("Reports go to Alice")).toBeVisible();
  await expect.element(list.getByText("Weekly at 10")).toBeVisible();
  expect(list.getByRole("textbox").elements()).toHaveLength(0);
  expect(list.getByRole("button").elements()).toHaveLength(0);

  await screen.rerender(
    <BotMemoryTallyLine threadIds={["quiet"]} httpBaseUrl="tally-test" locale="en" />,
  );
  await expect.element(screen.getByText("Reports go to Alice")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("refreshes later memory writes in one request per environment and stops on unmount", async () => {
  let saved: string[] = [];
  const fetchTallies = vi.mocked(fetchBotMemoryTallies);
  fetchTallies.mockClear();
  await fetchTallies.withImplementation(
    async (threadIds) => ({
      tallies: threadIds.map((threadId) => ({ threadId, recalled: [], saved })),
    }),
    async () => {
      using _timers = fakeTimers();
      await using screen = await render(
        <>
          <BotMemoryTallyLine threadIds={["first"]} httpBaseUrl="refresh-test" locale="en" />
          <BotMemoryTallyLine threadIds={["second"]} httpBaseUrl="refresh-test" locale="en" />
        </>,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fetchTallies).toHaveBeenCalledTimes(1);
      expect(fetchTallies.mock.calls[0]?.[0]).toEqual(["first", "second"]);
      expect(screen.getByRole("button").elements()).toHaveLength(0);

      saved = ["The review saved this after Home replied"];
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fetchTallies).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Recalled 0 · Saved 1" }).elements()).toHaveLength(
        2,
      );

      await screen.rerender(<></>);
      expect(fetchTallies.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchTallies).toHaveBeenCalledTimes(2);
    },
  );
});
