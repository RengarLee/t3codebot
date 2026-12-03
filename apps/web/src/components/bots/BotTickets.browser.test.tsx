import { BOT_SESSION_RECEIPTS_ROUTE } from "@t3tools/bot/contracts";
import { useBotTickets } from "@t3tools/bot/web/botList";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const endpoint = "https://bot-tickets.test";
const threadId = "ticket-thread";

function Tickets() {
  const { receipts } = useBotTickets(endpoint, true);
  return <div>{receipts.get(threadId)?.outcome}</div>;
}

it("loads tickets once while the open view is idle", async () => {
  const nativeFetch = globalThis.fetch;
  const snapshot = {
    tickets: [{ threadId, projectId: "bot-project" }],
    receipts: [
      {
        threadId,
        status: "done",
        outcome: "The task is complete",
        artifacts: [],
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
  };
  const first = Promise.withResolvers<Response>();
  const fetchReceipts = vi
    .fn(async () => Response.json(snapshot))
    .mockReturnValueOnce(first.promise);
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    return url.origin === endpoint && url.pathname === BOT_SESSION_RECEIPTS_ROUTE
      ? fetchReceipts()
      : nativeFetch(input, init);
  });
  await using screen = await render(<Tickets />);
  using _timers = fakeTimers();
  first.resolve(Response.json(snapshot));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await expect.element(screen.getByText("The task is complete")).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(120_000));

  expect(fetchReceipts).toHaveBeenCalledTimes(1);
});
