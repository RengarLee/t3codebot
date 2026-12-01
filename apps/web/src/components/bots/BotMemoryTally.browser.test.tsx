import { expect, it, vi } from "vite-plus/test";

vi.mock(import("@t3tools/bot/web/apiClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchBotMemoryTallies: vi.fn<typeof fetchBotMemoryTallies>(async (deliveryIds) => ({
    tallies: deliveryIds.map((deliveryId) =>
      deliveryId === "quiet"
        ? { deliveryId, recalled: [], saved: [] }
        : {
            deliveryId,
            recalled: ["Reports go to Alice"],
            saved: ["Alice wants PDFs", "Weekly at 10"],
          },
    ),
  })),
}));

import { BOT_MEMORY_TALLY_MAX_DELIVERIES } from "@t3tools/bot/contracts";
import { act, fakeTimers, render } from "../../../test/render";
import { BotMemoryTallyLine } from "@t3tools/bot/web/BotMemoryTallyLine";
import { fetchBotMemoryTallies } from "@t3tools/bot/web/apiClient";

it("expands the memory line into a read-only list and stays hidden when nothing was used", async () => {
  await using screen = await render(
    <BotMemoryTallyLine deliveryIds={["matter"]} httpBaseUrl="tally-test" locale="en" />,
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
    <BotMemoryTallyLine deliveryIds={["quiet"]} httpBaseUrl="tally-test" locale="en" />,
  );
  await expect.element(screen.getByText("Reports go to Alice")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("batches only unique deliveries and updates the matching result when its review finishes", async () => {
  let saved: string[] = [];
  const earlier = Array.from({ length: BOT_MEMORY_TALLY_MAX_DELIVERIES }, (_, n) => `earlier-${n}`);
  const later = "later,receipt";
  const fetchTallies = vi.mocked(fetchBotMemoryTallies);
  fetchTallies.mockClear();
  await fetchTallies.withImplementation(
    async (deliveryIds) => ({
      tallies: deliveryIds.map((deliveryId) => ({
        deliveryId,
        recalled: [],
        saved: deliveryId === later ? saved : [],
      })),
    }),
    async () => {
      using _timers = fakeTimers();
      await using screen = await render(
        <>
          <BotMemoryTallyLine deliveryIds={[]} httpBaseUrl="refresh-test" locale="en" />
          <BotMemoryTallyLine deliveryIds={earlier} httpBaseUrl="refresh-test" locale="en" />
          <BotMemoryTallyLine
            deliveryIds={["earlier-0", later]}
            httpBaseUrl="refresh-test"
            locale="en"
          />
        </>,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fetchTallies.mock.calls.map(([ids]) => ids)).toEqual([earlier, [later]]);
      expect(screen.getByRole("button").elements()).toHaveLength(0);

      saved = ["The review saved this after Home replied"];
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fetchTallies).toHaveBeenCalledTimes(4);
      expect(screen.getByRole("button", { name: "Recalled 0 · Saved 1" }).elements()).toHaveLength(
        1,
      );

      await screen.rerender(
        <BotMemoryTallyLine deliveryIds={[]} httpBaseUrl="refresh-test" locale="en" />,
      );
      expect(fetchTallies.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchTallies).toHaveBeenCalledTimes(4);
    },
  );
});
