import { useBotReceipts, useBotTickets } from "@t3tools/bot/web/botList";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const endpoint = "https://bot-tickets.test";
const threadId = "ticket-thread";

function Tickets({ live }: { readonly live: boolean }) {
  const { receipts } = useBotTickets(endpoint, live);
  return (
    <div data-testid={live ? "home-ticket" : "sidebar-ticket"}>
      {receipts.get(threadId)?.outcome}
    </div>
  );
}

function SessionChip() {
  const receipts = useBotReceipts(endpoint);
  return <div data-testid="chip-receipt">{receipts.get(threadId)?.outcome}</div>;
}

const snapshot = (outcome: string, updatedAt: string) => ({
  tickets: [{ threadId, projectId: "bot-project" }],
  receipts: [{ threadId, status: "done", outcome, artifacts: [], updatedAt }],
});

it("shares one live stream until the last ticket surface unmounts", async () => {
  const nativeFetch = globalThis.fetch;
  let push!: (data: unknown) => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (data) =>
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
    },
  });
  const signals: AbortSignal[] = [];
  const first = Promise.withResolvers<void>();
  const initial = snapshot("The task is complete", "2026-12-01T00:00:00Z");
  const requestTickets = vi.fn((pathname: string, signal: AbortSignal | null | undefined) => {
    if (signal) signals.push(signal);
    switch (pathname) {
      case "/api/bots/tickets/stream":
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      case "/api/bots/session-receipts":
        return first.promise.then(() => Response.json(initial));
      default:
        return new Response(null, { status: 500 });
    }
  });
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    return url.origin === endpoint
      ? requestTickets(url.pathname, init?.signal)
      : nativeFetch(input, init);
  });
  await using screen = await render(
    <>
      <Tickets live={false} />
      <SessionChip />
      <Tickets live />
    </>,
  );
  using _timers = fakeTimers();
  first.resolve();
  push(initial);
  await act(() => vi.advanceTimersByTimeAsync(0));
  await expect.element(screen.getByTestId("home-ticket")).toHaveTextContent("The task is complete");

  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(requestTickets).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <>
      <Tickets live={false} />
      <SessionChip />
    </>,
  );
  expect(signals.map((signal) => signal.aborted)).toEqual([false]);
  push(snapshot("The follow-up is complete", "2026-12-01T00:05:00Z"));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await expect
    .element(screen.getByTestId("sidebar-ticket"))
    .toHaveTextContent("The follow-up is complete");
  await expect
    .element(screen.getByTestId("chip-receipt"))
    .toHaveTextContent("The follow-up is complete");

  await screen.rerender(
    <>
      {null}
      <SessionChip />
    </>,
  );
  expect(signals.map((signal) => signal.aborted)).toEqual([false]);
  push(snapshot("The chip is still live", "2026-12-01T00:06:00Z"));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await expect
    .element(screen.getByTestId("chip-receipt"))
    .toHaveTextContent("The chip is still live");

  await screen.rerender(<div />);
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  expect(requestTickets).toHaveBeenCalledTimes(1);
});
