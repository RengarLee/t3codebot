import * as Effect from "effect/Effect";

import { MAIN_BOT_ID } from "../contracts.ts";
import { checkBannedAction, isEnforceableBan } from "./bans.ts";
import type { BotToolGuardInput } from "./banGuard.ts";
import type { BotHomeDeps } from "./home.ts";
import type { BotServerHostShape } from "./host.ts";
import { formatBanStop } from "./banMessages.ts";

export interface BanPolicyDeps {
  readonly store: BotHomeDeps["store"];
  readonly postNotice: BotServerHostShape["postNotice"];
}

export const checkBotPermission = Effect.fn("bot.checkPermission")(function* (
  deps: BanPolicyDeps,
  input: BotToolGuardInput,
) {
  const homes = yield* deps.store.getHomesByBot();
  if (![...homes.values()].some((home) => home.projectId === input.projectId)) return null;
  const bans = yield* deps.store.memory.listBans();
  const first = bans.find(isEnforceableBan);
  if (!first) return null;
  const decision =
    input.toolName !== undefined
      ? checkBannedAction(
          bans,
          { toolName: input.toolName, input: input.toolInput },
          input.projectId,
        )
      : { ban: first, reason: "provider" as const };
  if (!decision) return null;
  const label = input.toolName ?? input.provider;
  const message = formatBanStop(decision.reason, decision.ban.rule, label);
  const homeId = homes.get(MAIN_BOT_ID)?.homeThreadId;
  if (homeId) {
    yield* deps
      .postNotice({
        threadId: homeId,
        text: message,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Bot could not deliver the ban notice", { cause }),
        ),
      );
  }
  return message;
});
