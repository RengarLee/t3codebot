import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { resolveBotTicket } from "./botTicketStatus";

const failedRuntime = {
  status: "failed" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("devReplay"),
  providerName: "Replay (dev)",
  lastError: "Provider stopped",
  lastErrorClass: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const failedRunId = RunId.make("failed-run");
const failedRun = {
  runId: failedRunId,
  status: "failed" as const,
  assistantMessageId: null,
  requestedAt: "2026-12-01T00:00:00.000Z",
  startedAt: "2026-12-01T00:00:00.000Z",
  completedAt: "2026-12-01T00:01:00.000Z",
};
const failedThread = makeThreadFixture({
  runtime: failedRuntime,
  latestRun: failedRun,
});

const decision = {
  status: "needs_decision" as const,
  runId: failedRunId,
  updatedAt: "2026-12-01T00:01:01.000Z",
  outcome: "The validation step stopped. Retry it?",
};

describe("resolveBotTicket", () => {
  it("shows a failure the bot gave up retrying as waiting on the user's decision", () => {
    expect(resolveBotTicket(failedThread, decision)).toEqual({
      status: "needs_decision",
      outcome: decision.outcome,
    });
  });

  it("keeps any other failure as failed", () => {
    expect(resolveBotTicket(failedThread, undefined).status).toBe("failed");
    expect(resolveBotTicket(failedThread, { ...decision, status: "done" }).status).toBe("failed");
  });

  it("keeps usage limits visible when a decision receipt exists", () => {
    expect(
      resolveBotTicket(
        { ...failedThread, runtime: { ...failedRuntime, lastErrorClass: "usage_limit" } },
        decision,
      ).status,
    ).toBe("limited");
  });

  it("preserves pending approval and input over an earlier failed run", () => {
    expect(resolveBotTicket({ ...failedThread, hasPendingApprovals: true }, decision).status).toBe(
      "approval",
    );
    expect(resolveBotTicket({ ...failedThread, hasPendingUserInput: true }, decision).status).toBe(
      "input",
    );
  });

  it("keeps an unconfirmed stop actionable while the same run still reports running", () => {
    const thread = makeThreadFixture({
      latestRun: { ...failedRun, status: "running", completedAt: null },
      runtime: { ...failedRuntime, status: "running", activeRunId: failedRunId },
    });
    expect(resolveBotTicket(thread, decision)).toEqual({
      status: "needs_decision",
      outcome: decision.outcome,
    });
    expect(resolveBotTicket(thread, { ...decision, runId: "previous-run" })).toEqual({
      status: "working",
      outcome: undefined,
    });
  });

  it("hides the previous run's decision and summary when a new run fails", () => {
    expect(resolveBotTicket(failedThread, { ...decision, runId: "previous-run" })).toEqual({
      status: "failed",
      outcome: undefined,
    });
  });

  it("hides the old result while a newer runtime is already working", () => {
    expect(
      resolveBotTicket(
        {
          ...failedThread,
          runtime: { ...failedRuntime, status: "running", activeRunId: RunId.make("new-run") },
        },
        decision,
      ),
    ).toEqual({ status: "working", outcome: undefined });
  });

  it("uses the receipt date for decisions saved before run IDs were recorded", () => {
    const legacy = {
      status: decision.status,
      outcome: decision.outcome,
      updatedAt: decision.updatedAt,
    };
    expect(resolveBotTicket(failedThread, legacy).status).toBe("needs_decision");
    expect(
      resolveBotTicket(failedThread, {
        ...legacy,
        updatedAt: "2026-11-30T23:59:59.999Z",
      }),
    ).toEqual({ status: "failed", outcome: undefined });
  });
});
