import {
  BOT_WAKE_NOTIFICATION_DETAIL,
  botDeliveryWakeDetail,
  isHiddenBotWakeNotification,
} from "@t3tools/bot/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadFixture } from "../../test-fixtures";
import { deriveMessagesTimelineRows } from "../chat/MessagesTimeline.logic";
import { botTicketActions } from "./botTicketActions";
import { isBotTicketSnoozed } from "./botTicketStatus";
import { isBotSessionThread } from "./useBotSessionChip";

type TimelineEntry = Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"][number];

const at = (seconds: number) => `2026-11-23T00:00:${String(seconds).padStart(2, "0")}.000Z`;

describe("bot session interaction", () => {
  it("opens a completed ticket in Home's side panel and preserves its draft", () => {
    const thread = makeThreadFixture();
    const home = scopeThreadRef(thread.environmentId, ThreadId.make("home"));
    const draft = useComposerDraftStore.getState().getComposerDraft(home);
    botTicketActions(home).select(thread, "done");
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, home),
    ).toMatchObject({
      kind: "thread",
      threadId: thread.id,
    });
    expect(useComposerDraftStore.getState().getComposerDraft(home)).toEqual(draft);
  });

  it("attaches a ticket to Home's composer without opening the side panel", () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("ticket-attach"),
      title: "Nightly audit",
    });
    const home = scopeThreadRef(thread.environmentId, ThreadId.make("home-attach"));
    botTicketActions(home).attach(thread);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, home),
    ).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(home)?.threadContexts).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        title: "Nightly audit",
      }),
    ]);
  });

  it("returns a snoozed ticket to the action list when its stored deadline passes", () => {
    const thread = { snoozedUntil: at(20) };
    expect(isBotTicketSnoozed(thread, Date.parse(at(19)))).toBe(true);
    expect(isBotTicketSnoozed(thread, Date.parse(at(20)))).toBe(false);
  });

  it("identifies bot sessions while excluding Home", () => {
    const bots = [{ projectId: "proj-main", homeThreadId: "thread-home" }];
    expect(isBotSessionThread(bots, "proj-main", "thread-home")).toBe(false);
    expect(isBotSessionThread(bots, "proj-main", "thread-oneoff")).toBe(true);
    expect(isBotSessionThread(bots, "proj-other", "thread-normal")).toBe(false);
    expect(isBotSessionThread(bots, null, "thread-normal")).toBe(false);
  });

  it("hides bot receipt wake notification rows while keeping normal notifications and replies", () => {
    expect(
      isHiddenBotWakeNotification({ type: "notification", detail: BOT_WAKE_NOTIFICATION_DETAIL }),
    ).toBe(true);
    expect(isHiddenBotWakeNotification({ type: "notification", detail: "other" })).toBe(false);
    expect(
      isHiddenBotWakeNotification({ type: "user_message", detail: BOT_WAKE_NOTIFICATION_DETAIL }),
    ).toBe(false);

    const wake = (id: string, detail: string): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(10),
      entry: {
        id,
        createdAt: at(10),
        runId: RunId.make("run-bot-wake"),
        label: "Weekly PRs",
        tone: "info",
        itemType: "notification",
        projectedItem: {
          visibility: "local",
          item: {
            type: "notification",
            detail,
          },
        } as never,
      },
    });
    const reply: TimelineEntry = {
      id: "reply-1",
      kind: "message",
      createdAt: at(12),
      message: {
        id: MessageId.make("reply-1"),
        role: "assistant",
        text: "Done! [Weekly PRs](t3-thread://v1/session-1)",
        createdAt: at(12),
        updatedAt: at(12),
        streaming: false,
        runId: RunId.make("run-bot-wake"),
      },
    };
    const normalWake: TimelineEntry = {
      id: "wake-normal",
      kind: "work",
      createdAt: at(20),
      entry: {
        id: "wake-normal",
        createdAt: at(20),
        runId: RunId.make("run-normal"),
        label: "Command finished",
        tone: "info",
        itemType: "notification",
        projectedItem: {
          visibility: "local",
          item: {
            type: "notification",
            detail: undefined,
          },
        } as never,
      },
    };

    const earlier: TimelineEntry = {
      ...reply,
      id: "progress",
      createdAt: at(11),
      message: { ...reply.message, id: MessageId.make("progress"), text: "Checking." },
    };
    const unrelated: TimelineEntry = {
      ...reply,
      id: "unrelated",
      createdAt: at(21),
      message: {
        ...reply.message,
        id: MessageId.make("unrelated"),
        runId: RunId.make("run-normal"),
      },
    };
    for (const toolCallVisibility of ["showAll", "zen"] as const) {
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          wake("wake-bot", botDeliveryWakeDetail(["receipt-1", "receipt-2"])),
          wake("wake-next", botDeliveryWakeDetail(["receipt-2", "receipt-3"])),
          wake("legacy", "bot:wake:matters:session-1"),
          earlier,
          reply,
          normalWake,
          unrelated,
        ],
        isWorking: false,
        activeTurnStartedAt: null,
        latestRun: null,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility,
      });

      const ids = rows.map((row) => row.id);
      expect(ids).not.toContain("wake-bot");
      expect(ids).not.toContain("wake-next");
      expect(ids).not.toContain("legacy");
      expect(ids).toContain("wake-normal");
      expect(
        rows.flatMap((row) =>
          row.kind === "message" && row.botDeliveryIds ? [[row.id, row.botDeliveryIds]] : [],
        ),
      ).toEqual([["reply-1", ["receipt-1", "receipt-2", "receipt-3"]]]);
    }
  });
});
