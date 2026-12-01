import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  BOT_MEMORY_COMMANDS,
  MAIN_BOT_ID,
  BotMemorySearchRequestSchema,
  BotMemorySourceRequestSchema,
  type BotMemoryListResponse,
  type BotMemoryRow,
} from "../contracts.ts";
import { BotFileValidationError } from "./botFiles.ts";
import type { BotStoreShape } from "./db.ts";
import type { DreamService } from "./dream.ts";
import { readOriginalTurn } from "./handback.ts";
import type { BotHostOrchestrationShape, BotHostThreadMessage } from "./host.ts";
import { formatShortId, type RankedMemoryItem } from "./memoryStore.ts";

export interface MemoryCommandDeps {
  readonly store: BotStoreShape;
  readonly orchestration?: BotHostOrchestrationShape | undefined;
  readonly dream?: DreamService | undefined;
}

const toRow = (item: RankedMemoryItem): BotMemoryRow => {
  const base = {
    id: formatShortId({ table: item.kind, id: item.id }),
    text: item.text,
    domains: item.domains,
    status: item.status,
    pinned: item.pinned,
    uses: item.uses,
    lastUsedAt: item.lastUsedAt,
    heat: Number.isFinite(item.heat) ? item.heat : null,
    threadId: item.threadId,
    messageId: item.messageId,
    createdAt: item.createdAt,
  };
  return item.kind === "fact"
    ? { ...base, kind: "fact", entity: item.entity, source: item.source }
    : { ...base, kind: "note", source: item.source };
};

const decodeSearch = Schema.decodeUnknownEffect(BotMemorySearchRequestSchema);
const decodeSource = Schema.decodeUnknownEffect(BotMemorySourceRequestSchema);
const asBadBody = Effect.mapError(
  () => new BotFileValidationError({ detail: "The request body is not valid for this command." }),
);

/**
 * What Settings reads of memory. Nothing here counts as a use: only sessions warm a memory.
 * `dreamNow` is the one command that changes anything, and it only starts the nightly tidy-up.
 */
export const runMemoryCommand = Effect.fn("bot.memory.command")(function* (
  deps: MemoryCommandDeps,
  command: string,
  body: unknown,
) {
  const { memory } = deps.store;
  const now = DateTime.formatIso(yield* DateTime.now);
  switch (command) {
    case BOT_MEMORY_COMMANDS.list: {
      const statuses = ["temp", "active", "archived", "void"] as const;
      return {
        facts: (yield* memory.list("fact", statuses, now)).map(toRow),
        notes: (yield* memory.list("note", statuses, now)).map(toRow),
        domains: yield* memory.listDomains(),
        bans: (yield* memory.listBans()).map((ban) => ({
          id: formatShortId({ table: "ban", id: ban.id }),
          action: ban.action,
          target: ban.target,
          rule: ban.rule,
          status: ban.status,
          createdAt: ban.createdAt,
        })),
      } satisfies BotMemoryListResponse;
    }
    case BOT_MEMORY_COMMANDS.search: {
      const { query } = yield* decodeSearch(body).pipe(asBadBody);
      const hits = yield* memory.search(query, { touch: false, now });
      return {
        hits: hits.map((hit) => ({
          id: formatShortId({ table: hit.kind, id: hit.id }),
          line:
            hit.kind === "receipt"
              ? `${formatShortId({ table: hit.kind, id: hit.id })} ${hit.receivedAt.slice(0, 10)} ${hit.outcome}`
              : hit.line,
        })),
      };
    }
    case BOT_MEMORY_COMMANDS.source: {
      const request = yield* decodeSource(body).pipe(asBadBody);
      const home = yield* deps.store.getHome(MAIN_BOT_ID);
      const referenced = yield* memory.hasSource(request.threadId, request.messageId);
      const thread =
        referenced && deps.orchestration
          ? yield* deps.orchestration.getThread(request.threadId)
          : null;
      const turn =
        thread && home?.projectId === thread.projectId && deps.orchestration
          ? yield* readOriginalTurn(deps.orchestration, request.threadId, request.messageId)
          : null;
      const view = (message: BotHostThreadMessage) => ({
        id: message.id,
        role: message.role,
        createdBy: message.createdBy,
        text: message.text,
      });
      return {
        message: turn === null ? null : view(turn.message),
        neighbor: turn?.neighbor == null ? null : view(turn.neighbor),
      };
    }
    case BOT_MEMORY_COMMANDS.dreamNow:
      return deps.dream === undefined
        ? { started: false, reason: "Bot is not running yet" }
        : yield* deps.dream.dreamNow();
    default:
      return yield* new BotFileValidationError({ detail: `Unknown memory command: ${command}` });
  }
});
