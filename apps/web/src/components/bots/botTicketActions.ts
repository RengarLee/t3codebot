import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { useComposerDraftStore } from "../../composerDraftStore";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { useRightPanelStore } from "../../rightPanelStore";
import type { BotTicketStatus } from "./botTicketStatus";

export function botTicketActions(home: ScopedThreadRef) {
  const open = (thread: EnvironmentThreadShell) => {
    useRightPanelStore.getState().openThread(home, thread.id);
  };
  const attach = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    useComposerDraftStore
      .getState()
      .addThreadContexts(home, [threadContextRecord(ref, thread.title)], {
        insertAtCaret: false,
      });
    requestWorkspaceFocus({ area: "composer", selector: '[contenteditable="true"]' });
  };
  return {
    open,
    attach,
    select(thread: EnvironmentThreadShell, status: BotTicketStatus | null) {
      if (status === "done" || status === "approval" || status === "input") {
        open(thread);
        return;
      }
      attach(thread);
    },
  };
}
