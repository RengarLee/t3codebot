import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { resolveBotTicketStatus } from "./botTicketStatus";

const failedRuntime = {
  status: "failed" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("devReplay"),
  providerName: "Replay (dev)",
  lastError: "Provider stopped",
  lastErrorClass: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const failedThread = makeThreadFixture({
  runtime: failedRuntime,
  latestRun: {
    runId: RunId.make("failed-run"),
    status: "failed",
    assistantMessageId: null,
    requestedAt: "2026-12-01T00:00:00.000Z",
    startedAt: "2026-12-01T00:00:00.000Z",
    completedAt: "2026-12-01T00:01:00.000Z",
  },
});

describe("resolveBotTicketStatus", () => {
  it("shows a failure the bot gave up retrying as waiting on the user's decision", () => {
    expect(resolveBotTicketStatus(failedThread, { status: "needs_decision" })).toBe(
      "needs_decision",
    );
  });

  it("keeps any other failure as failed", () => {
    expect(resolveBotTicketStatus(failedThread, undefined)).toBe("failed");
    expect(resolveBotTicketStatus(failedThread, { status: "done" })).toBe("failed");
  });

  it("keeps usage limits visible when a decision receipt exists", () => {
    expect(
      resolveBotTicketStatus(
        { ...failedThread, runtime: { ...failedRuntime, lastErrorClass: "usage_limit" } },
        { status: "needs_decision" },
      ),
    ).toBe("limited");
  });

  it("preserves pending approval and input over an earlier failed run", () => {
    expect(
      resolveBotTicketStatus(
        { ...failedThread, hasPendingApprovals: true },
        { status: "needs_decision" },
      ),
    ).toBe("approval");
    expect(
      resolveBotTicketStatus(
        { ...failedThread, hasPendingUserInput: true },
        { status: "needs_decision" },
      ),
    ).toBe("input");
  });

  it("shows resumed work instead of the old decision receipt", () => {
    expect(
      resolveBotTicketStatus(
        { ...failedThread, runtime: { ...failedRuntime, status: "running" } },
        { status: "needs_decision" },
      ),
    ).toBe("working");
  });
});
